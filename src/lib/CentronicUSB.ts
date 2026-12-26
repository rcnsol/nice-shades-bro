import { EventEmitter } from 'events';
import * as fs from 'fs';
import { SerialPort } from 'serialport';

import { DEFAULT_DEVICE_NAME, STX } from './constants';
import {
  COMMAND_DOWN,
  COMMAND_DOWN_INTERMEDIATE,
  COMMAND_RELEASE,
  COMMAND_STOP,
  COMMAND_UP,
  COMMAND_UP_INTERMEDIATE,
} from './protocol';
import {
  FRAME_LENGTH,
  PacketParser,
  ReceivedPacket,
  encodeCode,
  framePacket,
  setProtocolWarn,
} from './protocol';
import { RemoteEntry, UnitStore } from './units';

const TX_GAP_MS = 300; // stick/receivers garble back-to-back packets
const RX_HOLDOFF_MS = 300; // hold off TX briefly after RF receive traffic
const RECONNECT_MIN_MS = 3000;
const RECONNECT_MAX_MS = 60000;
const RETRY_WINDOW_MS = 60000; // repeated press inside window => resync burst

export type RollMode = 'jump' | 'resync' | 'hybrid' | 'off';

export interface CentronicOptions {
  /** Serial device path of the Centronic USB stick. */
  device?: string;
  /** Rolling-code reconciliation mode (default: hybrid). */
  rollMode?: RollMode;
  /** Storage file for increments and learned remotes. */
  storageFile?: string;
  /**
   * Repeat every transmitted command this many times (1 = single frame).
   * Receivers adopt a sender's counter after 3 identical commands in a row,
   * so 3 makes commands land even after counter desync.
   */
  alwaysRepeat?: number;
  /**
   * centronic-stick.db paths to import trained unit counters from (only used
   * when the plugin's own state file does not exist yet).
   */
  importDbPaths?: string[];
  /** Port factory for tests (defaults to real SerialPort). */
  portFactory?: (path: string) => SerialPortLike;
}

/** Default locations of a legacy centronic-stick.db next to the plugin. */
const DEFAULT_IMPORT_DB_PATHS = [
  'centronic-stick.db',
  '/homebridge/centronic-stick.db',
  '/opt/homebridge/centronic-stick.db',
];

/** Minimal shape of SerialPort used by CentronicUSB. */
export interface SerialPortLike {
  open(cb: (err: Error | null | undefined) => void): void;
  on(event: 'data', cb: (chunk: Buffer) => void): void;
  on(event: 'close' | 'error', cb: (arg: Error) => void): void;
  removeAllListeners(): void;
  close(): void;
  isOpen: boolean;
  write(packet: Buffer, cb: (err: Error | null | undefined) => void): void;
}

export interface CommandOptions {
  /** Repeat the frame this many times (receivers accept the last N-1). */
  repeats?: number;
}

export type PacketListener = (packet: ReceivedPacket) => void;

const COMMAND_NAMES: Record<number, string> = {
  [COMMAND_RELEASE]: 'release',
  [COMMAND_STOP]: 'stop',
  [COMMAND_UP]: 'up',
  [COMMAND_UP_INTERMEDIATE]: 'up_intermediate',
  [COMMAND_DOWN]: 'down',
  [COMMAND_DOWN_INTERMEDIATE]: 'down_intermediate',
  [0x80]: 'train',
  [0x81]: 'train',
  [0x82]: 'train',
  [0x83]: 'train',
};

/**
 * Serial connection to the Becker Centronic USB stick with:
 * - paced TX queue (0.3 s gap, hold-off after RF traffic)
 * - live RX parsing of all Centronic frames the stick hears
 * - rolling-code reconciliation against learned physical remotes
 */
export class CentronicUSB extends EventEmitter {
  public readonly store: UnitStore;
  public rollMode: RollMode;

  private readonly devicePath: string;
  private readonly makePort: (path: string) => SerialPortLike;
  private port: SerialPortLike | undefined;
  private readonly parser = new PacketParser();
  private readonly channelUnits = new Map<number, string>();
  private readonly lastCommandAt = new Map<string, number>();
  private readonly alwaysRepeat: number;
  private queue: Array<{ packet: Buffer; label: string }> = [];
  private draining = false;
  private nextTxAt = 0;
  private reconnectTimer: NodeJS.Timeout | undefined;
  private closed = false;
  private readonly log: { info: (m: string) => void; warn: (m: string) => void; debug: (m: string) => void };

