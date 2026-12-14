'use strict';

const { ReadlineParser } = require('serialport');
const { isDeepStrictEqual } = require('node:util');

// The server owns one controller connection shared by every browser tab.
// Only the session that installed a callback may process its events.
module.exports = function createConnection({
  SerialPort, WebSocket, net, sockets, config, writeLog, onOpen, onClose, onError,
}) {
  let current;
  let scan, ports, discovery;

  function refresh(client) {
    if (!scan) {
      scan = SerialPort.list().then(next => {
        const changed = ports && !isDeepStrictEqual(ports, next);
        ports = next;
        if (changed) {
          writeLog('Ports changed: ' + next.map(port => port.path), 1);
          sockets.emit('ports', next);
        }
        return !changed;
      }).catch(err => {
        writeLog('Failed to list serial ports: ' + err.message, 1);
      }).finally(() => { scan = undefined; });
    }
    if (client) scan.then(reply => {
      if (reply && client.connected !== false) client.emit('ports', ports);
    });
  }

  function watch(client) {
    refresh(client);
    discovery ??= setInterval(refresh, 2000);
  }

  function unwatch() {
    clearInterval(discovery);
    discovery = undefined;
  }

  function report(client, firmware) {
    if (!current?.open) {
      client.emit('connectStatus', 'Connect');
      return;
    }
    const { type, address, device } = current;
    client.emit('activeInterface', type);
    if (type === 'usb') {
      client.emit('activePort', address);
      client.emit('activeBaudRate', device.baudRate);
    } else {
      client.emit('activeIP', address);
    }
    client.emit('firmware', firmware);
    client.emit('connectStatus', 'opened:' + address);
  }

  function close(session = current, dropped = false) {
    if (!session || session !== current) return;
    current = undefined;
    session.open = false;
    clearInterval(session.poll);
    for (const timer of session.timers) clearTimeout(timer);
    session.parser.destroy();
    onClose();
    if (!dropped) {
      sockets.emit('connectStatus', 'closing:' + session.address);
      try {
        if (session.type === 'telnet') session.device.destroy();
        else if (session.type !== 'usb' || session.device.isOpen !== false) session.device.close();
      } catch (err) {
        onError(err);
      }
    }
    sockets.emit('connectStatus', 'closed:');
    sockets.emit('connectStatus', 'Connect');
    writeLog('Closed ' + session.type + ' connection to ' + session.address, 1);
  }

  function send(data) {
    if (!current?.open) return false;
    const { device, type } = current;
    writeLog('machineSend [' + type + ']: ' + data.replace(/\n/g, '\\n'), 3);
    try {
      if (type === 'esp8266') device.send(data, { binary: false });
      else device.write(data);
      return true;
    } catch (err) {
      onError(err);
      close();
      return false;
    }
  }

  function connect(request) {
    if (current) {
      sockets.emit('connectStatus', (current.open ? 'opened:' : 'opening:') + current.address);
      return;
    }
    const [iface, address, baud, flag] = String(request).split(',');
    const type = iface.toLowerCase();
    // If the client supplies true/false, use that instead of RESET_ON_CONNECT.
    const reset = flag === 'true' || (flag !== 'false' && Number(config.resetOnConnect) === 1);
    let device;
    try {
      if (!address) throw new Error('Missing controller address');
      switch (type) {
        case 'usb':
          device = new SerialPort({ path: address, baudRate: parseInt(baud?.replace('baud', ''), 10) });
          break;
        case 'telnet':
          device = net.connect(23, address);
          break;
        case 'esp8266':
          device = new WebSocket('ws://' + address + '/', { protocolVersion: 13 });
          break;
        default:
          throw new Error('Unknown interface: ' + iface);
      }
    } catch (err) {
      onError(err);
      sockets.emit('connectStatus', 'Connect');
      return;
    }

    const parser = new ReadlineParser({ delimiter: '\n' });
    const session = { type, address, device, parser, timers: new Set(), open: false };
    current = session;
    sockets.emit('connectStatus', 'opening:' + address);
    function fail(err) {
      if (current !== session) return;
      onError(err);
      close(session);
    }
    device.on('error', fail);
    parser.on('error', fail);
    device.once('close', () => close(session, true));
    device.on('timeout', () => close(session));
    device.once(type === 'telnet' ? 'connect' : 'open', () => {
      if (current !== session) {
        // A serial open can finish after the user cancelled the pending open.
        if (type === 'usb' && device.isOpen) device.close();
        return;
      }
      session.open = true;
      if (type === 'usb') sockets.emit('activePort', { port: address, baudrate: device.baudRate });
      else sockets.emit('activeIP', address);
      sockets.emit('connectStatus', 'opened:' + address);
      const receive = onOpen(type, reset);
      // parser.on('data', console.log)  // uncomment to dump raw data from the connected port
      parser.on('data', line => {
        if (session.open) receive(line.replace(/\r$/, ''));
      });
    });
    device.on(type === 'esp8266' ? 'message' : 'data', chunk => {
      if (session.open) parser.write(chunk);
    });
  }

  function later(callback, ms) {
    const session = current;
    if (!session?.open) return;
    const timer = setTimeout(() => {
      session.timers.delete(timer);
      if (session.open) callback();
    }, ms);
    session.timers.add(timer);
  }

  function poll(callback) {
    const session = current;
    if (!session?.open) return;
    clearInterval(session.poll);
    if (callback) session.poll = setInterval(() => {
      if (session.open) callback();
    }, 250);
  }

  return {
    watch, unwatch, refresh, report, connect, close: () => close(), send, later, poll,
    get connected() { return !!current?.open; },
    get address() { return current?.address; },
  };
};
