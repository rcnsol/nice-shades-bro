<div style="display: flex; justify-content: center; align-items: center;">
<img src="https://github.com/rcnsol/nice-shades-bro/blob/main/resource/homebridge.png" width="150"> + Centronic
</div>

# *Nice shades, bro!* Homebridge Plugin

Homebridge plugin for controlling **Becker Centronic** RF receivers - Becker
roller shutters and **Roto roof-window blinds** - through the **Centronic USB
stick** (order no. 4035 200 041 0 / 4035 000 041 0), with **rolling-code-aware
counters** so the blinds respond on the first try even after you used the
manufacturer's hand remote.


## What was wrong (and what this branch fixes)

Every Centronic frame carries a **16-bit increment counter**. A receiver only
accepts a frame whose increment is within **+1..+49** of the last value it saw
*from that sender*. The USB stick emulates five senders (`1737B`..`1737F`),
each with its own counter. The original plugin transmitted frames but never
managed those counters across restarts, retries or ignored commands - so after
stale/lost frames the blind would silently ignore the stick until you pressed
the same command several times (each press nudges the counter +1 until it
lands back inside the acceptance window).

This branch:

- **persists** each emulated unit's counter (`nice-shades-bro.state.json`), so
  restarts don't rewind the counters;
- **parses every frame the stick hears** (read-only RX), learning your physical
  remotes' unit IDs;
- optionally **adopts counters from heard remotes** (relevant on installs
  where remotes really do roll codes);
- on a **repeated command within 60 s**, sends a **3x burst** of the same
  command - the protocol's documented "receiver re-adopts the sender's counter
  after 3 identical commands" recovery, so a second HomeKit press that used to
  do nothing now forces the command through;
- paces the TX queue (0.3 s gap, hold-off while RF traffic is on the air) -
  back-to-back frames get garbled otherwise;
- survives serial reconnects (stick unplug/re-plug, Pi reboot);
- tracks fob-driven movement in HomeKit via `remoteId` per blind.

Verified by wire captures on real hardware (2026-12): Roto fobs `26F3C`,
`28B68`, `28651` send *fixed* frames (increment field `0000` on every press),
their commands decode as UP=`0x20`, STOP=`0x10`, DOWN=`0x40`, release=`0x00`,
and all frames match `chk = 0x03 - sum(body40) mod 256` inside
`STX + 42 chars + ETX`.

## Installation

### Homebridge docker / hb-service (manual install)

1. Put this branch onto the host (e.g. `/opt/nice-shades-bro`) - the stick can
   stay on the Pi, the plugin must run where homebridge runs; if that is a
   different machine, share the Pi's serial port with ser2net/socat.
2. `npm install --omit=dev && npm run build`
3. Point homebridge at the built plugin via a local file dependency:

   ```json
   {
     "dependencies": {
       "nice-shades-bro": "file:/opt/nice-shades-bro"
     }
   }
   ```

   then restart homebridge (in Homebridge UI: reinstall the plugin or restart
   the bridge so npm links the dependency in).

### Via npm release distribution

If published: `npm install -g --unsafe-perm nice-shades-bro`.

## Configuration

```json
{
  "platforms": [
    {
      "name": "NiceShadesBro",
      "platform": "NiceShadesBro",
      "covers": [
        { "name": "Roof window left",  "channel": 1, "remoteId": "26F3C", "travelTime": 25 },
        { "name": "Roof window mid",   "channel": 2, "remoteId": "28B68", "travelTime": 25 },
        { "name": "Roof window right", "channel": 3, "remoteId": "28651", "travelTime": 25 }
      ],
      "options": {
        "device": "/dev/serial/by-id/usb-BECKER-ANTRIEBE_GmbH_CDC_RS232_v125_Centronic-if00",
        "rollingCodeMode": "hybrid"
      }
    }
  ]
}
```

| Field | Meaning |
|---|---|
| `covers[].channel` | Centronic channel the receiver listens on |
| `covers[].unitCode` | Emulated sender unit `1737B`..`1737F` - leave empty to auto-assign |
| `covers[].remoteId` | 5-hex unit code of the blind's hand remote (from the log). Makes the HomeKit tile follow fob movement. |
| `covers[].travelTime` | Seconds for full travel; drives position estimation |
| `options.device` | Serial path of the stick; use the stable `/dev/serial/by-id/...` link |
| `options.rollingCodeMode` | `hybrid` (default) / `jump` / `resync` / `off` |
| `options.alwaysRepeat` | Send every frame N times (1-3). 3 costs RF time but is the strongest desync recovery |
| `options.storageFile` | Where counter state lives (default: `nice-shades-bro.state.json` in the homebridge cwd) |

### Pairing a blind with the stick

1. Put the blind in **pairing mode**: on Roto receivers press and hold the
   programming/reset button until the blind acknowledges (clack/beep); on
   Becker receivers use the hand remote's pair button.
2. While in pairing mode, send the train sequence once from the machine with
   the stick:

   ```js
   const { CentronicUSB } = require('nice-shades-bro/dist/lib/CentronicUSB');
   const stick = new CentronicUSB({ device: '/dev/ttyACM0' });
   stick.connect();
   stick.trainSequence('1737B', 1); // unit + channel from your config
   ```

### Finding your remotes' unit codes (remoteId)

The plugin logs every heard remote frame in debug mode:

```
CentronicUSB: RX unit=26F3C ch=0 cmd=down inc=0x0
```

Start homebridge once with debug logging and press each fob - its unit code is
logged (and persisted in the state file under `remotes`).

## Behavior details

- Blind ignores an out-of-window stick command? The next repeated command
  inside 60 s triggers a 3x burst, which makes the receiver adopt our counter
  (protocol behavior), so the third press always lands.
- `jump` mode additionally rewrites the stick counter whenever an
  out-of-window frame is *heard* from the remote mapped to that blind.
- `off` restores plain centronic-stick.py behavior (no counter management).

## Credits

Based on the protocol work of
[ole1986/centronic-py](https://github.com/ole1986/centronic-py),
[petrleocompel/hass-becker-centronic](https://github.com/petrleocompel/hass-becker-centronic)
and the [homebridge-plugin-template](https://github.com/homebridge/homebridge-plugin-template).
Wire findings for Roto hardware verified on real devices by this branch (2026-12).