  constructor(
    options: CentronicOptions = {},
    log?: { info: (m: string) => void; warn: (m: string) => void; debug: (m: string) => void },
  ) {
    super();
    this.devicePath = options.device || DEFAULT_DEVICE_NAME;
    this.rollMode = options.rollMode || 'hybrid';
    this.alwaysRepeat = Math.max(1, options.alwaysRepeat || 1);
    this.store = new UnitStore(options.storageFile);
    // An existing centronic-stick.db from centronic-stick.py (or the older
    // pybecker-based setups) carries the already-trained counters. Import it
    // unless a state file for this plugin already exists, so previously
    // paired blinds keep working without re-pairing.
    this.log = log || {
      info: (m) => // eslint-disable-next-line no-console
        console.log(m),
      warn: (m) => // eslint-disable-next-line no-console
        console.error(m),
      debug: () => undefined,
    };
    if (!fs.existsSync(this.store.stateFile())) {
      for (const candidate of options.importDbPaths || DEFAULT_IMPORT_DB_PATHS) {
        try {
          if (this.store.importSqlite(candidate)) {
            this.log.info(`Imported unit increments from ${candidate}`);
          }
        } catch (e) {
          this.log.warn(`Import from ${candidate} failed: ${(e as Error).message}`);
        }
      }
    }
    this.makePort = options.portFactory || ((p) => new SerialPort({
      path: p,
      baudRate: 115200,
      dataBits: 8,
      parity: 'none',
      stopBits: 1,
      autoOpen: false,
    }));
    setProtocolWarn((m) => this.log.warn(m));
  }

  /** Open the serial port and start parsing RX traffic. */
  connect(): void {
    this.closed = false;
    this.openPort();
  }

  private openPort(): void {
    if (this.closed) {
      return;
    }
    this.log.info(`Connecting to Centronic USB stick at ${this.devicePath}`);
    const port = this.makePort(this.devicePath);
    this.port = port;
    port.open((err) => {
      if (err) {
        this.log.warn(`Cannot open ${this.devicePath}: ${err.message}`);
        this.scheduleReconnect();
        return;
      }
      this.parser.reset();
      this.log.info('Centronic USB stick connected');
      port.on('data', (chunk: Buffer) => this.onData(chunk));
      port.on('close', () => {
        if (!this.closed) {
          this.log.warn('Serial port closed, reconnecting');
          this.scheduleReconnect();
        }
      });
      port.on('error', (perr: Error) => this.log.warn(`Serial port error: ${perr.message}`));
    });
  }

