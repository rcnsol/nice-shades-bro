import { STX, ETX, CODE_PREFIX, CODE_SUFFIX, CODE_21 } from './constants';

/**
 * Centronic frame layout (42 hex chars + checksum, framed by STX/ETX on the wire):
 *
 *   0000000002010B IIII 000000 UUUUU 021 RR C 00 KK SS
 *
 *   IIII - rolling increment (hex4), must arrive at the receiver within
 *          +1..+49 of the last value it accepted from that sender
 *   UUUUU - sender unit code (5 hex chars); the stick emulates 1737B..1737F
 *   RR   - "02" when sent by a hand-held remote, "01" by CentralControl/stick, "00" on channel 0
 *   C    - channel (1-7, F = all channels)
 *   KK   - command byte (hex2)
 *   SS   - checksum over the 40 preceding chars (2's complement so total sum ≡ 0x03)
 */

export const CODE_LENGTH = 40;
export const CHECK_LENGTH = 42;
export const FRAME_LENGTH = CHECK_LENGTH + 2; // STX + code + ETX

export const COMMAND_RELEASE = 0x00;
export const COMMAND_STOP = 0x10;
export const COMMAND_UP = 0x20;
export const COMMAND_UP_INTERMEDIATE = 0x24;
export const COMMAND_DOWN = 0x40;
export const COMMAND_DOWN_INTERMEDIATE = 0x44;
export const COMMAND_PAIR = 0x80;
export const COMMAND_PAIR2 = 0x81;
export const COMMAND_PAIR3 = 0x82;
export const COMMAND_PAIR4 = 0x83;

export const COMMAND_CLEARPOS = 0x90;
export const COMMAND_CLEARPOS2 = 0x91;
export const COMMAND_CLEARPOS3 = 0x92;
export const COMMAND_CLEARPOS4 = 0x93;

export const INCREMENT_MAX = 0xffff;
// A receiver accepts the next increment only within +1..+49 of the last seen one
export const INCREMENT_WINDOW = 49;

/** Unit codes emulated by the USB stick (echoes of our own transmissions). */
export const OWN_UNIT_CODES = ['1737B', '1737C', '1737D', '1737E', '1737F'];

let logWarn: (msg: string) => void = () => undefined;

/** Register a sink for protocol-level warnings (bad frames etc). */
export function setProtocolWarn(fn: (msg: string) => void): void {
  logWarn = fn;
}

export function hex2(n: number): string {
  return ('00' + (n & 0xff).toString(16).toUpperCase()).slice(-2);
}

export function hex4(n: number): string {
  return ('0000' + (n & 0xffff).toString(16).toUpperCase()).slice(-4);
}

/** 2's-complement checksum over the 40 hex chars: total sum ≡ 0x03 (mod 256). */
export function checksum(code: string): string {
  if (code.length !== CODE_LENGTH) {
    throw new Error(`Centronic code must be ${CODE_LENGTH} chars long, got ${code.length}`);
  }
  let total = 0;
  for (let i = 0; i < CODE_LENGTH; i += 2) {
    total += parseInt(code.slice(i, i + 2), 16);
  }
  return code.toUpperCase() + hex2(0x03 - total);
}

export function isOwnUnit(unitCode: string): boolean {
  return OWN_UNIT_CODES.includes(unitCode.toUpperCase());
}

/** Wrap the increment counter at 0xffff (documented safe wrap). */
export function nextIncrement(current: number, step = 1): number {
  return (current + step) & INCREMENT_MAX;
}

/** Build the 40-char code body (no checksum) for a command. */
export function codeBody(unitCode: string, increment: number, channel: number, command: number): string {
  // "021" is followed by 2 remote-nibble chars: wall senders use "00"
  // (with channel 0), remote emulation uses "01" (stick/CentralControl).
  const remote = channel === 0 ? '00' : '01';
  return (
    CODE_PREFIX +
    hex4(increment) +
    CODE_SUFFIX +
    unitCode.toUpperCase() +
    CODE_21 +
    remote +
    hex2(channel) +
    '00' +
    hex2(command)
  );
}

/** Build the full 42-char code including checksum for a command. */
export function encodeCode(unitCode: string, increment: number, channel: number, command: number): string {
  return checksum(codeBody(unitCode, increment, channel, command));
}

/** Frame a 42-char code with STX/ETX, ready to write to the serial port. */
export function framePacket(code: string): Buffer {
  return Buffer.concat([Buffer.from([STX]), Buffer.from(code, 'ascii'), Buffer.from([ETX])]);
}

