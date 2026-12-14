# lw.comm-server

> **Actively maintained fork** of [LaserWeb/lw.comm-server](https://github.com/LaserWeb/lw.comm-server), which is no longer maintained. Issues and pull requests welcome here.

**lw.comm-server** is the unified communications server for LaserWeb4 (and compatible frontends). It acts as the gateway between your machine controller and the browser-based UI, handling all interface and firmware-specific protocol details so the frontend doesn't have to.

[![Build and Release](https://github.com/colintrachte/lw.comm-server/actions/workflows/build.yml/badge.svg)](https://github.com/colintrachte/lw.comm-server/actions/workflows/build.yml)

---

## What's different in this fork

- **Node.js 20 or later** — see `engines` in `package.json` for the runtime requirements
- **GrblHAL support** — firmware detection now handles `grblHAL 1.1` in addition to standard `Grbl 1.1`
- **jogCancel command** — real-time jog cancellation for all supported firmwares (grbl `0x85`, TinyG feed hold + queue flush, Smoothie halt, Marlin queue clear)
- **Server-side settings persistence** — UI settings saved to `lw.settings.json` on the server, synced to all connected clients automatically
- **GitHub Actions CI** — replaces the dead Travis CI config with working multi-platform builds and semantic versioning
- **Systemd service fix** — corrected `WEB_PORT` env var name in the sample service file

---

## Communication structure

[![Communication diagram](doc/communications-diagram.jpg)](doc/communications-diagram.jpg)

The frontend communicates with the server over WebSockets. One machine connection is shared by all browser tabs. USB, Telnet and ESP8266 use the same line parser and firmware handlers.

---

## Supported interfaces

| Interface | Status |
|---|---|
| Serial over USB | ✅ Working |
| WebSocket to ESP8266 (WLAN-to-serial gateway) | ✅ Working |
| Telnet over network / WLAN | ✅ Working |

---

## Supported firmwares

| Firmware | Status |
|---|---|
| Grbl (ATmega328) | ✅ Full support |
| GrblHAL | ✅ Full support (added in this fork) |
| Grbl MEGA / RAMPS (Arduino Mega 2560) | ✅ Full support |
| Grbl-LPC (Smoothieboard, MKS SBASE, Azteeg, C3D) | ✅ Full support |
| Smoothieware | ✅ Full support |
| TinyG / g2core | ✅ Full support |
| Marlin | ⚠️ Partial |
| MarlinKimbra | ⚠️ Partial |
| RepRapFirmware | ⚠️ Partial |

---

## Installation

**Requirements** are Node.js 20+ and npm 10+, as declared in `package.json`.

```bash
# Clone this fork
git clone https://github.com/colintrachte/lw.comm-server.git
cd lw.comm-server

# Install the locked dependencies and run the simulated tests
npm ci
npm test

# Start the server
npm start
```

The server will print its local URL on startup. Open that address in your browser to connect the LaserWeb4 UI.

### Running as a systemd service (Linux / Raspberry Pi)

A sample service file is included. Set `User` and `WorkingDirectory` in `lw.comm-server.service` for your installation. If Node is outside the system search path, use its absolute path in `ExecStart`. Configure a writable `DATA_DIR` if the application directory is read-only.

```bash
sudo ln -s $(pwd)/lw.comm-server.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now lw.comm-server
```

### Running with Docker

```bash
docker build -t lw.comm-server .
docker run -p 8000:8000 -e DATA_DIR=/data -v laserweb-data:/data lw.comm-server
```

This example starts the network service and persists settings in a volume. USB access requires separate host device configuration.

---

## Configuration

Copy `conf.env` to `.env` and edit as needed. Key settings:

| Variable | Default | Description |
|---|---|---|
| `WEB_PORT` | `8000` | Port the web UI and WebSocket server listens on |
| `VERBOSE_LEVEL` | `1` | Console logging level |
| `LOG_LEVEL` | `0` | File logging level, disabled at zero |
| `UI_PATH` | `app` | Built frontend directory |
| `DATA_DIR` | server directory | Writable directory for `lw.settings.json` and `logfile.txt` |
| `RESET_ON_CONNECT` | `1` | Default reset flag, overridable by the client |
| `FIRMWARE_WAIT_TIME` | `10` | Detection timeout in seconds, zero disables the timeout |

The server reads `.env` beside `config.js`. Relative paths resolve from the server directory even when launched elsewhere. Environment variables take precedence. If you change `DATA_DIR`, existing settings stay at the old path. Back up and copy them before switching directories.

For development, point `UI_PATH` at a frontend build, for example `../LaserWeb4/dist`. To refresh the bundled assets explicitly, run `npm run update_frontend -- "path/to/dist"` or omit the argument to use `UI_PATH`. The command checks for a separate build with nonempty `index.html` and `index.js`, copies files, and leaves stale assets and Git staging for review.

---

## Socket API

The frontend communicates with the server via WebSocket events.

### Commands (client → server)

| Command | Description |
|---|---|
| `firstLoad` | Request initial config and settings on connect |
| `getSettings` | Request persisted UI settings |
| `saveSettings(data)` | Persist UI settings; broadcasts update to all clients |
| `connectTo("iface,port,baud[,reset]")` | Connect to a machine |
| `runJob(gcode)` | Send and run a gcode file |
| `runCommand(line)` | Send a single gcode line |
| `jog("axis,dist,feed")` | Execute a single-axis jog move |
| `jogTo({x, y, z, mode, feed})` | Execute a multi-axis jog move |
| `jogCancel` | Cancel an in-progress jog (real-time, firmware-specific) |
| `pause` | Pause the running job |
| `resume` | Resume from pause |
| `stop` | Stop the running job immediately |
| `home(axis)` | Home one or all axes |
| `setZero(axis)` | Zero one or all axes |
| `gotoZero(axis)` | Fast move to zero |
| `feedOverride(value)` | Adjust feed rate override |
| `spindleOverride(value)` | Adjust spindle/laser power override |
| `laserTest("power,duration,maxS")` | Fire laser for test |
| `resetMachine` | Reset the controller |
| `clearAlarm` | Clear controller alarm state |
| `closePort` | Disconnect from machine |

### Events (server → client)

| Event | Description |
|---|---|
| `settingsData` | Persisted UI settings object |
| `serverConfig` | Server configuration |
| `interfaces` | List of supported connection interfaces |
| `ports` | List of available serial ports |
| `activePort` | Currently connected port |
| `connectStatus` | Connection state changes |
| `firmware` | Detected firmware name and version |
| `data` | Raw data from machine (positions, responses) |
| `wPos` | Work coordinate position |
| `mPos` | Machine coordinate position |
| `runStatus` | Job run state (run / hold / idle) |
| `qCount` | Server-side queue depth |
| `error` | Server error message |

---

A job reports `finished` once the controller acknowledges its last queued line. Only then does the next queued job start. This describes communications progress. It does not confirm physical motion has ended. An interrupted connection discards the old queue. After a controller error, review the report and clear the queue before submitting more work.

## Development and testing

Run `npm test` for the Node test suite, or `node --test tests/queue.test.js` for one area. Tests use simulated devices, timers and job hooks. They do not validate physical machine behavior.

| Module | Owns |
|---|---|
| `server.js` | HTTP, browser events and command routing |
| `connection.js` | Transport lifecycle, discovery and per-connection timers |
| `protocol.js` | Firmware detection, parsing and status reports |
| `queue.js` | Buffer accounting, acknowledgment order and job progress |
| `mpg.js` | Optional handheld controller support |
| `config.js`, `settings.js` | Runtime configuration and persisted UI settings |

## Releases

Pull requests run the test suite. On `master` or manual dispatch, the release workflow tests the commit, builds all three packages, and then pushes the tag. It derives a semantic version from conventional commits since the highest reachable release tag and uses the source package version as a minimum. The reported server version preserves the three-digit patch format. The communications API version is independent. Each release includes portable archives for Linux, macOS, and Windows — no installer required.

- `feat:` commits increment the minor version
- `fix:` / other commits increment the patch version  
- `BREAKING CHANGE` in the subject or `feat!:` increments the major version

Download the latest release from the [Releases page](https://github.com/colintrachte/lw.comm-server/releases).

---

## Contributing

PRs are welcome. Please use [conventional commit](https://www.conventionalcommits.org/) messages so the changelog and version bumps work correctly:

```
feat: add support for XYZ firmware
fix: correct baud rate detection on reconnect
docs: update installation instructions
```

---

## License

GPL-3.0 — see [LICENSE](LICENSE).

Original project by [Claudio Prezzi](https://github.com/cprezzi) and the LaserWeb contributors.