  private scheduleReconnect(): void {
    if (this.closed || this.reconnectTimer) {
      return;
    }
    this.cleanupPort();
    const delay = RECONNECT_MIN_MS + Math.floor(Math.random() * (RECONNECT_MAX_MS - RECONNECT_MIN_MS));
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      this.openPort();
    }, delay);
    this.reconnectTimer.unref?.();
  }

  private cleanupPort(): void {
    if (this.port) {
      this.port.removeAllListeners();
      if (this.port.isOpen) {
        this.port.close();
      }
      this.port = undefined;
    }
  }

  /** Close the port and stop all timers. */
  shutdown(): void {
    this.closed = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
    this.cleanupPort();
    this.store.flushNow();
  }

  private onData(chunk: Buffer): void {
    // RF traffic on the air must not be interrupted by our own TX
    if (chunk.includes(STX)) {
      this.nextTxAt = Math.max(this.nextTxAt, Date.now() + RX_HOLDOFF_MS);
    }
    for (const packet of this.parser.feed(chunk)) {
      this.handlePacket(packet);
    }
  }

  private handlePacket(packet: ReceivedPacket): void {
    const name = COMMAND_NAMES[packet.command] || `0x${packet.command.toString(16)}`;
    this.log.debug(
      `RX unit=${packet.unitId} ch=${packet.channel} cmd=${name} inc=0x${packet.increment.toString(16)}${packet.own ? ' (own echo)' : ''}`,
    );

    if (packet.own) {
      // Our own transmission bouncing back from the stick - never react to it
      return;
    }

    this.store.noteRemote(packet.unitId, packet.channel);
    this.reconcileCounter(packet);
    this.emit('packet', packet);
  }

  /**
   * Rolling-code reconciliation: the receiver accepts frames whose increment
   * is within +1..+49 of the last frame it accepted on that channel. When a
   * physical remote is used and its increment is ahead of ours, adopting it
   * (+1) keeps our next command accepted. Roto fobs observed in the wild send
   * a fixed increment of 0, in which case this never fires — the stick's own
   * counter management below does the work.
   */
  private reconcileCounter(packet: ReceivedPacket): void {
    if (this.rollMode === 'off' || this.rollMode === 'resync' || packet.own) {
      return;
    }
    const unitCode = this.unitForChannel(packet.channel);
    if (!unitCode) {
      return;
    }
    const remoteInc = packet.increment;
    const ourInc = this.store.currentIncrement(unitCode);
    const gap = remoteInc - ourInc;
    if (gap > 0) {
      this.log.info(
        `Adopting rolling code from remote ${packet.unitId}${packet.channel}: ` +
        `remote increment 0x${remoteInc.toString(16)}, our 0x${ourInc.toString(16)} -> unit ${unitCode}`,
      );
      this.store.adoptIncrement(unitCode, remoteInc);
    }
  }

  /** Remember which emulated unit drives a given channel (for adoption). */
  registerChannelUnit(channel: number, unitCode: string): void {
    this.channelUnits.set(channel, unitCode.toUpperCase());
  }

  private unitForChannel(_channel: string): string | undefined {
    const mapped = this.channelUnits.get(parseInt(_channel, 16));
    if (mapped) {
      return mapped;
    }
    // Fall back to the first configured unit, else the first emulated unit
    const configured = OWN_UNIT_CODES_ORDER.filter((c) => this.store.isConfigured(c));
    const candidates = configured.length > 0 ? configured : OWN_UNIT_CODES_ORDER;
    return candidates[0];
  }

  /** Wire the stick to a channel as a given emulated unit. */
  send(unitCode: string, channel: number, command: number, options: CommandOptions = {}): void {
    const repeats = Math.max(1, options.repeats || this.alwaysRepeat);
    // Repeated command burst within the retry window: the receiver has likely
    // ignored our earlier attempt (counter desync). Sending the same command
    // 3x in a row makes it adopt our current counter (documented behavior),
    // so escalate the burst to 3 instead of just retrying blindly.
    let burst = repeats;
    if (repeats === 1 && (this.rollMode === 'hybrid' || this.rollMode === 'resync')) {
      const key = `${unitCode}:${channel}`;
      const last = this.lastCommandAt.get(key) || 0;
      if (Date.now() - last <= RETRY_WINDOW_MS && Date.now() - last > 250) {
        burst = 3;
        this.log.info(`Repeat of same command on ${unitCode}/${channel} - sending a 3x burst to force counter adoption`);
      }
      this.lastCommandAt.set(key, Date.now());
    }
    for (let i = 0; i < burst; i++) {
      const increment = this.store.takeIncrement(unitCode);
      const code = encodeCode(unitCode, parseInt(increment, 16), channel, command);
      this.enqueue(framePacket(code), `${unitCode} ch${channel} cmd 0x${command.toString(16)} inc ${increment}`);
    }
  }

  private enqueue(packet: Buffer, label: string): void {
    if (this.queue.length >= 100) {
      this.log.warn('Centronic TX queue full, dropping packet');
      return;
    }
    this.queue.push({ packet, label });
    this.drain();
  }

  private async drain(): Promise<void> {
    if (this.draining) {
      return;
    }
    this.draining = true;
    try {
      while (this.queue.length > 0) {
        const wait = this.nextTxAt - Date.now();
        if (wait > 0) {
          await sleep(wait);
        }
        const item = this.queue.shift()!;
        await this.writePort(item.packet);
        this.log.debug(`TX ${item.label}`);
        this.nextTxAt = Date.now() + TX_GAP_MS;
        // small yield so queued RX data can be parsed between packets
        await sleep(10);
      }
    } finally {
      this.draining = false;
    }
  }

  private writePort(packet: Buffer): Promise<void> {
    return new Promise((resolve, reject) => {
      const port = this.port;
      if (!port || !port.isOpen) {
        // stay in the queue: drop instead of unbounded growth is handled at enqueue
        reject(new Error('Serial port is not open'));
        return;
      }
      port.write(packet, (err) => {
        if (err) {
          reject(err);
        } else {
          resolve();
        }
      });
    });
  }

  /** Convenience wrappers matching Centronic semantics. */
  up(unitCode: string, channel: number, options?: CommandOptions): void {
    this.send(unitCode, channel, COMMAND_UP, options);
  }

  down(unitCode: string, channel: number, options?: CommandOptions): void {
    this.send(unitCode, channel, COMMAND_DOWN, options);
  }

  stop(unitCode: string, channel: number, options?: CommandOptions): void {
    this.send(unitCode, channel, COMMAND_STOP, options);
  }

  upIntermediate(unitCode: string, channel: number, options?: CommandOptions): void {
    this.send(unitCode, channel, COMMAND_UP_INTERMEDIATE, options);
  }

  downIntermediate(unitCode: string, channel: number, options?: CommandOptions): void {
    this.send(unitCode, channel, COMMAND_DOWN_INTERMEDIATE, options);
  }

  release(unitCode: string, channel: number, options?: CommandOptions): void {
    this.send(unitCode, channel, COMMAND_RELEASE, options);
  }

  /** Force the receiver to adopt our counter by repeating STOP 3 times. */
  resyncSequence(unitCode: string, channel: number): void {
    this.stop(unitCode, channel, { repeats: 3 });
  }

  /** Train this stick unit/channel into a receiver that is in pairing mode. */
  trainSequence(unitCode: string, channel: number): void {
    // press + hold-3s + release + press + hold-3s: accepted by all known
    // receiver generations (double_tap variant from hass-becker-centronic)
    const seq = [0x80, 0x81, COMMAND_RELEASE, 0x80, 0x81, COMMAND_RELEASE];
    for (const cmd of seq) {
      this.send(unitCode, channel, cmd);
    }
    this.store.setConfigured(unitCode);
  }

  /** Unpair this stick unit/channel from a receiver in pairing mode. */
  unpairSequence(unitCode: string, channel: number): void {
    const seq = [0x81, COMMAND_RELEASE, 0x81, 0x82, 0x83];
    for (const cmd of seq) {
      this.send(unitCode, channel, cmd);
    }
    this.store.setConfigured(unitCode, false);
  }

  knownRemotes(): RemoteEntry[] {
    return this.store.knownRemotes();
  }
}

const OWN_UNIT_CODES_ORDER = ['1737B', '1737C', '1737D', '1737E', '1737F'];

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export { FRAME_LENGTH };
