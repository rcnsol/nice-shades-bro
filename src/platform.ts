import {
  API,
  Characteristic,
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
import { PiApiClient, REQUEST_TIMEOUT_MS } from './lib/PiApiClient';
import { DEFAULT_API_URL } from './lib/constants';

export interface CoverConfig {
  name: string;
  /** Channel 1-7 the receiver listens on. */
  channel: number;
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
 * becker-api service on a Raspberry Pi that owns the Centronic USB stick.
 */
export class NiceShadesPlatform implements DynamicPlatformPlugin {
  public readonly Service: typeof Service;
  public readonly Characteristic: typeof Characteristic;

  public readonly accessories: PlatformAccessory[] = [];
  public readonly api: API;
  public readonly apiClient: PiApiClient;

  private readonly covers: CoverConfig[] = [];
  private readonly coverStates = new Map<number, CoverState>();

  constructor(
    public readonly log: Logging,
    public readonly config: PlatformConfig,
    api: API,
  ) {
    this.api = api;
    this.Service = this.api.hap.Service;
    this.Characteristic = this.api.hap.Characteristic;
    const options = (config.options || {}) as Record<string, unknown>;

    this.apiClient = new PiApiClient({
      url: String(options.url || DEFAULT_API_URL),
      timeoutMs: Number(options.timeoutMs || REQUEST_TIMEOUT_MS),
    });

    // parse covers from config
    const rawCovers = Array.isArray(config.covers) ? config.covers : [];
    for (const raw of rawCovers) {
      const c = raw as Record<string, unknown>;
      const channel = Number(c.channel || 1);
      this.covers.push({
        name: String(c.name || `Cover ${channel}`),
        channel: Math.min(7, Math.max(1, channel)),
        travelTime: c.travelTime ? Number(c.travelTime) : undefined,
      });
    }

    api.on('didFinishLaunching', () => {
      this.discoverDevices();
    });
  }

  configureAccessory(accessory: PlatformAccessory): void {
    this.accessories.push(accessory);
  }

  private discoverDevices(): void {
    for (const cover of this.covers) {
      this.registerCover(cover);
    }
  }

  private registerCover(cover: CoverConfig): void {
    const uuid = this.api.hap.uuid.generate(`nice-shades-bro:${cover.channel}`);
    const existing = this.accessories.find((a) => a.UUID === uuid);

    const accessory = existing || new this.api.platformAccessory(cover.name, uuid);
    accessory.context = {
      ...accessory.context,
      name: cover.name,
      channel: cover.channel,
    };

    if (!existing) {
      this.log.info(`Adding new cover accessory: ${cover.name} (channel ${cover.channel})`);
      new CoverAccessory(this, accessory, cover);
      this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
    } else {
      this.log.info(`Restoring cover accessory from cache: ${cover.name}`);
      new CoverAccessory(this, accessory, cover);
    }
  }

  /** Position state of a cover keyed by channel. */
  stateFor(channel: number): CoverState {
    let state = this.coverStates.get(channel);
    if (!state) {
      state = { position: 50, target: 50, moving: 'stopped', travelS: TRAVEL_DEFAULT_S };
      this.coverStates.set(channel, state);
    }
    return state;
  }

  /** Travel time in seconds from config or default. */
  travelFor(channel: number): number {
    const cover = this.covers.find((c) => c.channel === channel);
    const t = cover && cover.travelTime ? Number(cover.travelTime) : NaN;
    return Number.isFinite(t) && t > 0 ? t : TRAVEL_DEFAULT_S;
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
      .setCharacteristic(this.platform.Characteristic.SerialNumber, `CU-${cover.channel}`);

    this.service = this.accessory.getService(this.platform.Service.Window)
      || this.accessory.addService(this.platform.Service.Window, cover.name, `cover-${cover.channel}`);
    this.service.setCharacteristic(this.platform.Characteristic.Name, cover.name);

    this.state = platform.stateFor(cover.channel);
    this.state.travelS = platform.travelFor(cover.channel);

    const pos = this.service.getCharacteristic(this.platform.Characteristic.CurrentPosition);
    pos.on(CharacteristicEventTypes.SET, this.onSetPosition.bind(this))
      .on(CharacteristicEventTypes.GET, this.onGetPosition.bind(this));
    const state = this.service.getCharacteristic(this.platform.Characteristic.PositionState);
    state.on(CharacteristicEventTypes.GET, this.onGetPositionState.bind(this));
    const target = this.service.getCharacteristic(this.platform.Characteristic.TargetPosition);
    target.on(CharacteristicEventTypes.SET, this.onSetTarget.bind(this))
      .on(CharacteristicEventTypes.GET, this.onGetTarget.bind(this));
  }

  /** Send a command for this cover through the Pi API and report failures to HomeKit. */
  private cmd(command: 'up' | 'down' | 'stop', cb: CharacteristicSetCallback): void {
    this.platform.apiClient.send(this.cover.channel, command).then(
      () => cb(null),
      (e: Error) => {
        this.platform.log.error(`Channel ${this.cover.channel} ${command} failed: ${e.message}`);
        cb(new Error(`blind ${this.cover.name}: ${e.message}`));
      },
    );
  }

  private onSetPosition(value: CharacteristicValue, cb: CharacteristicSetCallback): void {
    const target = Math.max(0, Math.min(100, Number(value)));
    this.state.target = target;
    const delta = target - this.state.position;

    if (Math.abs(delta) < 5) {
      // within deadband: treat as stop if moving
      this.state.moving = 'stopped';
      if (this.state.travelTimer) {
        clearTimeout(this.state.travelTimer);
        this.state.travelTimer = undefined;
      }
      this.state.position = target;
      this.cmd('stop', cb);
      return;
    }
    const dir = delta > 0 ? 'down' : 'up';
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
    this.cmd(dir, cb);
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
