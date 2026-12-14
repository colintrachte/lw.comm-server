'use strict';

const { EventEmitter } = require('node:events');
const { LWCommServer } = require('../server');

// Exercise the real socket handlers and line parser without opening a listener,
// scanning for devices, executing a command, or waiting for wall-clock timers.
module.exports = function fixture(t, overrides = {}) {
  const timers = new Set();
  for (const kind of ['Interval', 'Timeout']) {
    t.mock.method(global, 'set' + kind, (callback, ms) => {
      const timer = { callback, ms, kind };
      timers.add(timer);
      return timer;
    });
    t.mock.method(global, 'clear' + kind, timer => timers.delete(timer));
  }

  const events = [];
  const actions = [];
  const devices = [];
  const sockets = new EventEmitter();
  const ui = new EventEmitter();
  ui.handshake = { address: 'fake-client' };
  for (const target of [ui, sockets]) {
    target.on('error', () => {});
    const emit = target.emit.bind(target);
    target.emit = (name, value) => {
      events.push([name, value]);
      return emit(name, value);
    };
  }
  class Device extends EventEmitter {
    static list = t.mock.fn(async () => []);
    writes = [];
    constructor(options) {
      super();
      this.path = options?.path;
      this.baudRate = options?.baudRate;
      devices.push(this);
    }
    pipe(parser) {
      this.on('data', chunk => parser.write(chunk));
      return parser;
    }
    write(line) { this.writes.push(line); }
    send(line) { this.write(line); }
    close() { this.emit('close'); }
    destroy() { this.close(); }
    receive(data) { this.emit(this.input, Buffer.from(data)); }
  }
  LWCommServer({
    mpgType: 0, verboseLevel: -1, logLevel: 0, firmwareWaitTime: 10,
    grblWaitTime: 1, smoothieWaitTime: 1, tinygWaitTime: 1,
    grblBufferSize: 128, smoothieBufferSize: 64, tinygBufferSize: 24,
    reprapBufferSize: 2, posDecimals: 2, jobOnFinish: 'fake-finish',
    ...overrides,
  }, {
    SerialPort: Device, WebSocket: Device, net: { connect: () => new Device() },
    http: { createServer: () => Object.assign(new EventEmitter(), { listen() {} }) },
    websockets: () => ({ sockets }), exec: action => actions.push(action),
  });
  sockets.emit('connection', ui);
  return {
    ui, devices, actions, events, list: Device.list,
    values: name => events.filter(([key]) => key === name).map(([, value]) => value),
    timers: ms => [...timers].filter(timer => ms === undefined || ms === timer.ms),
    open(type = 'usb', address = type + '-test') {
      ui.emit('connectTo', [type, address, 115200, false].join(','));
      const device = devices.at(-1);
      device.input = type === 'esp8266' ? 'message' : 'data';
      device.emit(type === 'telnet' ? 'connect' : 'open');
      device.writes.length = events.length = 0;
      return device;
    },
  };
};
