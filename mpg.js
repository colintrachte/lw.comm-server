'use strict';

const chalk = require('chalk');

module.exports = function createMpg(mpgType, machine) {
  const {
    io, writeLog, machineSend, mpgReadErrorLog, mpgWriteErrorLog, probe, jog,
    stopMachine, resetMachine, setZero, gotoZero, feedOv, spindleOv, runMacro,
  } = machine;
  if (!['HB03', 'HB04'].includes(mpgType)) return {};

  // MPG communication
  const HID = machine.HID ?? require('node-hid');
  var vendorId = 4302;    // for MPG: XHC HB04-L (0x10CE)
  var productId = 60272;  // for MPG: XHC HB04-L (0xEB70)
  var mpgRead, mpgWrite;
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
  var stepDistance = 1;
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
      if (stepDistance === distanceTable.length) {
          stepDistance = 0;
      }
  }

  //Continuous is the machine will continue to jog as long as there are event dial events coming in.
  function doJogContinuous(dialSetting, cmd) {
      //build our jog command
      let sign;
      var velocity = cmd.value[1];
      //We need to figure out if this is a negative move or a positive move
      if (velocity > 0xaa) {
          sign = "-";
          velocity = 255 - velocity; // When rotating counter clockwise the velocity
          //Comes in as 0xfe for 1 which we will subtract from 0xff to get a sane number
      } else {
          sign = ""
      }
      const tmpCalc = (velocity * 10) * velocityMin;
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
                          // This legacy packet only supplies power and duration, without maxS.
                          // Keep the UI event above. An incomplete test request cannot be sent.
                          writeLog('MPG: incomplete laser test request', 1);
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
                                  // Continuous mode never implemented sendStopFlush.
                                  // Do not invent a device command for this unfinished path.
                                  calculatedVelocity = velocityMin;
                                  writeLog('MPG: continuous jog flush is unavailable', 1);
                                  return;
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
                          if (machine.paused) {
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

                      case "macro1":
                      case "macro2":
                      case "macro3":
                      case "macro6":
                      case "macro7":
                          io.sockets.emit('mpg', {key: tmpCmd.name});
                          writeLog(chalk.cyan('MPG: ' + tmpCmd.name), 1);
                          runMacro(Number(tmpCmd.name.slice(5)));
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
      // header of our packet
      magic1 : 0xFE,      // 8 bit
      magic2 : 0xFD,      // 8 bit
      day : 0x0C,         // 8 bit
      // work pos
      x_wc_int : 0,       // 16 bit
      x_wc_frac : 0,      // 16 bit
      y_wc_int : 0,       // 16 bit
      y_wc_frac : 0,      // 16 bit
      z_wc_int : 0,       // 16 bit
      z_wc_frac : 0,      // 16 bit
      a_wc_int : 0,       // 16 bit
      a_wc_frac : 0,      // 16 bit
      // machine pos
      x_mc_int : 0,       // 16 bit
      x_mc_frac : 0,      // 16 bit
      y_mc_int : 0,       // 16 bit
      y_mc_frac : 0,      // 16 bit
      z_mc_int : 0,       // 16 bit
      z_mc_frac : 0,      // 16 bit
      a_mc_int : 0,       // 16 bit
      a_mc_frac : 0,      // 16 bit
      // speed
      feedrate_ovr : 100, // 16 bit
      sspeed_ovr : 100,   // 16 bit
      feedrate : 100,     // 16 bit
      sspeed : 100,       // 16 bit
      step_mul : 0x01,    // 8 bit
      state : 0x01        // 8 bit
  };

  function setCoordinate(prefix, value) {
      const integer = Math.trunc(Math.abs(value));
      let fraction = Math.trunc((Math.abs(value) - integer) * 10000);
      if (value < 0) fraction |= 0x8000;
      hb04_write_data[prefix + '_int'] = integer;
      hb04_write_data[prefix + '_frac'] = fraction;
  }

  function display(frame, pos) {
      hb04_write_data.step_mul = stepMulTable[stepDistance];
      for (const axis of ['x', 'y', 'z']) {
          if (pos[axis] != null) setCoordinate(axis + '_' + frame, pos[axis]);
      }
      if (frame === 'wc') {
          // The HB04 override fields encode the fractional part, with a sign bit.
          for (const [key, value] of [['feedrate', machine.feedOverride], ['sspeed', machine.spindleOverride]]) {
              let fraction = Math.trunc((Math.abs(value) % 1) * 10000);
              if (value < 0) fraction |= 0x8000;
              hb04_write_data[key + '_ovr'] = fraction;
          }
      }
      writeMPG(hb04_write_data);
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

  return {
    wPos: pos => display('wc', pos),
    mPos: pos => display('mc', pos),
    reset() {
      isJogging = false;
      calculatedVelocity = velocityMin;
    },
  };
};
