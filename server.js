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
    const webcamUrl = new URLSearchParams(req.url.split('?').slice(1).join('?')).get('url');
    if (webcamUrl) {
        // proxy for remote webcams (axios replaces deprecated 'request')
        axios({
            method: 'get',
            url: webcamUrl,
            responseType: 'stream',
            timeout: 10000
        }).then(function (axiosRes) {
            if (axiosRes.headers['content-type']) {
                res.setHeader('Content-Type', axiosRes.headers['content-type']);
            }
            axiosRes.data.pipe(res);
            axiosRes.data.on('error', function (e) {
                webcamStreamErrorLog(chalk.red('ERROR: ') + chalk.yellow('Remote Webcam Proxy stream error "' + webcamUrl + '": ' + e.message), 1);
                if (!res.headersSent) res.end();
            });
        }).catch(function (e) {
            writeLog(chalk.red('ERROR: ') + chalk.yellow('Remote Webcam Proxy error "' + webcamUrl + '": ' + (e.message || 'bad upstream URL')), 1);
            if (!res.headersSent) res.writeHead(502);
            res.end('Webcam proxy error: ' + (e.message || 'bad upstream URL'));
        });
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


const macro = [];
const connection = createConnection({
    SerialPort, WebSocket, net, sockets: io.sockets, config, writeLog,
    onError(err) {
        portErrorLog(chalk.red('PORT ERROR: ') + chalk.blue(err.message), 1);
        io.sockets.emit('error', err.message);
    },
    onClose() {
        queue?.clear();
        mpg.reset?.();
        firmware = false;
        fVersion = fDate = undefined;
        feedOverride = spindleOverride = 100;
        laserTestOn = false;
    },
    onOpen(type, reset) {
        queue = createQueue({ config, sockets: io.sockets, send: machineSend, action: doJobAction, writeLog });
        const receive = createProtocol({
            config, type, sockets: io.sockets, connection, queue, writeLog, jsonParseErrorLog,
            mpg,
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
const mpg = require('./mpg')(config.mpgType, {
    io, writeLog, machineSend, mpgReadErrorLog, mpgWriteErrorLog, probe, jog,
    stopMachine, resetMachine, setZero, gotoZero, feedOv, spindleOv, runMacro,
    get paused() { return queue?.paused; },
    get feedOverride() { return feedOverride; },
    get spindleOverride() { return spindleOverride; },
});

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
        line = util.stripVTControlCharacters(String(line));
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
