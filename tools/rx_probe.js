#!/usr/bin/env node
/* RX-only probe v2 for the Becker Centronic USB stick.
 * READ-ONLY: opens the port and only listens - nothing is ever written, so no
 * radio traffic is transmitted. Prints every byte escaped (STX/ETX visible) and
 * decodes known Centronic frames.
 */
const { SerialPort } = require('serialport');

require('ts-node').register({ transpileOnly: true, compilerOptions: { module: 'commonjs', target: 'ES2018' } });
const p = require('../src/lib/protocol');

const device = process.argv[2] || '/dev/cu.usbmodem11301';
const seconds = Number(process.argv[3] || 120);

const OWN = new Set(['1737B', '1737C', '1737D', '1737E', '1737F']);
const NAMES = {
  0x00: 'release', 0x10: 'stop', 0x20: 'up', 0x24: 'up-interm',
  0x40: 'down', 0x44: 'down-interm', 0x81: 'train-3s', 0x82: 'train-6s', 0x83: 'train-9s',
};

const esc = (buf) => [...buf].map((b) => (b < 0x20 || b > 0x7e ? `<${b.toString(16).padStart(2, '0')}>` : String.fromCharCode(b))).join('');

const port = new SerialPort({ path: device, baudRate: 115200, autoOpen: false });
port.open((err) => {
  if (err) {
    console.error('open failed:', err.message);
    process.exit(1);
  }
  console.log(`READ-ONLY on ${device} for ${seconds}s - press fobs now (nothing is transmitted).`);
  const parser = new p.PacketParser();
  const t0 = Date.now();
  let bytes = 0;
  port.on('data', (chunk) => {
    bytes += chunk.length;
    for (const pkt of parser.feed(chunk)) {
      const name = NAMES[pkt.command] || '0x' + pkt.command.toString(16);
      const stamp = ((Date.now() - t0) / 1000).toFixed(1).padStart(6);
      console.log(
        `[${stamp}s] PARSED unit=${pkt.unitId}${OWN.has(pkt.unitId) ? '(stick)' : ''} ch=${pkt.channel} inc=${pkt.increment} (0x${pkt.increment.toString(16)}) cmd=${name} raw=${esc(pkt.raw)}`,
      );
    }
    console.log(`        +${chunk.length}B: ${esc(chunk)}`);
  });
  setTimeout(() => {
    console.log(`done: ${bytes} raw bytes total`);
    port.close(() => process.exit(0));
  }, seconds * 1000);
});
