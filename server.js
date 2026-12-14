"use strict";
/*

    AUTHOR:  Claudio Prezzi github.com/cprezzi

    THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES
    WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF
    MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR
    ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES
    WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN
    ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF
    OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.

    This program is free software: you can redistribute it and/or modify
    it under the terms of the GNU Affero General Public License as published by
    the Free Software Foundation, either version 3 of the License.

    This program is distributed in the hope that it will be useful,
    but WITHOUT ANY WARRANTY; without even the implied warranty of
    MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
    GNU Affero General Public License for more details.

    You should have received a copy of the GNU Affero General Public License
    along with this program.  If not, see <http://www.gnu.org/licenses/>.

*/

const createConnection = require('./connection');
const createProtocol = require('./protocol');
const createQueue = require('./queue');
const os = require('os');
const fs = require('fs');
const path = require('path');
const serveStatic = require('serve-static');
const finalhandler = require('finalhandler');
const url = require('url');
const util = require('util');
const chalk = require('chalk');
const axios = require('axios'); // proxy for remote webcams
const firmwareFeatures = require('./firmwareFeatures.js');
const settings = require('./settings');

exports.LWCommServer = function (config, {
    SerialPort = require('serialport').SerialPort,
    websockets = require('socket.io'),
    http = require('node:http'),
    WebSocket = require('ws'),
    net = require('node:net'),
    exec = require('node:child_process').exec, // Support for running OS commands before and after jobs
} = {}) {


//var EventEmitter = require('events').EventEmitter;
//var qs = require('querystring');

var logFile;
var connections = [];
var firmware = false, fVersion, fDate;
var feedOverride = 100;
var spindleOverride = 100;
var laserTestOn = false;
var supportedInterfaces = ['USB', 'ESP8266', 'Telnet'];

// Returns a wrapper around writeLog that suppresses repeated identical messages.
// After the first log, subsequent calls within cooldownMs are silently counted;
// the next call that falls outside the window prints one "was suppressed N times" notice.
function makeThrottledLog(cooldownMs) {
    var lastLog = 0;
    var suppressed = 0;
    return function throttled(line, verb) {
        var now = Date.now();
        if (now - lastLog >= cooldownMs) {
            if (suppressed > 0) {
                writeLog(chalk.yellow('[LOG SPAM GUARD: the previous message was suppressed ' + suppressed + ' additional time(s)]'), 1);
                suppressed = 0;
            }
            lastLog = now;
            writeLog(line, verb);
        } else {
            suppressed++;
        }
    };
}
function getLocalIP() {
    const ifaces = os.networkInterfaces();
    for (const name of Object.keys(ifaces)) {
        for (const iface of ifaces[name]) {
            if (iface.family === 'IPv4' && !iface.internal) return iface.address;
        }
    }
    return '127.0.0.1';
}
var add = getLocalIP();

writeLog(chalk.green(' '), 0);
writeLog(chalk.green('***************************************************************'), 0);
writeLog(chalk.white('        ---- LaserWeb Comm Server ' + config.serverVersion + ' ----        '), 0);
writeLog(chalk.green('***************************************************************'), 0);
writeLog(chalk.white('  Use ') + chalk.yellow(' http://' + add + ':' + config.webPort) + chalk.white(' to connect to this server.'), 0);
writeLog(chalk.green('***************************************************************'));
writeLog(chalk.green(' '), 0);
writeLog(chalk.red('* Updates: '), 0);
writeLog(chalk.green('  Remember to check the commit log on'), 0);
writeLog(chalk.yellow('  https://github.com/LaserWeb/lw.comm-server/commits/master'), 0);
writeLog(chalk.green('  regularly, to know about updates and fixes, and then when ready'), 0);
writeLog(chalk.green('  update accordingly by running ') + chalk.cyan('git pull'), 0);
writeLog(chalk.green(' '), 0);
writeLog(chalk.red('* Support: '), 0);
writeLog(chalk.green('  If you need help / support, come over to '), 0);
writeLog(chalk.green('  ') + chalk.yellow('https://forum.makerforums.info/c/laserweb-cncweb/78'), 0);
writeLog(chalk.green('***************************************************************'), 0);
writeLog(chalk.green(' '), 0);


// Throttled loggers — prevent specific high-frequency error paths from spamming the log.
// Each suppresses repeated messages and emits a single "was suppressed N times" notice.
var webcamStreamErrorLog = makeThrottledLog(5000);
var portErrorLog = makeThrottledLog(5000);
var mpgReadErrorLog = makeThrottledLog(5000);
var mpgWriteErrorLog = makeThrottledLog(5000);
var jsonParseErrorLog = makeThrottledLog(5000);

// Init webserver
var serveUI = serveStatic(config.uipath || path.join(__dirname, '/app'), { index: ['index.html'] });
var app = http.createServer(function (req, res) {
    var queryData = url.parse(req.url, true).query;
    if (queryData.url) {
        if (queryData.url !== '') {
            // proxy for remote webcams (axios replaces deprecated 'request')
            axios({
                method: 'get',
                url: queryData.url,
                responseType: 'stream',
                timeout: 10000
            }).then(function (axiosRes) {
                if (axiosRes.headers['content-type']) {
                    res.setHeader('Content-Type', axiosRes.headers['content-type']);
                }
                axiosRes.data.pipe(res);
                axiosRes.data.on('error', function (e) {
                    webcamStreamErrorLog(chalk.red('ERROR: ') + chalk.yellow('Remote Webcam Proxy stream error "' + queryData.url + '": ' + e.message), 1);
                    if (!res.headersSent) res.end();
                });
            }).catch(function (e) {
                writeLog(chalk.red('ERROR: ') + chalk.yellow('Remote Webcam Proxy error "' + queryData.url + '": ' + (e.message || 'bad upstream URL')), 1);
                if (!res.headersSent) res.writeHead(502);
                res.end('Webcam proxy error: ' + (e.message || 'bad upstream URL'));
            });
        }
    } else {
        serveUI(req, res, finalhandler(req, res, {
            onerror: function (err) {
                writeLog(chalk.red('ERROR: ') + chalk.yellow('webServer error ' + req.url + ': ' + err.message), 1);
            }
        }));
    }
});

if (config.IP == "0.0.0.0") {
    writeLog(chalk.yellow('Server binding to all local IP addresses on port: ' + config.webPort), 1);
} else {
    writeLog(chalk.yellow('Server binding to IP: ' + config.IP + ' on port: ' + config.webPort), 1);
}
app.listen(config.webPort, config.IP);
app.on('error', function (err) {
    writeLog(chalk.red('ERROR: ') + chalk.yellow('HTTP server failed to start: ' + err.message), 1);
    if (err.code === 'EADDRINUSE') {
        writeLog(chalk.red('ERROR: ') + chalk.yellow('Port ' + config.webPort + ' is already in use. Is another instance running?'), 1);
    }
});
var io = websockets(app, {
    maxHttpBufferSize: config.socketMaxDataSize,
    cors: {
        origin: config.socketCorsOrigin,
        methods: ["GET", "POST"]
    },
    pingTimeout:  config.socketPingTimeout,
    pingInterval: config.socketPingInterval
});


// MPG communication
const HID = require("node-hid");
var vendorId = 4302;    // for MPG: XHC HB04-L (0x10CE)
var productId = 60272;  // for MPG: XHC HB04-L (0xEB70)
var mpgType = config.mpgType;
var mpgRead, mpgWrite;
var macro = [];
if (mpgType != 0){
    switch(mpgType){
    case 'HB03':
    case 'HB04':
        var devices = HID.devices();
        devices.forEach(function(device) {
            if (device.vendorId == vendorId && device.productId == productId){
                if (!mpgRead) {
                    mpgRead = new HID.HID(device.path);
                    writeLog(chalk.cyan('MPG: HID read device opened: ' + device.path), 1);
                } else {
                    mpgWrite = new HID.HID(device.path);
                    writeLog(chalk.cyan('MPG: HID write device opened: ' + device.path), 1);
                    writeLog(chalk.cyan('MPG: feature report: ' + JSON.stringify(mpgWrite.getFeatureReport(6, 8))), 2);
                }
            }
        });
        if (!mpgRead) {
            writeLog(chalk.yellow('MPG WARN: mpgType is "' + mpgType + '" but no matching HID device found (vendorId=0x' + vendorId.toString(16) + ' productId=0x' + productId.toString(16) + '). MPG will be inactive.'), 1);
        }
        if (mpgRead) {
            mpgRead.on("data", function (data) {
                writeLog(chalk.yellow('MPG read data: ' + JSON.stringify(data)), 3);
                if (data) {
                    parseMPGPacket(data);
                }
            });
            mpgRead.on("error", function (data) {
                mpgReadErrorLog(chalk.red('MPG read error: ') + JSON.stringify(data), 1);
            });
        }
        if (mpgWrite) {
            mpgWrite.on("data", function (data) {
                writeLog(chalk.yellow('MPG write data: ' + JSON.stringify(data)), 3);
            });
            mpgWrite.on("error", function (data) {
                mpgWriteErrorLog(chalk.red('MPG write error: ') + JSON.stringify(data), 1);
            });
        }
        break;
    }
}


const connection = createConnection({
    SerialPort, WebSocket, net, sockets: io.sockets, config, writeLog,
    onError(err) {
        portErrorLog(chalk.red('PORT ERROR: ') + chalk.blue(err.message), 1);
        io.sockets.emit('error', err.message);
    },
    onClose() {
        queue?.clear();
        firmware = false;
        fVersion = fDate = undefined;
        feedOverride = spindleOverride = 100;
        laserTestOn = false;
    },
    onOpen(type, reset) {
        queue = createQueue({ config, sockets: io.sockets, send: machineSend, action: doJobAction, writeLog });
        const receive = createProtocol({
            config, type, sockets: io.sockets, connection, queue, writeLog, jsonParseErrorLog,
            mpg: { wPos: setMpgWPos, mPos: setMpgMPos, wOffset: setMpgWOffset },
            onFirmware(info) {
                firmware = info.firmware;
                fVersion = info.version;
                fDate = info.date;
                queue.configure(firmware, type);
            },
        });
        // Ctrl-X resets firmware. A newline asks Smoothie for its welcome string.
        machineSend(reset ? String.fromCharCode(0x18) : '\n');
        return receive;
    },
});
const machineSend = connection.send;
let queue;

function reportConnection(client) {
    connection.report(client, { firmware, version: fVersion, date: fDate });
}

// WebSocket connection from frontend
io.sockets.on('connection', function (appSocket) {

    // save new connection
    connections.push(appSocket);
    writeLog(chalk.yellow('App connected! (id=' + connections.indexOf(appSocket) + ', ip=' + appSocket.handshake.address + ')'), 1);

    // send supported interfaces
    writeLog(chalk.yellow('Connect (' + connections.indexOf(appSocket) + ') ') + chalk.blue('Sending Interfaces list: ' + supportedInterfaces), 1);
    appSocket.emit('interfaces', supportedInterfaces);

    connection.watch(appSocket);
    reportConnection(appSocket);
    queue?.report(appSocket);

    appSocket.on('firstLoad', function () {
        writeLog(chalk.yellow('INFO: ') + chalk.blue('FirstLoad called'), 1);
        appSocket.emit('serverConfig', config);
        appSocket.emit('interfaces', supportedInterfaces);
        connection.refresh(appSocket);
        reportConnection(appSocket);
        appSocket.emit('settingsData', settings.load());
    });
    // Send persisted UI settings to a newly connected client
    appSocket.on('getSettings', function () {
        writeLog(chalk.yellow('Connect (' + connections.indexOf(appSocket) + ') ') + chalk.blue('Sending settings'), 1);
        const data = settings.load();
        appSocket.emit('settingsData', data);
    });

    // Save UI settings sent from a client, then broadcast to all
    // connected clients so every open tab/browser stays in sync
    appSocket.on('saveSettings', function (data) {
        writeLog(chalk.yellow('Connect (' + connections.indexOf(appSocket) + ') ') + chalk.blue('Saving settings'), 1);
        if (typeof data !== 'object' || data === null) {
            appSocket.emit('error', 'saveSettings: invalid data');
            return;
        }
        const ok = settings.save(data);
        if (ok) {
            // Broadcast to all clients so they stay in sync
            io.sockets.emit('settingsData', data);
        } else {
            appSocket.emit('error', 'saveSettings: failed to write to disk');
        }
    });
    appSocket.on('getServerConfig', function () { // Deliver config of server (incl. versions)
        writeLog(chalk.yellow('INFO: ') + chalk.blue('Requesting Server Config '), 1);
        appSocket.emit('serverConfig', config);
    });

    appSocket.on('getInterfaces', function () { // Deliver supported Interfaces
        writeLog(chalk.yellow('INFO: ') + chalk.blue('Requesting Interfaces '), 1);
        appSocket.emit('interfaces', supportedInterfaces);
    });

    appSocket.on('getPorts', function () { // Refresh serial port list
        writeLog(chalk.yellow('INFO: ') + chalk.blue('Requesting Ports list '), 1);
        connection.refresh(appSocket);
    });

    appSocket.on('getConnectStatus', function () { // Report active serial port to web-client
        writeLog(chalk.yellow('INFO: ') + chalk.blue('getConnectStatus'), 1);
        reportConnection(appSocket);
    });

    appSocket.on('getFirmware', function (data) { // Deliver Firmware to Web-Client
        appSocket.emit('firmware', {firmware: firmware, version: fVersion, date: fDate});
    });

    appSocket.on('getFeatureList', function (data) { // Deliver supported Firmware Features to Web-Client
        appSocket.emit('featureList', firmwareFeatures.get(firmware, fVersion));
    });

    appSocket.on('getRunningJob', function (data) { // Deliver running Job to Web-Client
        appSocket.emit('runningJob', queue?.runningJob ?? null);
    });

    // If a user picks a port, open a serial, Telnet or ESP8266 connection.
    appSocket.on('connectTo', connection.connect);

    function enqueue(data, job = false) {
        if (connection.connected) queue.enqueue(data, job, appSocket.handshake.address);
        else disconnected();
    }
    appSocket.on('runJob', data => enqueue(data, true));
    appSocket.on('runMacro', runMacro);
    appSocket.on('runCommand', data => enqueue(data));

    appSocket.on('jog', function (data) {
        data = data.split(',');
        var dir = data[0];
        var dist = parseFloat(data[1]);
        var feed = '';
        if (data.length > 2) {
            feed = parseInt(data[2]);
        }
        jog({dir: dir, dist: dist, feed: feed});
    });

    appSocket.on('jogTo', function (data) {
        jogTo(data);
    });

    appSocket.on('jogCancel', function () {
        writeLog(chalk.red('Jog Cancel'), 1);
        if (connection.connected) {
            writeLog('Jog canceled and queue cleared', 1);
            switch (firmware) {
                case 'grbl':
                case 'grblHAL':
                    // 0x85 is grbl's real-time jog cancel byte — bypasses the queue
                    machineSend(String.fromCharCode(0x85));
                    writeLog('Sent: Jog Cancel (0x85)', 2);
                    break;
                case 'smoothie':
                    // Smoothie doesn't have a dedicated jog cancel; send halt then resume
                    machineSend('M112\n');
                    writeLog('Sent: M112 (Smoothie halt)', 2);
                    break;
                case 'tinyg':
                case 'g2core':
                    // 0x04 (^D) is TinyG's feed hold, followed by queue flush
                    machineSend(String.fromCharCode(0x04));
                    machineSend('%\n');
                    writeLog('Sent: Feed Hold + Queue Flush (TinyG)', 2);
                    break;
                case 'marlin':
                case 'marlinkimbra':
                case 'reprapfirmware':
                    // Marlin/RepRap have no true jog cancel; stop the queue on our side
                    queue.clear();
                    writeLog('Jog queue cleared (no real-time cancel on this firmware)', 2);
                    break;
                default:
                    writeLog(chalk.red('ERROR: ') + chalk.blue('jogCancel: Unknown firmware: ' + firmware), 1);
                    break;
            }
        } else {
            disconnected();
        }
    });
    appSocket.on('setZero', function (data) {
        setZero(data);
    });

    appSocket.on('gotoZero', function (data) {
        gotoZero(data);
    });

    appSocket.on('setPosition', function (data) {
        setPosition(data);
    });

    appSocket.on('home', function (data) {
        var err = home(data);
        if (err) {
            appSocket.emit('error', err);
        }
    });

    appSocket.on('probe', function (data) {
        var err = probe(data);
        if (err) {
            appSocket.emit('error', err);
        }
    });

    appSocket.on('feedOverride', function (data) {
        var err = feedOv(data);
        if (err) {
            appSocket.emit('error', err);
        }
    });

    appSocket.on('spindleOverride', function (data) {
        var err = spindleOv(data);
        if (err) {
            appSocket.emit('error', err);
        }
    });

    appSocket.on('laserTest', function (data) { // Laser Test Fire
        laserTest(data);
    });

    appSocket.on('pause', function () {
        pauseMachine();
    });

    appSocket.on('resume', function () {
        resumeMachine();
    });

    appSocket.on('stop', function () {
        stopMachine();
    });

    appSocket.on('clearAlarm', function (data) { // Clear Alarm
        clearAlarm(data);
    });

    appSocket.on('resetMachine', function () {
        resetMachine();
    });

    appSocket.on('closePort', function () { // Close machine port and dump queue
        connection.close();
    });

    appSocket.on('disconnect', function (data) { // App disconnected
        data = data.replace('namespace ','')  // make disconnect reasons easier to comprehend
        data = data.replace('transport','connection')
        let id = connections.indexOf(appSocket);
        writeLog(chalk.yellow('App disconnected! (id=' + id + ', reason: ' + data + ')'), 1);
        if (id >= 0) connections.splice(id, 1);
        if (!connections.length) connection.unwatch();
    });

    appSocket.on('sd.list', function () {  // List SD content
        if (connection.connected) {
            writeLog(chalk.red('sd.list'), 1);
            switch (firmware) {
            case 'smoothie':
                queue.request('ls\n');
                writeLog('Sent: ls', 2);
                break;
            case 'repetier':
                break;
            case 'marlin':
            case 'marlinkimbra':
                queue.request('M20\n');
                writeLog('Sent: M20', 2);
                break;
            case 'reprapfirmware':
                queue.request('M20 S2\n');
                writeLog('Sent: M20 S2', 2);
                break;
            }
        }
    });

    appSocket.on('sd.cd', function (data) {  // Change directory
        if (connection.connected) {
            writeLog(chalk.red('sd.cd'), 1);
            switch (firmware) {
            case 'smoothie':
                queue.request('cd ' + data + '\n');
                writeLog('Sent: cd', 2);
                break;
            case 'repetier':
                break;
            case 'marlin':
            case 'marlinkimbra':
            case 'reprapfirmware':
                // Changing the SD folder is not finished for these firmwares.
                break;
            }
        }
    });

    appSocket.on('sd.rm', function (data) {  // Delete file
        if (connection.connected) {
            writeLog(chalk.red('sd.rm'), 1);
            switch (firmware) {
            case 'smoothie':
                queue.request('rm ' + data + '\n');
                writeLog('Sent: rm', 2);
                break;
            case 'repetier':
                break;
            case 'marlin':
            case 'marlinkimbra':
            case 'reprapfirmware':
                queue.request('M30 ' + data + '\n');
                writeLog('Sent: rm', 2);
                break;
            }
        }
    });

    appSocket.on('sd.mv', function (data) {  // Rename/move file
        if (connection.connected) {
            writeLog(chalk.red('sd.mv'), 1);
            switch (firmware) {
            case 'smoothie':
                queue.request('mv ' + data.file + ' ' + data.newfile + '\n');
                writeLog('Sent: mv', 2);
                break;
            case 'repetier':
                break;
            case 'marlin':
            case 'marlinkimbra':
            case 'reprapfirmware':
                break;
            }
        }
    });

    appSocket.on('sd.play', function (data) {  // Play file
        if (connection.connected) {
            writeLog(chalk.red('sd.play'), 1);
            switch (firmware) {
            case 'smoothie':
                queue.request('play ' + data + '\n');
                writeLog('Sent: play', 2);
                break;
            case 'repetier':
                break;
            case 'marlin':
            case 'marlinkimbra':
            case 'reprapfirmware':
                queue.request('M23 ' + data + '\n');
                writeLog('Sent: M23', 2);
                queue.request('M24\n');
                writeLog('Sent: M24', 2);
                break;
            }
        }
    });

    appSocket.on('sd.pause', function () {  // Abort SD print
        if (connection.connected) {
            writeLog(chalk.red('sd.abort'), 1);
            switch (firmware) {
            case 'smoothie':
                queue.request('suspend\n');
                writeLog('Sent: suspend', 2);
                break;
            case 'repetier':
                break;
            case 'marlin':
            case 'marlinkimbra':
            case 'reprapfirmware':
                queue.request('M25\n');
                writeLog('Sent: M25', 2);
                break;
            }
        }
    });

    appSocket.on('sd.resume', function () {  // Resume SD print
        if (connection.connected) {
            writeLog(chalk.red('sd.resume'), 1);
            switch (firmware) {
            case 'smoothie':
                queue.request('resume\n');
                writeLog('Sent: resume', 2);
                break;
            case 'repetier':
                break;
            case 'marlin':
            case 'marlinkimbra':
            case 'reprapfirmware':
                queue.request('M24\n');
                writeLog('Sent: M24', 2);
                break;
            }
        }
    });

    appSocket.on('sd.abort', function () {  // Abort SD print
        if (connection.connected) {
            writeLog(chalk.red('sd.abort'), 1);
            switch (firmware) {
            case 'smoothie':
                queue.request('abort\n');
                writeLog('Sent: abort', 2);
                break;
            case 'marlin':
            case 'marlinkimbra':
            case 'reprapfirmware':
                queue.request('M112\n');
                writeLog('Sent: M112', 2);
                break;
            case 'repetier':
                break;
            }
        }
    });

    appSocket.on('sd.upload', function (data) {  // Upload file to SD
        if (connection.connected) {
            writeLog(chalk.red('sd.upload'), 1);
            switch (firmware) {
            case 'smoothie':
                queue.request('upload ' + data.filename + '' + data.gcode + '\n');
                writeLog('Sent: upload', 2);
                break;
            case 'marlin':
            case 'marlinkimbra':
            case 'reprapfirmware':
                queue.request('M28 ' + data.filename + '\n');
                writeLog('Sent: M28 ' + data.filename, 2);
                queue.request(data.gcode + '\n');
                queue.request('M29 ' + data.filename + '\n');
                writeLog('Sent: M29 ' + data.filename, 2);
                break;
            case 'repetier':
                break;
            }
        }
    });

    appSocket.on('sd.progress', function (data) {  // Get SD print progress
        if (connection.connected) {
            writeLog(chalk.red('sd.progress'), 1);
            switch (firmware) {
            case 'smoothie':
                queue.request('progress\n');
                writeLog('Sent: progress', 2);
                break;
            case 'marlin':
            case 'marlinkimbra':
            case 'reprapfirmware':
                queue.request('M27\n');
                writeLog('Sent: M27', 2);
                break;
            case 'repetier':
                break;
            }
        }
    });

});

// End appSocket


function disconnected() {
    io.sockets.emit('connectStatus', 'closed');
    io.sockets.emit('connectStatus', 'Connect');
    writeLog(chalk.red('ERROR: ') + chalk.blue('Machine connection not open!'), 1);
}

function runMacro(key) {
    if (!connection.connected) return disconnected();
    queue.enqueue(macro[key]);
}

function jog(data) {
    // data: direction, distance, feed
    var dir = data.dir;
    var dist = data.dist;
    var feed = '';
    if (data.feed){
        feed = parseInt(data.feed);
        if (feed) {
            feed = 'F' + feed;
        }
    }
    writeLog(chalk.red('Jog ' + data), 1);
    if (connection.connected) {
        if (dir && dist && feed) {
            writeLog('Adding jog commands to queue. blocked=' + queue.blocked + ', paused=' + queue.paused + ', Q=' + queue.length, 1);
            switch (firmware) {
            case 'grbl':
                queue.add('$J=G91' + dir + dist + feed);
                queue.pump();
                break;
            case 'smoothie':
                queue.add('G91');
                queue.add('G0' + feed + dir + dist);
                queue.add('G90');
                queue.pump();
                break;
            case 'tinyg':
                queue.add('G91');
                queue.add('G0' + feed + dir + dist);
                queue.add('G90');
                queue.pump();
                break;
            case 'repetier':
            case 'marlinkimbra':
                queue.add('G91');
                queue.add('G0 ' + feed + dir + dist);
                queue.add('G90');
                queue.pump();
                break;
            case 'marlin':
                queue.add('G91');
                queue.add('G0 ' + feed +" "+ dir +" "+ dist);
                queue.add('G90');
                queue.pump();
                break;
            case 'reprapfirmware':
                queue.add('M120');
                queue.add('G91');
                queue.add('G1 ' + dir + dist +" "+ feed);
                queue.add('M121');
                queue.pump();
                break;
            default:
                writeLog(chalk.red('ERROR: ') + chalk.blue('Unknown firmware!'), 1);
                break;
            }
        } else {
            writeLog(chalk.red('ERROR: ') + chalk.blue('Invalid params!'), 1);
        }
    } else {
        disconnected();
    }
}

function jogTo(data) {     // data = {x:xVal, y:yVal, z:zVal, mode:0(absolute)|1(relative), feed:fVal}
    writeLog(chalk.red('JogTo ' + JSON.stringify(data)), 1);
    if (connection.connected) {
        if (data.x !== undefined || data.y !== undefined || data.z !== undefined) {
            var xVal = (data.x !== undefined ? 'X' + parseFloat(data.x) : '');
            var yVal = (data.y !== undefined ? 'Y' + parseFloat(data.y) : '');
            var zVal = (data.z !== undefined ? 'Z' + parseFloat(data.z) : '');
            var mode = ((data.mode == 0) ? 0 : 1);
            var feed = (data.feed !== undefined ? 'F' + parseInt(data.feed) : '');
            writeLog('Adding jog commands to queue. blocked=' + queue.blocked + ', paused=' + queue.paused + ', Q=' + queue.length);
            switch (firmware) {
            case 'grbl':
                queue.add('$J=G9' + mode + xVal + yVal + zVal + feed);
                queue.pump();
                break;
            case 'smoothie':
                queue.add('G9' + mode);
                queue.add('G0' + feed + xVal + yVal + zVal);
                queue.add('G90');
                queue.pump();
                break;
            case 'tinyg':
                queue.add('G9' + mode);
                queue.add('G0' + feed + xVal + yVal + zVal);
                queue.add('G90');
                queue.pump();
                break;
            case 'repetier':
            case 'marlinkimbra':
                queue.add('G9' + mode);
                queue.add('G0' + feed + xVal + yVal + zVal);
                queue.add('G90');
                queue.pump();
                break;
            case 'marlin':
                queue.add('G9' + mode);
                queue.add('G0 ' + feed +" "+ xVal +" "+ yVal +" "+ zVal);
                queue.add('G90');
                queue.pump();
                break;
            case 'reprapfirmware':
                queue.add('M120');
                queue.add('G9' + mode);
                queue.add('G1 ' + feed +" "+ xVal +" "+ yVal +" "+ zVal);
                queue.add('G90');
                queue.add('M121');
                queue.pump();
                break;
            default:
                writeLog(chalk.red('ERROR: ') + chalk.blue('Unknown firmware!'), 1);
                break;
            }
        } else {
            writeLog(chalk.red('error') + chalk.blue('Invalid params!'), 1);
            io.sockets.emit('data', 'Invalid jogTo() params!');
        }
    } else {
        disconnected();
    }
}

function setZero(data) {
    writeLog(chalk.red('setZero(' + data + ')'), 1);
    if (connection.connected) {
        switch (data) {
        case 'x':
            if (firmware == "marlin" || firmware == "reprapfirmware")
                queue.add('G92 X0');
            else
                queue.add('G10 L20 P0 X0');
            break;
        case 'y':
            if (firmware == "marlin" || firmware == "reprapfirmware")
                queue.add('G92 Y0');
            else
                queue.add('G10 L20 P0 Y0');
            break;
        case 'z':
            if (firmware == "marlin" || firmware == "reprapfirmware")
                queue.add('G92 Z0');
            else
                queue.add('G10 L20 P0 Z0');
            break;
        case 'a':
            if (firmware == "marlin" || firmware == "reprapfirmware")
                queue.add('G92 E0');
            else
                queue.add('G10 L20 P0 A0');
            break;
        case 'all':
            switch (firmware) {
            case 'repetier':
                queue.add('G92');
                break;
            case 'marlinkimbra':
            case 'marlin':
            case 'reprapfirmware':
                queue.add('G92 X0 Y0 Z0');
                break;
            default:
                queue.add('G10 L20 P0 X0 Y0 Z0');
                break;
            }
            break;
        case 'xyza':
            if (firmware == "marlin" || firmware == "reprapfirmware")
                queue.add('G92 X0 Y0 Z0 E0');
            else
                queue.add('G10 L20 P0 X0 Y0 Z0 A0');
            break;
        }
        queue.pump();
    } else {
        disconnected();
    }
}

function gotoZero(data) {
    writeLog(chalk.red('gotoZero(' + data + ')'), 1);
    if (connection.connected) {
        switch (data) {
        case 'x':
            queue.add('G0 X0');
            break;
        case 'y':
            queue.add('G0 Y0');
            break;
        case 'z':
            queue.add('G0 Z0');
            break;
        case 'a':
            queue.add('G0 A0');
            break;
        case 'all':
            queue.add('G0 X0 Y0 Z0');
            break;
        case 'xyza':
            queue.add('G0 X0 Y0 Z0 A0');
            break;
        }
        queue.pump();
    } else {
        disconnected();
    }
}

function setPosition(data) {
    writeLog(chalk.red('setPosition(' + JSON.stringify(data) + ')'), 1);
    if (connection.connected) {
        if (data.x !== undefined || data.y !== undefined || data.z !== undefined || data.a !== undefined) {
            var xVal = (data.x !== undefined ? 'X' + parseFloat(data.x) + ' ' : '');
            var yVal = (data.y !== undefined ? 'Y' + parseFloat(data.y) + ' ' : '');
            var zVal = (data.z !== undefined ? 'Z' + parseFloat(data.z) + ' ' : '');
            var aVal = (data.a !== undefined ? 'A' + parseFloat(data.a) + ' ' : '');
            queue.add('G10 L20 P0 ' + xVal + yVal + zVal + aVal);
            queue.pump();
        } else {
            writeLog(chalk.yellow('WARN: ') + chalk.blue('setPosition() called with no valid axis values — ignoring'), 1);
        }
    } else {
        disconnected();
    }
}

function home(data) {
    writeLog(chalk.red('home(' + data + ')'), 1);
    if (connection.connected) {
        switch (data) {
        case 'x':
            switch (firmware) {
            case 'smoothie':
            case 'repetier':
            case 'marlinkimbra':
                queue.add('G28.2 X');
                break;
            case 'tinyg':
                queue.add('G28.2 X0');
                break;
            case 'marlin':
            case 'reprapfirmware':
                queue.add('G28 X');
                break;
            default:
                //not supported
                return 'Command not supported by firmware!';
            }
            break;
        case 'y':
            switch (firmware) {
            case 'smoothie':
            case 'repetier':
            case 'marlinkimbra':
                queue.add('G28.2 Y');
                break;
            case 'marlin':
            case 'reprapfirmware':
                queue.add('G28 Y');
                break;
            case 'tinyg':
                queue.add('G28.2 Y0');
                break;
            default:
                //not supported
                return 'Command not supported by firmware!';
            }
            break;
        case 'z':
            switch (firmware) {
            case 'smoothie':
            case 'repetier':
            case 'marlinkimbra':
                queue.add('G28.2 Z');
                break;
            case 'marlin':
            case 'reprapfirmware':
                queue.add('G28 Z');
                break;
            case 'tinyg':
                queue.add('G28.2 Z0');
                break;
            default:
                //not supported
                return 'Command not supported by firmware!';
            }
            break;
        case 'a':
            switch (firmware) {
            case 'smoothie':
            case 'repetier':
            case 'marlinkimbra':
                queue.add('G28.2 E1');
                break;
            case 'marlin':
                queue.add('G28 E1'); // ????
                break;
            case 'tinyg':
                queue.add('G28.2 A0');
                break;
            default:
                //not supported
                return 'Command not supported by firmware!';
            }
            break;
        case 'all': // XYZ only!!
            switch (firmware) {
            case 'grbl':
                queue.add('$H');
                break;
            case 'smoothie':
            case 'repetier':
            case 'marlinkimbra':
                queue.add('G28.2 X Y Z');
                break;
            case 'marlin':
            case 'reprapfirmware':
                queue.add('G28 X Y Z');
                break;
            case 'tinyg':
                queue.add('G28.2 X0 Y0 Z0');
                break;
            default:
                //not supported
                return 'Command not supported by firmware!';
            }
            break;
        case 'xyza':
            switch (firmware) {
            case 'grbl':
                queue.add('$H');
                break;
            case 'smoothie':
            case 'repetier':
            case 'marlinkimbra':
                queue.add('G28.2 X Y Z E');
                break;
            case 'marlin':
            case 'reprapfirmware':
                queue.add('G28 X Y Z E');
                break;
            case 'tinyg':
                queue.add('G28.2 X0 Y0 Z0 A0');
                break;
            default:
                //not supported
                return 'Command not supported by firmware!';
            }
            break;
        }
        queue.pump();
    } else {
        disconnected();
    }
}

function probe(data) {
    writeLog(chalk.red('probe(' + JSON.stringify(data) + ')'), 1);
    if (connection.connected) {
        switch (firmware) {
        case 'smoothie':
            switch (data.direction) {
            case 'z':
                queue.add('G30 Z' + data.probeOffset);
                break;
            default:
                queue.add('G38.2 ' + data.direction);
                break;
            }
            break;
        case 'grbl':
            queue.add('G38.2 ' + data.direction + '-5 F1');
            queue.add('G92 ' + data.direction + ' ' + data.probeOffset);
            break;
        case 'repetier':
        case 'marlinkimbra':
            queue.add('G38.2 ' + data.direction + '-5 F1');
            break;
        case 'reprapfirmware':
            switch (data.direction) {
            case 'z':
                queue.add('G30');
                break;
            }
            break;
        default:
            //not supported
            return 'Command not supported by firmware!';
        }
        queue.pump();
    } else {
        disconnected();
    }
}

function feedOv(data) {
    if (connection.connected) {
        switch (firmware) {
        case 'grbl':
            var code;
            switch (data) {
            case 0:
                code = 144; // set to 100%
                data = '100';
                feedOverride = data;
                break;
            case 10:
                code = 145; // +10%
                data = '+' + data;
                feedOverride += 10;
                break;
            case -10:
                code = 146; // -10%
                feedOverride -= 10;
                break;
            case 1:
                code = 147; // +1%
                data = '+' + data;
                feedOverride += 1;
                break;
            case -1:
                code = 148; // -1%
                feedOverride -= 1;
                break;
            }
            if (code) {
                //jumpQ(String.fromCharCode(parseInt(code)));
                machineSend(String.fromCharCode(parseInt(code)));
                writeLog('Sent: Code(' + code + ')', 2);
                writeLog(chalk.red('Feed Override ' + data + '% (=' + feedOverride + ')'), 1);
            }
            break;
        case 'smoothie':
            if (data === 0) {
                feedOverride = 100;
            } else {
                if ((feedOverride + data <= 200) && (feedOverride + data >= 10)) {
                    // valid range is 10..200, else ignore!
                    feedOverride += data;
                }
            }
            //jumpQ('M220S' + feedOverride);
            queue.request('M220S' + feedOverride + '\n');
            writeLog('Sent: M220S' + feedOverride, 2);
            io.sockets.emit('feedOverride', feedOverride);
            writeLog(chalk.red('Feed Override ' + feedOverride.toString() + '% (=' + feedOverride + ')'), 1);
            //queue.pump();
            break;
        case 'tinyg':
            break;
        case 'repetier':
        case 'marlinkimbra':
        case 'reprapfirmware':
            if (data === 0) {
                feedOverride = 100;
            } else {
                if ((feedOverride + data <= 200) && (feedOverride + data >= 10)) {
                    // valid range is 10..200, else ignore!
                    feedOverride += data;
                }
            }
            queue.request('M220 S' + feedOverride + '\n');
            writeLog('Sent: M220 S' + feedOverride, 2);
            io.sockets.emit('feedOverride', feedOverride);
            writeLog(chalk.red('Feed Override ' + feedOverride.toString() + '%'), 1);
            break;
        }
    } else {
        disconnected();
    }
}

function spindleOv(data) {
    if (connection.connected) {
        switch (firmware) {
        case 'grbl':
            var code;
            switch (data) {
            case 0:
                code = 153; // set to 100%
                data = '100';
                break;
            case 10:
                code = 154; // +10%
                data = '+' + data;
                spindleOverride += 10;
                break;
            case -10:
                code = 155; // -10%
                spindleOverride -= 10;
                break;
            case 1:
                code = 156; // +1%
                data = '+' + data;
                spindleOverride += 1;
                break;
            case -1:
                code = 157; // -1%
                spindleOverride -= 1;
                break;
            }
            if (code) {
                //jumpQ(String.fromCharCode(parseInt(code)));
                machineSend(String.fromCharCode(parseInt(code)));
                writeLog('Sent: Code(' + code + ')', 2);
                writeLog(chalk.red('Spindle (Laser) Override ' + data + '% (=' + spindleOverride + ')'), 1);
            }
            break;
        case 'smoothie':
            if (data === 0) {
                spindleOverride = 100;
            } else {
                if ((spindleOverride + data <= 200) && (spindleOverride + data >= 0)) {
                    // valid range is 0..200, else ignore!
                    spindleOverride += data;
                }
            }
            //jumpQ('M221S' + spindleOverride);
            queue.request('M221S' + spindleOverride + '\n');
            writeLog('Sent: M221S' + spindleOverride, 2);
            io.sockets.emit('spindleOverride', spindleOverride);
            writeLog(chalk.red('Spindle (Laser) Override ' + spindleOverride.toString() + '%'), 1);
            //queue.pump();
            break;
        case 'tinyg':
            break;
        case 'repetier':
        case 'marlinkimbra':
        case 'reprapfirmware':
            if (data === 0) {
                spindleOverride = 100;
            } else {
                if ((spindleOverride + data <= 200) && (spindleOverride + data >= 0)) {
                    // valid range is 0..200, else ignore!
                    spindleOverride += data;
                }
            }
            queue.request('M221 S' + spindleOverride + '\n');
            writeLog('Sent: M221 S' + spindleOverride, 2);
            io.sockets.emit('spindleOverride', spindleOverride);
            writeLog(chalk.red('Spindle (Laser) Override ' + spindleOverride.toString() + '%'), 1);
            break;
        }
    } else {
        disconnected();
    }
}

function laserTest(data) { // Laser Test Fire
    if (connection.connected) {
        data = data.split(',');
        var power = parseFloat(data[0]);
        var duration = parseInt(data[1]);
        var maxS = parseFloat(data[2]);
        if (power > 0) {
            if (!laserTestOn) {
                // laserTest is off
                writeLog('laserTest: ' + 'Power ' + power + ', Duration ' + duration + ', maxS ' + maxS, 1);
                if (duration >= 0) {
                    switch (firmware) {
                    case 'grbl':
                        queue.add('G1F1');
                        queue.add('M3S' + parseInt(power * maxS / 100));
                        laserTestOn = true;
                        io.sockets.emit('laserTest', power);
                        if (duration > 0) {
                            queue.add('G4 P' + duration / 1000);
                            queue.add('M5S0');
                            laserTestOn = false;
                            //io.sockets.emit('laserTest', 0); //-> Grbl get the real state with status report
                        }
                        queue.pump();
                        break;
                    case 'smoothie':
                        queue.add('M3\n');
                        queue.add('fire ' + power + '\n');
                        laserTestOn = true;
                        io.sockets.emit('laserTest', power);
                        if (duration > 0) {
                            var divider = 1;
                            if (fDate >= new Date('2017-01-02')) {
                                divider = 1000;
                            }
                            queue.add('G4P' + duration / divider + '\n');
                            queue.add('fire off\n');
                            queue.add('M5');
                            connection.later(function () {
                                laserTestOn = false;
                                io.sockets.emit('laserTest', 0);
                            }, duration );
                        }
                        queue.pump();
                        break;
                    case 'tinyg':
                        queue.add('G1F1');
                        queue.add('M3S' + parseInt(power * maxS / 100));
                        laserTestOn = true;
                        io.sockets.emit('laserTest', power);
                        if (duration > 0) {
                            queue.add('G4 P' + duration / 1000);
                            queue.add('M5S0');
                            laserTestOn = false;
                            connection.later(function () {
                                laserTestOn = false;
                                io.sockets.emit('laserTest', 0);
                            }, duration );
                        }
                        queue.pump();
                        break;
                    case 'repetier':
                    case 'marlinkimbra':
                        queue.add('G1F1');
                        queue.add('M3 S' + parseInt(power * maxS / 100));
                        queue.add('M4');
                        laserTestOn = true;
                        io.sockets.emit('laserTest', power);
                        if (duration > 0) {
                            queue.add('G4 P' + duration);
                            queue.add('M5');
                            laserTestOn = false;
                            connection.later(function () {
                                laserTestOn = false;
                                io.sockets.emit('laserTest', 0);
                            }, duration );
                        }
                        queue.pump();
                        break;
                    case 'marlin':
                        queue.add('G1 F1');
                        queue.add('M106 S' + parseInt(power * maxS / 100));
                        laserTestOn = true;
                        io.sockets.emit('laserTest', power);
                        if (duration > 0) {
                            queue.add('G4 P' + duration);
                            queue.add('M107');
                            laserTestOn = false;
                            connection.later(function () {
                                laserTestOn = false;
                                io.sockets.emit('laserTest', 0);
                            }, duration);
                        }
                        queue.pump();
                        break;
                    case 'reprapfirmware':
                        queue.add('G1 F1');
                        queue.add('M106 S' + parseInt(power * maxS / 100));
                        laserTestOn = true;
                        io.sockets.emit('laserTest', power);
                        if (duration > 0) {
                            queue.add('G4 P' + duration);
                            queue.add('M106 S0');
                            laserTestOn = false;
                            connection.later(function () {
                                laserTestOn = false;
                                io.sockets.emit('laserTest', 0);
                            }, duration);
                        }
                        queue.pump();
                        break;
                    }
                }
            } else {
                writeLog('laserTest: ' + 'Power off', 1);
                switch (firmware) {
                case 'grbl':
                    queue.add('M5S0');
                    queue.pump();
                    break;
                case 'smoothie':
                    queue.add('fire off\n');
                    queue.add('M5\n');
                    queue.pump();
                    break;
                case 'tinyg':
                    queue.add('M5S0');
                    queue.pump();
                    break;
                case 'repetier':
                case 'marlinkimbra':
                    queue.add('M5');
                    queue.pump();
                    break;
                case 'marlin':
                    queue.add('M107');
                    queue.pump();
                    break;
                case 'reprapfirmware':
                    queue.add('M106 S0');
                    queue.pump();
                    break;
                }
                laserTestOn = false;
                io.sockets.emit('laserTest', 0);
            }
        }
    } else {
        disconnected();
    }
}

function pauseMachine() {
    if (connection.connected) {
        queue.paused = true;
        writeLog(chalk.red('PAUSE'), 1);
        switch (firmware) {
        case 'grbl':
            machineSend('!'); // Send hold command
            writeLog('Sent: !', 2);
            if (fVersion === '1.1d') {
                machineSend(String.fromCharCode(0x9E)); // Stop Spindle/Laser
                writeLog('Sent: Code(0x9E)', 2);
            }
            break;
        case 'smoothie':
            machineSend('!'); // Laser will be turned off by smoothie (in default config!)
            //machineSend('M600\n'); // Laser will be turned off by smoothie (in default config!)
            writeLog('Sent: !', 2);
            break;
        case 'tinyg':
            machineSend('!'); // Send hold command
            writeLog('Sent: !', 2);
            break;
        case 'repetier':
        case 'marlinkimbra':
        case 'marlin':
            // just stop sending gcodes
            break;
        case 'reprapfirmware':
            // pause SD print and stop sending gcodes
            machineSend('M25'); // Send hold command
            writeLog('Sent: M25', 2);
            break;
        }
        io.sockets.emit('runStatus', 'paused');
    } else {
        disconnected();
    }
}

function resumeMachine() {
    if (connection.connected) {
        writeLog(chalk.red('UNPAUSE'), 1);
        //io.sockets.emit('connectStatus', 'unpaused:' + port.path);
        switch (firmware) {
        case 'grbl':
            machineSend('~'); // Send resume command
            writeLog('Sent: ~', 2);
            break;
        case 'smoothie':
            machineSend('~'); // Send resume command
            //machineSend('M601\n');
            writeLog('Sent: ~', 2);
            break;
        case 'tinyg':
            machineSend('~'); // Send resume command
            writeLog('Sent: ~', 2);
            break;
        case 'repetier':
        case 'marlinkimbra':
        case 'marlin':
            break;
        case 'reprapfirmware':
            // resume SD print (if used)
            machineSend('M24'); // Send resume command
            writeLog('Sent: M24', 2);
            break;
        }
        queue.paused = false;
        queue.pump(); // restart queue
        io.sockets.emit('runStatus', 'resumed');
    } else {
        disconnected();
    }
}

function stopMachine() {
    if (connection.connected) {
        queue.paused = true;
        writeLog(chalk.red('STOP'), 1);
        switch (firmware) {
        case 'grbl':
            machineSend('!'); // hold
            writeLog('Sent: !', 2);
            if (fVersion === '1.1d') {
                machineSend(String.fromCharCode(0x9E)); // Stop Spindle/Laser
                writeLog('Sent: Code(0x9E)', 2);
            }
            writeLog('Cleaning Queue', 1);
            machineSend(String.fromCharCode(0x18)); // ctrl-x
            writeLog('Sent: Code(0x18)', 2);
            queue.paused = false;
            break;
        case 'smoothie':
            queue.paused = true;
            machineSend(String.fromCharCode(0x18)); // ctrl-x
            writeLog('Sent: Code(0x18)', 2);
            break;
        case 'tinyg':
            queue.paused = true;
            machineSend('!'); // hold
            writeLog('Sent: !', 2);
            machineSend('%'); // dump TinyG queue
            writeLog('Sent: %', 2);
            break;
        case 'repetier':
        case 'marlinkimbra':
        case 'marlin':
        case 'reprapfirmware':
            queue.paused = true;
            machineSend('M112\n'); // abort
            writeLog('Sent: M112', 2);
            break;
        }
        queue.clear();
        io.sockets.emit('qCount', 0);
        laserTestOn = false;
        io.sockets.emit('runStatus', 'stopped');

        //NAB - Added to support action to run after job aborts
        doJobAction(config.jobOnAbort);

    } else {
        disconnected();
    }
}

function clearAlarm(data) { // Clear Alarm
    if (connection.connected) {
        data = parseInt(data);
        writeLog('Clearing Queue: Method ' + data, 1);
        switch (data) {
        case 1:
            writeLog('Clearing Lockout');
            switch (firmware) {
            case 'grbl':
                machineSend('$X\n');
                writeLog('Sent: $X', 2);
                break;
            case 'smoothie':
                machineSend('$X\n');
                writeLog('Sent: $X', 2);
                machineSend('~\n');
                writeLog('Sent: ~', 2);
                break;
            case 'tinyg':
                machineSend('$X\n');
                writeLog('Sent: $X', 2);
                break;
            case 'repetier':
            case 'marlinkimbra':
            case 'marlin':
            case 'reprapfirmware':
                machineSend('M112\n');
                writeLog('Sent: M112', 2);
                break;
            }
            writeLog('Resuming Queue Lockout', 1);
            break;
        case 2:
            writeLog('Emptying Queue', 1);
            queue.clear();
            writeLog('Clearing Lockout', 1);
            switch (firmware) {
            case 'grbl':
                machineSend('$X\n');
                writeLog('Sent: $X', 2);
                queue.paused = false;
                break;
            case 'smoothie':
                machineSend('$X\n'); //M999
                writeLog('Sent: $X', 2);
                machineSend('~\n');
                writeLog('Sent: ~', 2);
                queue.paused = false;
                break;
            case 'tinyg':
                machineSend('%'); // flush tinyg queue
                writeLog('Sent: %', 2);
                //machineSend('~'); // resume
                //writeLog('Sent: ~', 2);
                queue.paused = false;
                break;
            case 'repetier':
            case 'marlinkimbra':
            case 'marlin':
            case 'reprapfirmware':
                machineSend('M112\n');
                writeLog('Sent: M112', 2);
                queue.paused = false;
                break;
            }
            break;
        }
        io.sockets.emit('runStatus', 'stopped');
    } else {
        disconnected();
    }
}

function resetMachine() {
    if (connection.connected) {
        writeLog(chalk.red('Reset Machine'), 1);
        queue.clear();
        switch (firmware) {
        case 'grbl':
            machineSend(String.fromCharCode(0x18)); // ctrl-x
            writeLog('Sent: Code(0x18)', 2);
            break;
        case 'smoothie':
            machineSend(String.fromCharCode(0x18)); // ctrl-x
            writeLog('Sent: Code(0x18)', 2);
            break;
        case 'tinyg':
            machineSend(String.fromCharCode(0x18)); // ctrl-x
            writeLog('Sent: Code(0x18)', 2);
            break;
        case 'repetier':
        case 'marlinkimbra':
        case 'marlin':
        case 'reprapfirmware':
            machineSend('M112\n');
            writeLog('Sent: M112', 2);
            break;
        }
    } else {
        disconnected();
    }
}

//==========================
// MPG implementation start
//==========================

// MPG CMD Byte Packet Names
const MPG_CMD_START_BYTE = 0;
const MPG_CMD_BYTE1 = 1;
const MPG_CMD_PADDING = 2;
const MPG_CMD_DIAL_BYTE = 3;
const MPG_CMD_VELOCITY = 4;
const MPG_CMD_BYTE2 = 5;

// MPG DIAL Modes (CMD[3])
const MPG_DIAL_OFF = 0x00;
const MPG_DIAL_X_AXIS = 0x11;
const MPG_DIAL_Y_AXIS = 0x12;
const MPG_DIAL_Z_AXIS = 0x13;
const MPG_DIAL_A_AXIS = 0x18;
const MPG_DIAL_SPINDLE = 0x14;
const MPG_DIAL_FEED = 0x15;

var CMDS = [
    {name: "sleep", value: [0x00, 0x00], gcode: "None"},
    {name: "keyup", value: [0x00, 0x11], gcode: "\n"},
    {name: "arrow1", value: [0x01, 0x10], gcode: "g28.3x0y0z0a0\n"}, //Set Zero
    {name: "start_pause", value: [0x02, 0x13], gcode: "~ || !"},
    {name: "rewind", value: [0x03, 0x12], gcode: "None"},
    {name: "probez", value: [0x04, 0x15], gcode: "g28.3z0"},
    {name: "macro3", value: [0x05, 0x14]},
    {name: "half", value: [0x06, 0x17], gcode: "None"},
    {name: "zero", value: [0x07, 0x16], gcode: "g28.3"},
    {name: "safez", value: [0x08, 0x19], gcode: "g92"},
    {name: "arrow2", value: [0x09, 0x18], gcode: "g0x0y0z0a0\n"}, //Go to zero
    {name: "macro1", value: [0x0a, 0x1b]},
    {name: "macro2", value: [0x0b, 0x1a]},
    {name: "spindle", value: [0x0c, 0x1d], gcode: "None"},
    {name: "step++", value: [0x0d, 0x1c], gcode: "\n"},
    {name: "model", value: [0x0e, 0x1f]},
    {name: "macro6", value: [0x0f, 0x1e]},
    {name: "macro7", value: [0x10, 0x01]},
    {name: "stop", value: [0x16, 0x07], gcode: "!\n%\n"},
    {name: "reset", value: [0x17, 0x06], gcode: "None"},
];

var count = 15;
var isJogging = false;
var jogMode = "incremental"; //vs "continuous"
var units = "mm";
var stepDistance = 1;
var jogVelocityMultiplier = 1;
var velocityMin = 40; //mm/min
var calculatedVelocity = velocityMin;
var distanceTable = [10, 1, 0.1, 0.01];
var stepMulTable = [0x0A, 0x08, 0x03, 0x01]

function getDialSetting(dialByte) {
    switch (dialByte) {
        case(MPG_DIAL_OFF):
            return ("DIAL_OFF");
        case(MPG_DIAL_X_AXIS):
            return ("X");
        case(MPG_DIAL_Y_AXIS):
            return ("Y");
        case(MPG_DIAL_Z_AXIS):
            return ("Z");
        case(MPG_DIAL_A_AXIS):
            return ("A");
        case(MPG_DIAL_SPINDLE):
            return ("SPINDLE");
        case(MPG_DIAL_FEED):
            return ("FEED");
    }
}

function getStepDistance(){
    return distanceTable[stepDistance];
}

function setStepDistance() {
    stepDistance = stepDistance + 1;
    if (stepDistance == 4) {
        stepDistance = 0;
    }
}

//Continuous is the machine will continue to jog as long as there are event dial events coming in.
function doJogContinuous(dialSetting, cmd) {
    //build our jog command
    var velocity = cmd.value[1];
    //We need to figure out if this is a negative move or a positive move
    if (velocity > 0xaa) {
        sign = "-";
        velocity = 255 - velocity; // When rotating counter clockwise the velocity
        //Comes in as 0xfe for 1 which we will subtract from 0xff to get a sane number
    } else {
        sign = ""
    }
    tmpCalc = (velocity * 10) * velocityMin;
    if(tmpCalc > calculatedVelocity){
        calculatedVelocity = tmpCalc; //If we are moving faster than previously we will increase our speed.
    }
    writeLog(chalk.cyan('MPG: sane velocity=' + velocity + ' calculatedVelocity=' + calculatedVelocity), 3);
    cmd.gcode = "G91\nG1F" + calculatedVelocity + dialSetting + sign + count + "\n";
    return (cmd);
}

//Incremental Will only single step then stop and wait for another click of the jog dial.
function doJogIncremental(dialSetting, cmd) {
    var sign = 1;
    //build our jog command
    //We need to figure out if this is a negative move or a positive move
    if (cmd.value[1] > 0xaa) {
        sign = -1;
    }
    var feed = 3000;
    jog({dir: dialSetting, dist: sign * getStepDistance(), feed: feed});
}

function parseCommand(data) {
    switch (mpgType) {
        case 'HB03':
        case 'HB04':
            for (var i = 0; i < CMDS.length; i++) {
                if (data[MPG_CMD_BYTE1] == CMDS[i].value[0]) { //&& data[MPG_CMD_BYTE2] == CMDS[i].value[1]) {

                    if (data[MPG_CMD_VELOCITY] != 0x00) {
                        //We got a velocity, Now this is a JOG command vs a Keyup command.
                        var dist = 1;
                        if (data[MPG_CMD_VELOCITY] > 0xaa) {
                            dist = -1;
                        }
                        var dialSetting = getDialSetting(data[MPG_CMD_DIAL_BYTE]);
                        switch(dialSetting) {
                            case "DIAL_OFF":
                                break;
                            case "SPINDLE":
                                return ({name: "spindleOverride", value: dist});
                            case "FEED":
                                return ({name: "feedOverride", value: dist});
                            default:
                                return ({name: "jog", value: [0x00, data[MPG_CMD_VELOCITY], 0x9a], gcode: "G1F100"})
                        }
                    }
                    return (CMDS[i]);
                }
            }
            break;
    }
    return null;
}

function parseMPGPacket(data) {
    switch (mpgType) {
    case 'HB03':
    case 'HB04':
        if (data[MPG_CMD_START_BYTE] == 0x04) { //0x04 is a constant for this device as the first byte
            var dialSetting = getDialSetting(data[MPG_CMD_DIAL_BYTE]);
            var tmpCmd = parseCommand(data);
            //writeLog(tmpCmd, 3);

            if (tmpCmd) {
                writeLog(chalk.cyan('MPG: dial=' + dialSetting + ' cmd=' + tmpCmd.name + ' gcode=' + tmpCmd.gcode), 3);

                switch (tmpCmd.name) {
                    case("rewind"):
                        io.sockets.emit('mpg', {key: 'rewind'});
                        break;

                    case("probez"):
                        io.sockets.emit('mpg', {key: 'probez'});
                        probe({direction: 'z', probeOffset: 0});
                        break;

                    case("spindle"):
                        io.sockets.emit('mpg', {key: 'spindle'});
                        laserTest({power: 1, duration: 0});
                        break;

                    case("safez"):
                        io.sockets.emit('mpg', {key: 'safez'});
                        writeLog(chalk.cyan('MPG: safez'), 1);
                        break;

                    case("stop"):
                        io.sockets.emit('mpg', {key: 'stop'});
                        stopMachine();
                        break;

                    case("keyup"):
                        //If we were jogging we are in incremental mode
                        //We need to exit this mode now that we are done jogging.
                        if (isJogging) {
                            isJogging = false;

                            //What this does is if you are in continuous mode you will move until
                            //you stop twisting the dial.  This will then issue a feedhold flush command.
                            if (jogMode == "continuous") {
                                sendStopFlush();
                                calculatedVelocity = velocityMin;
                            }

                            machineSend("G90\n");
                            writeLog(chalk.cyan('MPG: exiting jog mode'), 2);
                        }
                        break;

                    case("jog"):
                        writeLog(chalk.cyan('MPG: entering jog mode'), 2);
                        isJogging = true;
                        if (jogMode == "incremental") {
                            doJogIncremental(dialSetting, tmpCmd);
                        } else {
                            tmpCmd = doJogContinuous(dialSetting, tmpCmd);
                        }
                        break;

                    case("feedOverride"):
                        feedOv(tmpCmd.value);
                        break;

                    case("spindleOverride"):
                        spindleOv(tmpCmd.value);
                        break;

                    case("start_pause"):
                        io.sockets.emit('mpg', {key: 'start_pause'});
                        if (queue?.paused) {
                            writeLog(chalk.cyan('MPG: sending resume (~)'), 1);
                            machineSend('~');
                        } else {
                            machineSend('!');
                            writeLog(chalk.cyan('MPG: sending feedhold/pause (!)'), 1);
                        }
                        break;

                    case("half"):
                        io.sockets.emit('mpg', {key: 'half'});
                        writeLog(chalk.cyan('MPG: half'), 2);
                        break;

                    case("zero"):
                        switch(dialSetting) {
                            case "DIAL_OFF":
                                break;
                            case "SPINDLE":
                                spindleOv(0);
                                break;
                            case "FEED":
                                feedOv(0);
                                break;
                            default:
                                setZero(dialSetting.toLowerCase());
                                break;
                        }
                        break;

                    case("arrow1"):
                        io.sockets.emit('mpg', {key: 'arrow1'});
                        setZero('all');
                        break;

                    case("arrow2"): //Arrow2 is, at least for now go to zero on all axis
                        io.sockets.emit('mpg', {key: 'arrow2'});
                        gotoZero('all');
                        break;

                    case("step++"):
                        io.sockets.emit('mpg', {key: 'stepsize'});
                        setStepDistance();
                        var stepSize = getStepDistance();
                        writeLog(chalk.cyan('MPG: step rate changed to ' + stepSize), 2);
                        break;

                    case("model"):
                        if (jogMode == "incremental") {
                            jogMode = "continuous";
                        } else {
                            jogMode = "incremental";
                        }
                        writeLog(chalk.cyan('MPG: jog mode changed to ' + jogMode), 2);
                        break;

                    case("sleep"):
                        writeLog(chalk.cyan('MPG: sleep'), 3);
                        break;

                    case('reset'):
                        io.sockets.emit('mpg', {key: 'reset'});
                        resetMachine();
                        break;

                    case("macro1"):
                        io.sockets.emit('mpg', {key: 'macro1'});
                        writeLog(chalk.cyan('MPG: macro1'), 1);
                        runMacro(1);
                        break;

                    case("macro2"):
                        io.sockets.emit('mpg', {key: 'macro2'});
                        writeLog(chalk.cyan('MPG: macro2'), 1);
                        runMacro(2);
                        break;

                    case("macro3"):
                        io.sockets.emit('mpg', {key: 'macro3'});
                        writeLog(chalk.cyan('MPG: macro3'), 1);
                        runMacro(3);
                        break;

                    case("macro6"):
                        io.sockets.emit('mpg', {key: 'macro6'});
                        writeLog(chalk.cyan('MPG: macro6'), 1);
                        runMacro(6);
                        break;

                    case("macro7"):
                        io.sockets.emit('mpg', {key: 'macro7'});
                        writeLog(chalk.cyan('MPG: macro7'), 1);
                        runMacro(7);
                        break;

                    default:
                        writeLog(chalk.yellow('MPG WARN: uncaught command: ' + tmpCmd.name + ' value=' + JSON.stringify(tmpCmd.value)), 1);
                        break;
                }

            } else {
                writeLog(chalk.yellow('MPG WARN: dial=' + dialSetting + ' unknown command code: ' + JSON.stringify(Array.from(data))), 2);
            }
        }
        break;
    }
}

var hb04_write_data = {
    /* header of our packet */
    magic1 : 0xFE,      // 8 bit
    magic2 : 0xFD,      // 8 bit
    day : 0x0C,         // 8 bit
    /* work pos */
    x_wc_int : 0,       // 16 bit
    x_wc_frac : 0,      // 16 bit
    y_wc_int : 0,       // 16 bit
    y_wc_frac : 0,      // 16 bit
    z_wc_int : 0,       // 16 bit
    z_wc_frac : 0,      // 16 bit
    a_wc_int : 0,       // 16 bit
    a_wc_frac : 0,      // 16 bit
    /* machine pos */
    x_mc_int : 0,       // 16 bit
    x_mc_frac : 0,      // 16 bit
    y_mc_int : 0,       // 16 bit
    y_mc_frac : 0,      // 16 bit
    z_mc_int : 0,       // 16 bit
    z_mc_frac : 0,      // 16 bit
    a_mc_int : 0,       // 16 bit
    a_mc_frac : 0,      // 16 bit
    /* speed */
    feedrate_ovr : 100, // 16 bit
    sspeed_ovr : 100,   // 16 bit
    feedrate : 100,     // 16 bit
    sspeed : 100,       // 16 bit
    step_mul : 0x01,    // 8 bit
    state : 0x01        // 8 bit
};

function setMpgWPos(pos) {
    switch (mpgType) {
        case 'HB03':
        case 'HB04':
            hb04_write_data.step_mul = stepMulTable[stepDistance];

            hb04_write_data.x_wc_int = parseInt(Math.abs(pos.x));
            var x_wc_frac = parseInt((Math.abs(pos.x) - hb04_write_data.x_wc_int) * 10000);
            if (pos.x < 0) x_wc_frac = x_wc_frac | 0x8000;
            hb04_write_data.x_wc_frac = x_wc_frac;

            hb04_write_data.y_wc_int = parseInt(Math.abs(pos.y));
            var y_wc_frac = parseInt((Math.abs(pos.y) - hb04_write_data.y_wc_int) * 10000);
            if (pos.y < 0) y_wc_frac = y_wc_frac | 0x8000;
            hb04_write_data.y_wc_frac = y_wc_frac;

            hb04_write_data.z_wc_int = parseInt(Math.abs(pos.z));
            var z_wc_frac = parseInt((Math.abs(pos.z) - hb04_write_data.z_wc_int) * 10000);
            if (pos.z < 0) z_wc_frac = z_wc_frac | 0x8000;
            hb04_write_data.z_wc_frac = z_wc_frac;

            hb04_write_data.feedrate_int = parseInt(Math.abs(feedOverride));
            var feedrate = parseInt((Math.abs(feedOverride) - hb04_write_data.feedrate_int) * 10000);
            if (feedOverride < 0) feedrate = feedrate | 0x8000;
            hb04_write_data.feedrate_ovr = feedrate;

            hb04_write_data.spindle_int = parseInt(Math.abs(spindleOverride));
            var spindle = parseInt((Math.abs(spindleOverride) - hb04_write_data.spindle_int) * 10000);
            if (spindleOverride < 0) spindle = spindle | 0x8000;
            hb04_write_data.sspeed_ovr = spindle;

            writeMPG(hb04_write_data);
            break;
    }
}

function setMpgMPos(pos) {
    switch (mpgType) {
        case 'HB03':
        case 'HB04':
            hb04_write_data.step_mul = stepMulTable[stepDistance];

            hb04_write_data.x_mc_int = parseInt(Math.abs(pos.x));
            var x_mc_frac = parseInt((Math.abs(pos.x) - hb04_write_data.x_mc_int) * 10000);
            if (pos.x < 0) x_mc_frac = x_mc_frac | 0x8000;
            hb04_write_data.x_mc_frac = x_mc_frac;

            hb04_write_data.y_mc_int = parseInt(Math.abs(pos.y));
            var y_mc_frac = parseInt((Math.abs(pos.y) - hb04_write_data.y_mc_int) * 10000);
            if (pos.y < 0) y_mc_frac = y_mc_frac | 0x8000;
            hb04_write_data.y_mc_frac = y_mc_frac;

            hb04_write_data.z_mc_int = parseInt(Math.abs(pos.z));
            var z_mc_frac = parseInt((Math.abs(pos.z) - hb04_write_data.z_mc_int) * 10000);
            if (pos.z < 0) z_mc_frac = z_mc_frac | 0x8000;
            hb04_write_data.z_mc_frac = z_mc_frac;

            writeMPG(hb04_write_data);
            break;
    }
}

function setMpgWOffset(pos) {
    switch (mpgType) {
        case 'HB03':
        case 'HB04':
            break;
    }
}

function writeMPG(data) {
    writeLog('WX:' + data.x_wc_int + '.' + data.x_wc_frac + ', WY:' + data.y_wc_int + '.' + data.y_wc_frac + ', WZ:' + data.z_wc_int + '.' + data.z_wc_frac, 3);
    //console.log(JSON.stringify(data));
    var part1 = [6, data.magic1, data.magic2, data.day, data.x_wc_int & 0xFF, data.x_wc_int >> 8, data.x_wc_frac & 0xFF, data.x_wc_frac >> 8];
    writeLog(JSON.stringify(part1), 3);
    var part2 = [6, data.y_wc_int & 0xFF, data.y_wc_int >> 8, data.y_wc_frac & 0xFF, data.y_wc_frac >> 8, data.z_wc_int & 0xFF, data.z_wc_int >> 8, data.z_wc_frac & 0xFF];
    writeLog(JSON.stringify(part2), 3);
    var part3 = [6, data.z_wc_frac >> 8, data.x_mc_int & 0xFF, data.x_mc_int >> 8, data.x_mc_frac & 0xFF, data.x_mc_frac >> 8, data.y_mc_int & 0xFF, data.y_mc_int >> 8];
    writeLog(JSON.stringify(part3), 3);
    var part4 = [6, data.y_mc_frac & 0xFF, data.y_mc_frac >> 8, data.z_mc_int & 0xFF, data.z_mc_int >> 8, data.z_mc_frac & 0xFF, data.z_mc_frac >> 8, data.feedrate_ovr & 0xFF];
    writeLog(JSON.stringify(part4), 3);
    var part5 = [6, data.feedrate_ovr >> 8, data.sspeed_ovr & 0xFF, data.sspeed_ovr >> 8, data.feedrate & 0xFF, data.feedrate >> 8, data.sspeed & 0xFF, data.sspeed >> 8];
    writeLog(JSON.stringify(part5), 3);
    var part6 = [6, data.step_mul, 0, 0, 0, 0, 0, 0]; //data.state
    writeLog(JSON.stringify(part6), 3);

    if (mpgWrite) {
        mpgWrite.sendFeatureReport(part1);
        mpgWrite.sendFeatureReport(part2);
        mpgWrite.sendFeatureReport(part3);
        mpgWrite.sendFeatureReport(part4);
        mpgWrite.sendFeatureReport(part5);
        mpgWrite.sendFeatureReport(part6);
    }
}
//========================
// MPG implementation end
//========================


function isElectron() {
    if (typeof window !== 'undefined' && window.process && window.process.type === 'renderer') {
        return true;
    }
    if (typeof process !== 'undefined' && process.versions && !!process.versions.electron) {
        return true;
    }
    return false;
}

function writeLog(line, verb) {
    if (verb<=config.verboseLevel) {
        console.log(line);
    }
    if (config.logLevel>0 && verb<=config.logLevel) {
        if (!logFile) {
            if (isElectron() && os.platform == 'darwin') {
                //io.sockets.emit('data', 'Running on Darwin (macOS)');
                logFile = fs.createWriteStream(path.join(electronApp.getPath('userData'),'logfile.txt'));
            } else {
                logFile = fs.createWriteStream('./logfile.txt');
            }
            logFile.on('error', function(e) { console.error(e); });
        }
        var time = new Date().toISOString().replace(/T/, ' ').replace(/\..+/, '');
        line = line.split(String.fromCharCode(0x1B) + '[31m').join('');
        line = line.split(String.fromCharCode(0x1B) + '[32m').join('');
        line = line.split(String.fromCharCode(0x1B) + '[33m').join('');
        line = line.split(String.fromCharCode(0x1B) + '[34m').join('');
        line = line.split(String.fromCharCode(0x1B) + '[35m').join('');
        line = line.split(String.fromCharCode(0x1B) + '[36m').join('');
        line = line.split(String.fromCharCode(0x1B) + '[37m').join('');
        line = line.split(String.fromCharCode(0x1B) + '[38m').join('');
        line = line.split(String.fromCharCode(0x1B) + '[39m').join('');
        line = line.split(String.fromCharCode(0x1B) + '[94m').join('');
        logFile.write(time + ' ' + line + '\r\n');
    }
}

//Handles performing any pre/post/abort actions
//Action = command line specific for OS
function doJobAction(action) {
    if (typeof action === 'string' && action.length > 0) {
        writeLog(chalk.yellow('INFO: ') + chalk.blue('Running job action: ' + action), 1);
        exec(action, function (err, stdout, stderr) {
            if (stdout) writeLog(chalk.blue('Job action stdout: ') + stdout.trim(), 2);
            if (stderr) writeLog(chalk.yellow('Job action stderr: ') + stderr.trim(), 2);
            if (err) writeLog(chalk.red('ERROR: ') + chalk.blue('Job action failed (exit ' + err.code + '): ' + action), 1);
        });
    }
}

}

if (require.main === module) {
    exports.LWCommServer(require('./config'));
}
