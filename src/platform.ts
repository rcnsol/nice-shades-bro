import {
  API,
  CharacteristicEventTypes,
  CharacteristicGetCallback,
  CharacteristicSetCallback,
  CharacteristicValue,
  DynamicPlatformPlugin,
  Logging,
  PlatformAccessory,
  PlatformConfig,
  Service,
} from 'homebridge';

import { PLATFORM_NAME, PLUGIN_NAME } from './settings';
import { CentronicUSB, RollMode } from './lib/CentronicUSB';
import {
  COMMAND_DOWN,
  COMMAND_DOWN_INTERMEDIATE,
  COMMAND_STOP,
  COMMAND_UP,
  COMMAND_UP_INTERMEDIATE,
  OWN_UNIT_CODES,
  ReceivedPacket,
} from './lib/protocol';

export interface CoverConfig {
  name: string;
  /** Channel 1-7 the receiver listens on. */
  channel: number;
  /** Emulated stick unit code (1737B..1737F). Defaults to the first free one. */
  unitCode?: string;
  /** "12345:2" pairs the cover position state with a physical remote. */
  remoteId?: string;
  /** Full travel time in seconds (used for position estimation). */
  travelTime?: number;
}

const TRAVEL_DEFAULT_S = 30;

interface CoverState {
  position: number; // 0 open .. 100 closed
  target: number;
  moving: 'up' | 'down' | 'stopped';
  travelTimer?: NodeJS.Timeout;
  travelS: number;
}

/**
 * Homebridge platform controlling Roto/Becker Centronic receivers through the
 * Centronic USB stick, with rolling-code reconciliation against physical remotes.
 */
export class NiceShadesPlatform implements DynamicPlatformPlugin {
  public readonly Service: typeof Service = this.api.hap.Service;
  public readonly Characteristic = this.api.hap.Characteristic;

  public readonly accessories: PlatformAccessory[] = [];
  public readonly stick: CentronicUSB;

  private readonly covers: CoverConfig[] = [];
  private readonly coverStates = new Map<string, CoverState>();

  constructor(
    public readonly log: Logging,
    public readonly config: PlatformConfig,
    public readonly api: API,
  ) {
    const logger = log;
    const options = (config.options || {}) as Record<string, unknown>;

    const rollMode = ((): RollMode => {
      const raw = String(options.rollingCodeMode || 'hybrid').toLowerCase();
      return (['jump', 'resync', 'hybrid', 'off'] as const).includes(raw as RollMode)
        ? (raw as RollMode)
        : 'hybrid';
    })();

    this.stick = new CentronicUSB(
      {
        device: String(options.device || ''),
        rollMode,
        storageFile: String(options.storageFile || ''),
        alwaysRepeat: Number(options.alwaysRepeat || 1),
      },
      {
        info: (m) => logger.info(m),
        warn: (m) => logger.warn(m),
        debug: (m) => logger.debug(m),
      },
    );

    // parse covers from config
    const rawCovers = Array.isArray(config.covers) ? config.covers : [];
    for (const raw of rawCovers) {
      const c = raw as Record<string, unknown>;
      const channel = Number(c.channel || 1);
      this.covers.push({
        name: String(c.name || `Cover ${channel}`),
        channel: Math.min(7, Math.max(1, channel)),
        unitCode: c.unitCode ? String(c.unitCode).toUpperCase() : undefined,
        remoteId: c.remoteId ? String(c.remoteId).toUpperCase() : undefined,
        travelTime: c.travelTime ? Number(c.travelTime) : undefined,
      });
    }

    this.api.on('didFinishLaunching', () => {
      this.discoverDevices();
    });
  }

  configureAccessory(accessory: PlatformAccessory): void {
    this.accessories.push(accessory);
  }

  private discoverDevices(): void {
    // assign unit codes: reuse configured ones from the store or hand out
    // emulated units in order of first use
    const store = this.stick.store;
    const used = new Set(this.covers.map((c) => c.unitCode).filter(Boolean) as string[]);
    for (const cover of this.covers) {
      if (!cover.unitCode) {
        const free = OWN_UNIT_CODES.find((c) => !used.has(c) && !this.accessoryForUnitChannel(c, cover.channel));
        cover.unitCode = free || OWN_UNIT_CODES[0];
        used.add(cover.unitCode);
      }
      if (!store.isConfigured(cover.unitCode)) {
        // Mark as configured so the first commands use the learned counter
        // (pairing via trainSequence sets this as well).
        store.setConfigured(cover.unitCode);
      }
      // RX-driven counter adoption and remote tracking map channels to units
      this.stick.registerChannelUnit(cover.channel, cover.unitCode);
      this.registerCover(cover);
    }

    this.stick.on('packet', (packet: ReceivedPacket) => this.onPacket(packet));
    this.stick.connect();
  }

