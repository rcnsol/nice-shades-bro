import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { CentronicUSB, RollMode, SerialPortLike } from './CentronicUSB';
import { UnitStore } from './units';
import {
  COMMAND_DOWN,
  COMMAND_STOP,
  COMMAND_UP,
  encodeCode,
  framePacket,
  parseStream,
} from './protocol';

// The stick emulates these units; frames from them are "own" echoes
const STICK_UNIT = '1737B';
const FOB_UNIT = '12345';

function fobFrame(increment: number, channel: number, command: number, unit = FOB_UNIT): Buffer {
  return framePacket(encodeCode(unit, increment, channel, command));
}

function tmpFile(): string {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'nsb-')), 'state.json');
}

interface Logger {
  info: (m: string) => void;
  warn: (m: string) => void;
  debug: (m: string) => void;
}

function makeLogger(): Logger & { lines: string[] } {
  const lines: string[] = [];
  return {
    lines,
    info: (m) => lines.push('INFO ' + m),
    warn: (m) => lines.push('WARN ' + m),
    debug: (m) => lines.push('DBG ' + m),
  };
}

/** Expose private members for scenario tests without weakening types at call sites. */
interface TestableUSB {
  onData(chunk: Buffer): void;
}

class FakePort implements SerialPortLike {
  static instances: FakePort[] = [];
  listeners: Record<string, (...args: unknown[]) => void> = {};
  isOpen = false;
  writes: Buffer[] = [];
  path: string;
  constructor(opts: { path: string }) {
    this.path = opts.path;
    FakePort.instances.push(this);
  }

  open(cb: (err: Error | null | undefined) => void) {
    this.isOpen = true;
    setImmediate(() => cb(null));
  }

  on(event: 'data', cb: (chunk: Buffer) => void): void;
  on(event: 'close' | 'error', cb: (arg: Error) => void): void;
  on(event: string, cb: (arg: never) => void): void {
    this.listeners[event] = cb as unknown as (...args: unknown[]) => void;
  }

  removeAllListeners() {
    this.listeners = {};
  }

  close() {
    this.isOpen = false;
  }

  write(packet: Buffer, cb: (err: Error | null | undefined) => void) {
    this.writes.push(packet);
    setImmediate(() => cb(null));
  }
}

function makeStick(mode: RollMode, storage?: string, devicePath = '/dev/null-does-not-exist') {
  const logger = makeLogger();
  FakePort.instances = [];
  const portFactory = (p: string) => new FakePort({ path: p });
  const stick = new CentronicUSB(
    { rollMode: mode, device: devicePath, storageFile: storage || tmpFile(), portFactory },
    logger,
  );
  return { stick, logger };
}

describe('protocol codec', () => {
  test('fob frame with high increment parses', () => {
    const packets = parseStream(fobFrame(0x1234, 2, COMMAND_DOWN));
    expect(packets).toHaveLength(1);
    expect(packets[0].unitId).toBe(FOB_UNIT);
    expect(packets[0].increment).toBe(0x1234);
    expect(packets[0].command).toBe(COMMAND_DOWN);
    expect(packets[0].own).toBe(false);
  });

  test('own stick echo is flagged', () => {
    const packets = parseStream(framePacket(encodeCode(STICK_UNIT, 42, 1, COMMAND_UP)));
    expect(packets[0].own).toBe(true);
  });
});

