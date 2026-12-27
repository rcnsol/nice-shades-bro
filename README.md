<div style="display: flex; justify-content: center; align-items: center;">
<img src="https://github.com/rcnsol/nice-shades-bro/blob/main/resource/homebridge.png" width="150"> + Centronic
</div>

# *Nice shades, bro!* Homebridge Plugin

Homebridge plugin for controlling **Becker Centronic** RF receivers - Becker
roller shutters and **Roto roof-window blinds** - through the **becker-api**
HTTP service running on the Raspberry Pi that owns the Centronic USB stick
(order no. 4035 200 041 0 / 4035 000 041 0).

## Architecture

```
HomeKit -> Homebridge (this plugin) -> HTTP -> becker-api on the Pi -> Centronic USB stick -> RF -> blinds
```

The plugin is a thin HTTP client. It does **not** open a serial port, build
Centronic frames or manage rolling-code counters itself - that is the job of
the `becker-api` service on the Pi, which keeps the counter state in a SQLite
database next to the service (`pybecker.db`).

Commands are sent one at a time with a short pause between them (back-to-back
RF frames get garbled), and every command waits for the Pi to confirm it. If
the Pi reports that a frame could not be sent, HomeKit shows an error instead of
silently pretending the blind moved.

## Installation

1. Make sure the `becker-api` service on your Pi is reachable from the
   Homebridge host (default port 8000). A quick check from the Homebridge host:

   ```sh
   curl http://becker-api.local:8000/api/control/
   ```

2. Put this branch on the Homebridge host (e.g. `/opt/nice-shades-bro`).

3. Install and build it:

   ```sh
   npm install --omit=dev && npm run build
   ```

4. Point homebridge at the built plugin via a local file dependency:

   ```json
   {
     "dependencies": {
       "nice-shades-bro": "file:/opt/nice-shades-bro"
     }
   }
   ```

   then restart homebridge (in Homebridge UI: reinstall the plugin or restart
   the bridge so npm links the dependency in).

## Configuration

```json
{
  "platforms": [
    {
      "name": "NiceShadesBro",
      "platform": "NiceShadesBro",
      "covers": [
        { "name": "Roof window left",  "channel": 1, "travelTime": 25 },
        { "name": "Roof window mid",   "channel": 2, "travelTime": 25 },
        { "name": "Roof window right", "channel": 3, "travelTime": 25 }
      ],
      "options": {
        "url": "http://becker-api.local:8000"
      }
    }
  ]
}
```

| Field | Meaning |
|---|---|
| `covers[].channel` | Centronic channel the receiver listens on (1-7); sent to the Pi API as `/api/control/{channel}/{up,down,stop}` |
| `covers[].travelTime` | Seconds for full travel; drives position estimation |
| `options.url` | Base URL of the becker-api service (default `http://becker-api.local:8000`) |
| `options.timeoutMs` | How long to wait for the Pi to confirm a command (default 4000 ms) |

### Pairing a blind with the stick

The plugin does **not** offer a pairing control. To pair a blind, put it in
**pairing mode** and call the Pi API's pair endpoint once:

```sh
curl -X POST http://becker-api.local:8000/api/control/1/pair
```

(on Roto receivers: press and hold the programming/reset button until the
blind acknowledges; on Becker receivers use the hand remote's pair button).

## Behavior details

- Position is estimated from `travelTime`; the Centronic system has no
  position feedback, so the HomeKit tile is an estimate (fob operation is not
  reflected).
- A command that the Pi cannot deliver is reported to HomeKit as an error and
  logged by the plugin.
- Commands to the Pi are serialized with a 0.3 s pause between them.

## History: the rolling-code work (serial mode, up to commit 0c67c7a)

Earlier commits on this branch implemented direct-serial control of the stick
with rolling-code-aware counters. That serial mode has been removed in favour
of the HTTP architecture above. The protocol findings remain valid and are
the basis for the Pi-side handling:

- Every Centronic frame carries a **16-bit increment counter**; a receiver only
  accepts a frame whose increment is within **+1..+49** of the last value it saw
  from that sender. The USB stick emulates five senders in one block
  (`1737B`..`1737F`), each with its own counter.
- On a repeated command the plugin's serial mode sent a **3x burst** of the
  same command - the protocol's documented "receiver re-adopts the sender's
  counter after 3 identical commands" recovery.
- The Roto hand fobs send *fixed* frames (increment field `0000` on every
  press, no rolling code) and transmit on both press and release; their
  commands decode as UP=`0x20`, STOP=`0x10`, DOWN=`0x40`, release=`0x00`,
  and all frames match
  `chk = 0x03 - sum(body40) mod 256` inside `STX + 42 chars + ETX`.

## Credits

Based on the protocol work of
[ole1986/centronic-py](https://github.com/ole1986/centronic-py),
[petrleocompel/hass-becker-centronic](https://github.com/petrleocompel/hass-becker-centronic)
and the [homebridge-plugin-template](https://github.com/homebridge/homebridge-plugin-template).
Wire findings for Roto hardware verified on real devices (2026-12).