export interface ReceivedPacket {
  /** 5-char uppercase sender unit code. */
  unitId: string;
  /** 1-char uppercase channel, "F" = all channels of the sending remote. */
  channel: string;
  /** Full command byte, e.g. 0x24. */
  command: number;
  /** 16-bit rolling increment carried by the frame. */
  increment: number;
  /** True when the frame was sent by an emulated stick unit (echo of our own TX). */
  own: boolean;
  /** Raw frame bytes including STX/ETX. */
  raw: Buffer;
  /** unitId + channel, used to match configured remotes. */
  remoteKey: string;
}

export function commandName(command: number): string {
  switch (command) {
    case COMMAND_RELEASE: return 'release';
    case COMMAND_STOP: return 'stop';
    case COMMAND_UP: return 'up';
    case COMMAND_UP_INTERMEDIATE: return 'up_intermediate';
    case COMMAND_DOWN: return 'down';
    case COMMAND_DOWN_INTERMEDIATE: return 'down_intermediate';
    case COMMAND_PAIR: case COMMAND_PAIR2: case COMMAND_PAIR3: case COMMAND_PAIR4:
      return 'train';
    default: return '0x' + hex2(command);
  }
}

// <STX> 0000000002010B IIII 000000 UUUUU 021 RR CC 00 KK SS <ETX>
// The 6-char catch-all covers "021" + remote nibbles + channel high nibble;
// only the channel's low nibble (1-7 or F) is meaningful and captured.
const RX_RE = new RegExp(
  String.fromCharCode(STX) +
  CODE_PREFIX +
  '([0-9A-F]{4})' +          // increment
  CODE_SUFFIX +
  '([0-9A-F]{5})' +          // unit id (sender)
  '[0-9A-F]{6}' +            // "021" + remote + channel high nibble
  '([0-9A-F])' +             // channel low nibble (1-7, F = all channels)
  '00' +
  '([0-9A-F])' +             // command high nibble
  '([0-9A-F])' +             // command low nibble / argument
  '[0-9A-F]{2}' +            // checksum (validated separately)
  String.fromCharCode(ETX),
  'gi',
);

/**
 * Parse every complete packet from a raw byte stream chunk.
 * Tolerates fragmentation, garbage and overlapping frames; unframed or
 * checksum-failing frames are dropped with a warning.
 */
export function parseStream(buffer: Buffer): ReceivedPacket[] {
  const packets: ReceivedPacket[] = [];
  const text = buffer.toString('latin1');
  RX_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = RX_RE.exec(text)) !== null) {
    const frame = Buffer.from(match[0], 'latin1');
    const code = match[0].slice(1, -1);
    let sum = 0;
    for (let i = 0; i < code.length; i += 2) {
      sum += parseInt(code.slice(i, i + 2), 16);
    }
    if ((sum & 0xff) !== 0x03) {
      logWarn(`Centronic frame with bad checksum dropped: ${match[0]}`);
      continue;
    }
    const unitId = match[2].toUpperCase();
    const channel = match[3].toUpperCase();
    packets.push({
      unitId,
      channel,
      command: parseInt(match[4] + match[5], 16),
      increment: parseInt(match[1], 16),
      own: isOwnUnit(unitId),
      raw: frame,
      remoteKey: unitId + channel,
    });
  }
  return packets;
}

const MAX_BUFFER = 4096;

/**
 * Stateful parser for the byte stream: keeps a buffer across feed() calls so
 * frames split across serial chunks are reassembled.
 */
export class PacketParser {
  private buffer = Buffer.alloc(0);

  /** Feed received bytes, return all complete packets found. */
  feed(data: Buffer): ReceivedPacket[] {
    this.buffer = Buffer.concat([this.buffer, data]);
    if (this.buffer.length > MAX_BUFFER) {
      this.buffer = this.buffer.slice(this.buffer.length - MAX_BUFFER);
    }
    const packets = parseStream(this.buffer);
    if (packets.length > 0) {
      // Trim the buffer up to the end of the last matched frame; anything
      // after it (possibly a partial frame) stays for the next call.
      const tail = packets[packets.length - 1].raw;
      const end = this.buffer.lastIndexOf(tail.toString('latin1'));
      if (end >= 0) {
        this.buffer = this.buffer.slice(end + tail.length);
      }
    }
    return packets;
  }

  /** Drop any buffered partial data (e.g. after reconnect). */
  reset(): void {
    this.buffer = Buffer.alloc(0);
  }
}