  private accessoryForUnitChannel(unit: string, channel: number): PlatformAccessory | undefined {
    return this.accessories.find((a) => a.context.unitCode === unit && a.context.channel === channel);
  }

  private coverKey(unit: string, channel: number): string {
    return `${unit}:${channel}`;
  }

  private registerCover(cover: CoverConfig): void {
    const uuid = this.api.hap.uuid.generate(`nice-shades-bro:${cover.unitCode}:${cover.channel}`);
    const existing = this.accessories.find((a) => a.UUID === uuid);

    const accessory = existing || new this.api.platformAccessory(cover.name, uuid);
    accessory.context = {
      ...accessory.context,
      name: cover.name,
      unitCode: cover.unitCode,
      channel: cover.channel,
      remoteId: cover.remoteId,
    };

    if (!existing) {
      this.log.info(`Adding new cover accessory: ${cover.name} (${cover.unitCode}/${cover.channel})`);
      new CoverAccessory(this, accessory, cover);
      this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
    } else {
      this.log.info(`Restoring cover accessory from cache: ${cover.name}`);
      new CoverAccessory(this, accessory, cover);
    }
  }

  /** Position state of a cover keyed by unit/channel. */
  stateFor(unitCode: string, channel: number): CoverState {
    const key = this.coverKey(unitCode, channel);
    let state = this.coverStates.get(key);
    if (!state) {
      state = { position: 50, target: 50, moving: 'stopped', travelS: TRAVEL_DEFAULT_S };
      this.coverStates.set(key, state);
    }
    return state;
  }

  /** Travel time in seconds from config or default. */
  travelFor(unitCode: string, channel: number): number {
    const cover = this.covers.find((c) => c.unitCode === unitCode && c.channel === channel);
    const t = cover && cover.travelTime ? Number(cover.travelTime) : NaN;
    return Number.isFinite(t) && t > 0 ? t : TRAVEL_DEFAULT_S;
  }

  /** Track physical remote activity so HomeKit reflects what the fob did. */
  private onPacket(packet: ReceivedPacket): void {
    for (const cover of this.covers) {
      const remoteId = (cover.remoteId || '').toUpperCase();
      if (!remoteId) {
        continue;
      }
      const remoteUnit = remoteId.split(':')[0];
      const remoteCh = remoteId.split(':')[1];
      const matches = packet.unitId === remoteUnit && (!remoteCh || packet.channel === remoteCh || packet.channel === 'F');
      if (!matches) {
        continue;
      }
      const state = this.stateFor(cover.unitCode!, cover.channel);
      const high = packet.command & 0xf0;
      if (high === COMMAND_UP || high === (COMMAND_UP | 1) || packet.command === COMMAND_UP_INTERMEDIATE) {
        this.startTravel(state, 0, 'up', cover);
      } else if (high === COMMAND_DOWN || packet.command === COMMAND_DOWN_INTERMEDIATE) {
        this.startTravel(state, 100, 'down', cover);
      } else if (packet.command === COMMAND_STOP) {
        this.stopTravel(state);
      }
      this.pushState(cover, state);
    }
  }

  private startTravel(state: CoverState, target: number, dir: 'up' | 'down', cover: CoverConfig): void {
    state.target = target;
    state.moving = dir;
    if (state.travelTimer) {
      clearTimeout(state.travelTimer);
    }
    state.travelTimer = setTimeout(() => {
      state.position = target;
      state.moving = 'stopped';
      state.travelTimer = undefined;
      this.pushState(cover, state);
    }, state.travelS * 1000);
  }

  private stopTravel(state: CoverState): void {
    if (state.travelTimer) {
      clearTimeout(state.travelTimer);
      state.travelTimer = undefined;
    }
    state.moving = 'stopped';
  }

