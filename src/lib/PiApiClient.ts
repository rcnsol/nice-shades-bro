import * as http from 'http';
import * as https from 'https';
import { URL } from 'url';

import { DEFAULT_API_URL } from './constants';

/** Timeout for a single command request (the API answers after the frame went out). */
export const REQUEST_TIMEOUT_MS = 4000;

/** Pause between consecutive commands: back-to-back RF frames get garbled. */
export const COMMAND_GAP_MS = 300;

export interface PiApiOptions {
  /** Base URL of the becker-api on the Pi, e.g. http://becker-api.local:8000. */
  url?: string;
  /** Per-request timeout in milliseconds. */
  timeoutMs?: number;
}

export interface TransportResponse {
  statusCode: number;
  body: string;
}

/** Performs one HTTP request; overridable for tests. */
export type Transport = (url: string, timeoutMs: number) => Promise<TransportResponse>;

/** Thrown when the Pi API rejected a command or could not be reached. */
export class PiApiError extends Error {
  constructor(
    message: string,
    public readonly statusCode: number | undefined,
    public readonly body: string,
  ) {
    super(message);
    this.name = 'PiApiError';
  }
}

function httpRequest(url: string, timeoutMs: number): Promise<TransportResponse> {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const client = target.protocol === 'https:' ? https : http;
    const req = client.request(
      target,
      { method: 'GET', timeout: timeoutMs, headers: { Accept: 'application/json' } },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => resolve({
          statusCode: res.statusCode || 0,
          body: Buffer.concat(chunks).toString('utf8'),
        }));
      },
    );
    req.on('timeout', () => req.destroy(new Error(`timed out after ${timeoutMs} ms`)));
    req.on('error', reject);
    req.end();
  });
}

/** HTTP client for the becker-api service running on the Pi that owns the USB stick. */
export class PiApiClient {
  public readonly baseUrl: string;

  private readonly transport: Transport;
  private readonly timeoutMs: number;
  private queue: Array<() => Promise<void>> = [];
  private draining = false;

  constructor(options: PiApiOptions = {}, transport?: Transport) {
    this.baseUrl = (options.url || DEFAULT_API_URL).replace(/\/+$/, '');
    this.transport = transport || httpRequest;
    this.timeoutMs = options.timeoutMs || REQUEST_TIMEOUT_MS;
  }

  /** API route for a command on a channel. */
  static pathFor(channel: number, command: string): string {
    return `/api/control/${channel}/${command}`;
  }

  /** Queues a command and resolves once the Pi API has accepted it. */
  send(channel: number, command: string): Promise<void> {
    return this.enqueue(() => this.request(PiApiClient.pathFor(channel, command)));
  }

  private async request(path: string): Promise<void> {
    let res: TransportResponse;
    try {
      res = await this.transport(this.baseUrl + path, this.timeoutMs);
    } catch (e) {
      throw new PiApiError(
        `Pi API request for ${path} failed: ${(e as Error).message}`,
        undefined,
        '',
      );
    }
    if (res.statusCode < 200 || res.statusCode >= 300) {
      throw new PiApiError(
        `Pi API rejected ${path}: HTTP ${res.statusCode}${res.body ? ` ${res.body}` : ''}`,
        res.statusCode,
        res.body,
      );
    }
  }

  private enqueue(task: () => Promise<void>): Promise<void> {
    if (this.queue.length >= 100) {
      return Promise.reject(new PiApiError('Pi API command queue full', undefined, ''));
    }
    return new Promise<void>((resolve, reject) => {
      this.queue.push(() => task().then(resolve, reject));
      void this.drain();
    });
  }

  private async drain(): Promise<void> {
    if (this.draining) {
      return;
    }
    this.draining = true;
    try {
      while (this.queue.length > 0) {
        const task = this.queue.shift()!;
        await task();
        await sleep(COMMAND_GAP_MS);
      }
    } finally {
      this.draining = false;
    }
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
