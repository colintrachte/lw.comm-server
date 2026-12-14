'use strict';

const path = require('node:path');
const { version } = require('./package.json');
require('dotenv').config({ path: path.join(__dirname, '.env'), quiet: true });

function number(name, fallback, min = 0, max = Number.MAX_SAFE_INTEGER, integer = true) {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (value >= min && value <= max && (!integer || Number.isInteger(value))) return value;
  console.warn('Invalid ' + name + ', using ' + fallback);
  return fallback;
}

function waitTime(name, fallback) {
  return number(name, fallback, 0, 2147483, false);
}

// Keep the legacy three-digit patch field on the wire. The API version is
// independent of the installed package and the generated release archives.
const [major, minor, patch] = version.split('.');
module.exports = {
  webPort: number('WEB_PORT', 8000, 0, 65535),
  IP: process.env.IP || '0.0.0.0',
  serverVersion: [major, minor, patch.padStart(3, '0')].join('.'),
  apiVersion: '4.0.8',
  verboseLevel: number('VERBOSE_LEVEL', 1, -1),
  logLevel: number('LOG_LEVEL', 0),
  resetOnConnect: number('RESET_ON_CONNECT', 1, 0, 1),
  mpgType: process.env.MPG_TYPE || 0,
  socketMaxDataSize: number('SOCKET_MAX_DATA_SIZE', 100000000, 1),
  socketCorsOrigin: process.env.SOCKET_CORS_ORIGIN || '*',
  socketPingTimeout: number('SOCKET_PING_TIMEOUT', 20000, 1),
  socketPingInterval: number('SOCKET_PING_INTERVAL', 25000, 1),
  posDecimals: number('DRO_DECIMALS', 2, 0, 100),
  firmwareWaitTime: waitTime('FIRMWARE_WAIT_TIME', 10),
  grblWaitTime: waitTime('GRBL_WAIT_TIME', 1),
  smoothieWaitTime: waitTime('SMOOTHIE_WAIT_TIME', 1),
  tinygWaitTime: waitTime('TINYG_WAIT_TIME', 1),
  grblBufferSize: number('GRBL_BUFFER_SIZE', 128, 1),
  smoothieBufferSize: number('SMOOTHIE_BUFFER_SIZE', 64, 1),
  tinygBufferSize: number('TINYG_BUFFER_SIZE', 24, 1),
  reprapBufferSize: number('REPRAP_BUFFER_SIZE', 2, 1),
  jobOnStart: '',
  jobOnFinish: '',
  jobOnAbort: '',
  // In your .env file, set the path like so: UI_PATH=../LaserWeb4/dist
  uipath: path.resolve(__dirname, process.env.UI_PATH || 'app'),
  dataDir: path.resolve(__dirname, process.env.DATA_DIR || '.'),
};
