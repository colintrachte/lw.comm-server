'use strict';

const common = {
  pause: true,
  resume: true,
  stop: true,
  reset: true,
  home: true,
  disableMotors: true,
  feedOverride: false,
  spindleOverride: false,
  dynamicPwmM4: false,
  xAxes: true,
  yAxes: true,
  zAxes: true,
  aAxes: false,
};
const overrides = { feedOverride: true, spindleOverride: true };
const none = Object.fromEntries(Object.keys(common).map(key => [key, false]));

exports.get = function (firmware, version) {
  switch (firmware) {
    case 'grbl':
      // GRBL 0.x lacks real-time feed/spindle override commands.
      return {
        ...common, disableMotors: false, dynamicPwmM4: true, aAxes: true,
        ...(String(version).trimStart().startsWith('0.') ? {} : overrides),
      };
    case 'smoothie':
      return { ...common, ...overrides, aAxes: true };
    case 'reprapfirmware':
      return { ...common, ...overrides };
    case 'tinyg':
    case 'repetier':
    case 'marlinkimbra':
    case 'marlin':
      return { ...common };
    default:
      return { ...none };
  }
};
