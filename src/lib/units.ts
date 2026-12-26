import * as fs from 'fs';
import * as path from 'path';

import { INCREMENT_MAX, OWN_UNIT_CODES, hex4 } from './protocol';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const betterSqlite3: (new (p: string, o: { readonly: boolean }) => SqliteDb) | undefined = (() => {
  try {
    // Lazy require: better-sqlite3 is only needed when importing a legacy DB
    // eslint-disable-next-line global-require
    return require('better-sqlite3');
  } catch (e) {
    return undefined;
  }
})();

export interface RemoteEntry {
  /** 5-char uppercase unit code of the physical remote. */
  unitId: string;
  /** 1-char uppercase channel; "F" matches all channels of the remote. */
  channel: string;
  /** ISO timestamp of the last frame heard from this remote. */
  lastSeen: string;
  /** Total frames heard from this remote. */
  frames: number;
}

export interface UnitState {
  /** Next increment to transmit for this emulated unit. */
  increment: number;
  /** True once the unit has been paired (trained) with receivers. */
  configured: boolean;
}

export interface StoreData {
  units: Record<string, UnitState>;
  remotes: Record<string, RemoteEntry>;
}

const DEFAULT_UNIT_CODE = OWN_UNIT_CODES[0];

/** Minimal typing of the better-sqlite3 API surface used by the importer. */
interface SqliteDb {
  prepare(sql: string): { all(...params: unknown[]): unknown[] };
  close(): void;
}

function defaultData(): StoreData {
  const units: Record<string, UnitState> = {};
  for (const code of OWN_UNIT_CODES) {
    units[code] = { increment: 0, configured: false };
  }
  return { units, remotes: {} };
}

/**
 * Persists the per-unit rolling increment counters and known remotes.
 * Writes are debounced so burst traffic does not hammer the SD card.
 */
export class UnitStore {
  private data: StoreData = defaultData();
  private saveTimer: NodeJS.Timeout | undefined;
  private readonly file: string;
  private readonly flushFn: (data: StoreData) => void;

  constructor(
    storageFile?: string,
    flush?: (data: StoreData) => void,
  ) {
    this.file = storageFile || path.join(process.cwd(), 'nice-shades-bro.state.json');
    this.flushFn = flush || ((data) => fs.writeFileSync(this.file, JSON.stringify(data, null, 2)));
    this.load();
  }

  private load(): void {
    try {
      const raw = fs.readFileSync(this.file, 'utf8');
      const parsed = JSON.parse(raw) as StoreData;
      this.data = defaultData();
      for (const code of Object.keys(parsed.units || {})) {
        const unit = parsed.units[code];
        if (unit && typeof unit.increment === 'number') {
          this.data.units[code.toUpperCase()] = {
            increment: unit.increment & INCREMENT_MAX,
            configured: !!unit.configured,
          };
        }
      }
      this.data.remotes = parsed.remotes || {};
      // Ensure all emulated units exist even if the file predates them
      for (const code of OWN_UNIT_CODES) {
        if (!this.data.units[code]) {
          this.data.units[code] = { increment: 0, configured: false };
        }
      }
    } catch (e) {
      // First run or unreadable store: start fresh
      this.data = defaultData();
    }
  }

  private persist(): void {
    if (this.saveTimer) {
      return;
    }
    this.saveTimer = setTimeout(() => {
      this.saveTimer = undefined;
      try {
        this.flushFn(this.snapshot());
      } catch (e) {
        // Persistence failures must not break radio operation
      }
    }, 2000);
    // Do not keep the node event loop alive just for a state flush
    this.saveTimer.unref?.();
  }

  /** Force an immediate write (e.g. on shutdown). */
  flushNow(): void {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = undefined;
    }
    try {
      this.flushFn(this.snapshot());
    } catch (e) {
      // ignore
    }
  }

  snapshot(): StoreData {
    return JSON.parse(JSON.stringify(this.data)) as StoreData;
  }

  unitState(unitCode: string): UnitState {
    const code = unitCode.toUpperCase();
    if (!this.data.units[code]) {
      this.data.units[code] = { increment: 0, configured: false };
    }
    return this.data.units[code];
  }

  /** Absolute path of the plugin's own state file. */
  stateFile(): string {
    return this.file;
  }

  /**
   * Import unit counters from a legacy centronic-stick.db (SQLite, as written
   * by centronic-stick.py / pybecker). Returns true when rows were imported.
   * Overwrites the counter of every emulated unit found in the DB.
   */
  importSqlite(dbPath: string): boolean {
    if (!betterSqlite3) {
      return false;
    }
    let db: SqliteDb | undefined;
    try {
      db = new betterSqlite3(dbPath, { readonly: true });
      const rows = db.prepare('SELECT code, increment, configured FROM unit ORDER BY rowid ASC').all() as Array<{
        code: string; increment: number; configured: number;
      }>;
      let imported = false;
      for (const row of rows) {
        const code = String(row.code).toUpperCase();
        if (!OWN_UNIT_CODES.includes(code)) {
          continue;
        }
        this.data.units[code] = {
          increment: Number(row.increment) & INCREMENT_MAX,
          configured: !!row.configured,
        };
        imported = true;
      }
      if (imported) {
        this.persist();
        this.flushNow();
      }
      return imported;
    } finally {
      if (db) {
        db.close();
      }
    }
  }

  /** Current increment without consuming it. */
  currentIncrement(unitCode: string): number {
    return this.unitState(unitCode).increment;
  }

  /** Formatted next increment and advance the counter (wraps at 0xffff). */
  takeIncrement(unitCode: string): string {
    const unit = this.unitState(unitCode);
    const increment = unit.increment;
    unit.increment = (unit.increment + 1) & INCREMENT_MAX;
    this.persist();
    return hex4(increment);
  }

  /** Adopt a remote's increment so our next TX is accepted again. */
  adoptIncrement(unitCode: string, increment: number): void {
    const unit = this.unitState(unitCode);
    unit.increment = (increment + 1) & INCREMENT_MAX;
    this.persist();
  }

  /** Jump the counter forward, e.g. to escape a stuck receiver window. */
  advanceIncrement(unitCode: string, step = 50): void {
    const unit = this.unitState(unitCode);
    unit.increment = (unit.increment + step) & INCREMENT_MAX;
    this.persist();
  }

  isConfigured(unitCode: string): boolean {
    return this.unitState(unitCode).configured;
  }

  setConfigured(unitCode: string, configured = true): void {
    this.unitState(unitCode).configured = configured;
    this.persist();
  }

  /** Record that a frame was heard from a remote (auto-learn). */
  noteRemote(unitId: string, channel: string): void {
    const key = unitId.toUpperCase() + channel.toUpperCase();
    const existing = this.data.remotes[key];
    if (existing) {
      existing.lastSeen = new Date().toISOString();
      existing.frames += 1;
    } else {
      this.data.remotes[key] = {
        unitId: unitId.toUpperCase(),
        channel: channel.toUpperCase(),
        lastSeen: new Date().toISOString(),
        frames: 1,
      };
    }
    this.persist();
  }

  /** All remotes that have been heard, sorted by unit code. */
  knownRemotes(): RemoteEntry[] {
    return Object.values(this.data.remotes).sort((a, b) => a.unitId.localeCompare(b.unitId));
  }

  /** True when stick unit has been given a configured increment and used. */
  needsInit(unitCode: string): boolean {
    const unit = this.unitState(unitCode);
    return !unit.configured && unit.increment === 0;
  }

  /** Remember the last used unit code (for UIs/debug). */
  get defaultUnit(): string {
    return DEFAULT_UNIT_CODE;
  }
}