  private pushState(cover: CoverConfig, state: CoverState): void {
    const uuid = this.api.hap.uuid.generate(`nice-shades-bro:${cover.unitCode}:${cover.channel}`);
    const accessory = this.accessories.find((a) => a.UUID === uuid);
    const svc = accessory && accessory.getService(this.Service.Window);
    if (svc) {
      svc.getCharacteristic(this.Characteristic.CurrentPosition).updateValue(Math.round(state.position));
      svc.getCharacteristic(this.Characteristic.PositionState).updateValue(
        state.moving === 'up'
          ? this.Characteristic.PositionState.INCREASING
          : state.moving === 'down'
            ? this.Characteristic.PositionState.DECREASING
            : this.Characteristic.PositionState.STOPPED,
      );
    }
  }
}

export class CoverAccessory {
  private service: Service;
  private state: CoverState;

  constructor(
    private readonly platform: NiceShadesPlatform,
    private readonly accessory: PlatformAccessory,
    private readonly cover: CoverConfig,
  ) {
    this.accessory.getService(this.platform.Service.AccessoryInformation)!
      .setCharacteristic(this.platform.Characteristic.Manufacturer, 'Becker / Roto (Centronic)')
      .setCharacteristic(this.platform.Characteristic.Model, 'Centronic receiver')
      .setCharacteristic(this.platform.Characteristic.SerialNumber, `CU-${cover.unitCode}-${cover.channel}`);

    this.service = this.accessory.getService(this.platform.Service.Window)
      || this.accessory.addService(this.platform.Service.Window, cover.name, `cover-${cover.unitCode}-${cover.channel}`);
    this.service.setCharacteristic(this.platform.Characteristic.Name, cover.name);

    this.state = platform.stateFor(cover.unitCode!, cover.channel);
    this.state.travelS = platform.travelFor(cover.unitCode!, cover.channel);

    const pos = this.service.getCharacteristic(this.platform.Characteristic.CurrentPosition);
    pos.on(CharacteristicEventTypes.SET, this.onSetPosition.bind(this))
      .on(CharacteristicEventTypes.GET, this.onGetPosition.bind(this));
    const state = this.service.getCharacteristic(this.platform.Characteristic.PositionState);
    state.on(CharacteristicEventTypes.GET, this.onGetPositionState.bind(this));
    const target = this.service.getCharacteristic(this.platform.Characteristic.TargetPosition);
    target.on(CharacteristicEventTypes.SET, this.onSetTarget.bind(this))
      .on(CharacteristicEventTypes.GET, this.onGetTarget.bind(this));
  }

  private get stick(): CentronicUSB {
    return this.platform.stick;
  }

  /** Send a centronic command for this cover. */
  private cmd(command: number): void {
    this.stick.send(this.cover.unitCode!, this.cover.channel, command);
  }

  private onSetPosition(value: CharacteristicValue, cb: CharacteristicSetCallback): void {
    const target = Math.max(0, Math.min(100, Number(value)));
    this.state.target = target;
    const delta = target - this.state.position;

    if (Math.abs(delta) < 5) {
      // within deadband: treat as stop if moving
      this.cmd(COMMAND_STOP);
      this.platform['stopTravel'](this.state);
      this.state.position = this.state.target;
      cb(null);
      return;
    }
    const dir = delta > 0 ? 'down' : 'up';
    this.cmd(dir === 'down' ? COMMAND_DOWN : COMMAND_UP);
    this.state.moving = dir;
    if (this.state.travelTimer) {
      clearTimeout(this.state.travelTimer);
    }
    const travelS = Math.max(1, Math.round(Math.abs(delta) / 100 * this.state.travelS));
    this.state.travelTimer = setTimeout(() => {
      this.state.position = this.state.target;
      this.state.moving = 'stopped';
      this.state.travelTimer = undefined;
      this.service
        .getCharacteristic(this.platform.Characteristic.CurrentPosition)
        .updateValue(this.state.position);
      this.service
        .getCharacteristic(this.platform.Characteristic.PositionState)
        .updateValue(this.platform.Characteristic.PositionState.STOPPED);
    }, travelS * 1000);
    cb(null);
  }

  private onGetPosition(cb: CharacteristicGetCallback): void {
    cb(null, Math.round(this.state.position));
  }

  private onGetPositionState(cb: CharacteristicGetCallback): void {
    const ps = this.platform.Characteristic.PositionState;
    cb(null, this.state.moving === 'up' ? ps.INCREASING : this.state.moving === 'down' ? ps.DECREASING : ps.STOPPED);
  }

  private onGetTarget(cb: CharacteristicGetCallback): void {
    cb(null, Math.round(this.state.target));
  }

  private onSetTarget(value: CharacteristicValue, cb: CharacteristicSetCallback): void {
    this.onSetPosition(value, cb);
  }
}