describe('rolling code adoption', () => {
  test('fob frames far ahead of counter are adopted (jump mode)', () => {
    const { stick, logger } = makeStick('jump');
    const rx = stick as unknown as TestableUSB;
    rx.onData(fobFrame(500, 1, COMMAND_DOWN));
    expect(stick.store.currentIncrement(STICK_UNIT)).toBe(501);
    expect(logger.lines.some((l) => l.includes('Adopting rolling code'))).toBe(true);
  });

  test('in-window fob gaps are adopted too (next TX stays valid)', () => {
    const { stick } = makeStick('jump');
    const rx = stick as unknown as TestableUSB;
    rx.onData(fobFrame(10, 1, COMMAND_UP));
    // after adoption the next TX exactly follows the remote
    expect(stick.store.currentIncrement(STICK_UNIT)).toBe(11);
    const next = stick.store.takeIncrement(STICK_UNIT);
    expect(parseInt(next, 16)).toBe(11);
  });

  test('fob behind our counter does not rewind it', () => {
    const { stick } = makeStick('jump');
    const rx = stick as unknown as TestableUSB;
    rx.onData(fobFrame(400, 1, COMMAND_UP));
    rx.onData(fobFrame(50, 1, COMMAND_UP));
    expect(stick.store.currentIncrement(STICK_UNIT)).toBe(401);
  });

  test('resync mode does not adopt silently', () => {
    const { stick } = makeStick('resync');
    const rx = stick as unknown as TestableUSB;
    rx.onData(fobFrame(5000, 1, COMMAND_UP));
    expect(stick.store.currentIncrement(STICK_UNIT)).toBe(0);
  });

  test('own echo never triggers adoption', () => {
    const { stick } = makeStick('jump');
    const rx = stick as unknown as TestableUSB;
    rx.onData(framePacket(encodeCode(STICK_UNIT, 9000, 1, COMMAND_UP)));
    expect(stick.store.currentIncrement(STICK_UNIT)).toBe(0);
  });

  test('registered channel mapping picks the right emulated unit', () => {
    const { stick } = makeStick('jump');
    stick.registerChannelUnit(3, '1737D');
    const rx = stick as unknown as TestableUSB;
    rx.onData(fobFrame(700, 3, COMMAND_UP));
    expect(stick.store.currentIncrement('1737D')).toBe(701);
    expect(stick.store.currentIncrement(STICK_UNIT)).toBe(0);
  });

  test('legacy centronic-stick.db import carries trained counters', () => {
    // build a legacy DB like centronic-stick.py creates
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const Database = require('better-sqlite3');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-'));
    const dbPath = path.join(dir, 'centronic-stick.db');
    const db = new Database(dbPath);
    db.exec('CREATE TABLE unit (code NVARCHAR(5), increment INTEGER(4), configured BIT, executed INTEGER)');
    db.prepare('INSERT INTO unit VALUES (?, ?, ?, ?)').run('1737b', 825, 1, 0);
    db.prepare('INSERT INTO unit VALUES (?, ?, ?, ?)').run('1737c', 99, 1, 0);
    db.close();

    const store = new UnitStore(tmpFile());
    expect(store.currentIncrement(STICK_UNIT)).toBe(0);
    expect(store.importSqlite(dbPath)).toBe(true);
    expect(store.currentIncrement(STICK_UNIT)).toBe(825);
    expect(store.currentIncrement('1737C')).toBe(99);
    // persisted so the next start does not re-import over fresh counters
    const reloaded = new UnitStore(store.stateFile());
    expect(reloaded.currentIncrement(STICK_UNIT)).toBe(825);
  });

  test('state store persists increments across reload', () => {
    const file = tmpFile();
    const a = makeStick('jump', file);
    (a.stick as unknown as TestableUSB).onData(fobFrame(777, 3, COMMAND_STOP));
    a.stick.store.flushNow();
    const b = new CentronicUSB(
      { rollMode: 'jump', device: 'x', storageFile: file, portFactory: (p) => new FakePort({ path: p }) },
      makeLogger(),
    );
    expect(b.store.currentIncrement(STICK_UNIT)).toBe(778);
    expect(b.store.knownRemotes().some((r) => r.unitId === FOB_UNIT)).toBe(true);
  });
});

describe('TX queue with fake port', () => {
  test('command frame carries adopted increment and is paced', async () => {
    const { stick } = makeStick('jump', undefined, '/tmp/fake');
    stick.registerChannelUnit(1, STICK_UNIT);
    stick.connect();
    await new Promise((r) => setImmediate(r));
    const port = FakePort.instances[0];
    expect(port.isOpen).toBe(true);

    // remote has driven the counter to 4000; stick counter is behind at 0
    (stick as unknown as TestableUSB).onData(fobFrame(4000, 1, COMMAND_DOWN));
    stick.up(STICK_UNIT, 1);
    await new Promise((r) => setTimeout(r, 420));

    expect(port.writes.length).toBe(1);
    const parsed = parseStream(port.writes[0]);
    expect(parsed).toHaveLength(1);
    expect(parsed[0].increment).toBe(4001);
    expect(parsed[0].unitId).toBe(STICK_UNIT);
    stick.shutdown();
  });

  test('repeats are queued with sequential increments', async () => {
    const { stick } = makeStick('jump', undefined, '/tmp/fake');
    stick.connect();
    await new Promise((r) => setImmediate(r));
    const port = FakePort.instances[0];
    stick.stop(STICK_UNIT, 2, { repeats: 3 });
    await new Promise((r) => setTimeout(r, 1100));
    expect(port.writes.length).toBe(3);
    const increments = port.writes.map((w) => parseStream(w)[0].increment);
    expect(increments).toEqual([0, 1, 2]);
    stick.shutdown();
  });
});
