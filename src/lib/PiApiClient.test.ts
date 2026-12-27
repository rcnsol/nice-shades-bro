import { COMMAND_GAP_MS, PiApiClient, Transport, TransportResponse } from './PiApiClient';

interface RecordedCall {
  url: string;
  at: number;
}

/** Fake transport that records calls and returns scripted responses in order. */
function makeTransport(responses: Array<TransportResponse | Error>): Transport & { calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const transport = (url: string): Promise<TransportResponse> => {
    calls.push({ url, at: Date.now() });
    const next = responses.shift();
    if (next instanceof Error) {
      return Promise.reject(next);
    }
    return Promise.resolve(next || { statusCode: 200, body: '' });
  };
  return Object.assign(transport, { calls });
}

const ok: TransportResponse = { statusCode: 200, body: '{"channel":2,"action":"up"}' };

describe('PiApiClient', () => {
  test('maps a command to the Pi API route', () => {
    expect(PiApiClient.pathFor(2, 'up')).toBe('/api/control/2/up');
    expect(PiApiClient.pathFor(7, 'stop')).toBe('/api/control/7/stop');
  });

  test('resolves on 2xx and sends the full URL to the transport', async () => {
    const transport = makeTransport([ok]);
    const client = new PiApiClient({ url: 'http://pi.test:8000/' }, transport);
    await client.send(2, 'up');
    expect(transport.calls).toHaveLength(1);
    expect(transport.calls[0].url).toBe('http://pi.test:8000/api/control/2/up');
  });

  test('rejects when the Pi API answers with an error status', async () => {
    const transport = makeTransport([{ statusCode: 502, body: '{"detail":"stick write failed"}' }]);
    const client = new PiApiClient({ url: 'http://pi.test' }, transport);
    await expect(client.send(2, 'down')).rejects.toThrow('HTTP 502');
  });

  test('rejects when the Pi API cannot be reached', async () => {
    const transport = makeTransport([new Error('ECONNREFUSED')]);
    const client = new PiApiClient({ url: 'http://pi.test' }, transport);
    await expect(client.send(1, 'up')).rejects.toThrow('ECONNREFUSED');
  });

  test('commands are sent one at a time with a pause in between', async () => {
    const transport = makeTransport([ok, ok, ok]);
    const client = new PiApiClient({ url: 'http://pi.test' }, transport);
    const start = Date.now();
    await Promise.all([client.send(1, 'up'), client.send(1, 'stop'), client.send(1, 'down')]);
    const urls = transport.calls.map((c) => c.url);
    expect(urls).toEqual([
      'http://pi.test/api/control/1/up',
      'http://pi.test/api/control/1/stop',
      'http://pi.test/api/control/1/down',
    ]);
    expect(transport.calls[1].at - transport.calls[0].at).toBeGreaterThanOrEqual(COMMAND_GAP_MS - 20);
    expect(transport.calls[2].at - transport.calls[1].at).toBeGreaterThanOrEqual(COMMAND_GAP_MS - 20);
    expect(Date.now() - start).toBeGreaterThanOrEqual(2 * COMMAND_GAP_MS - 40);
  });

  test('a failed command does not block the commands queued behind it', async () => {
    const transport = makeTransport([{ statusCode: 500, body: 'boom' }, ok]);
    const client = new PiApiClient({ url: 'http://pi.test' }, transport);
    const results = await Promise.allSettled([client.send(1, 'up'), client.send(1, 'stop')]);
    expect(results[0].status).toBe('rejected');
    expect(results[1].status).toBe('fulfilled');
    expect(transport.calls.map((c) => c.url)).toEqual([
      'http://pi.test/api/control/1/up',
      'http://pi.test/api/control/1/stop',
    ]);
  });
});
