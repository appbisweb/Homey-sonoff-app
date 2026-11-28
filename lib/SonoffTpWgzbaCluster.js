'use strict';

const {
  Cluster, ThermostatCluster, ZCLDataTypes, ZCLDataType,
} = require('zigbee-clusters');

/**
 * Manufacturer cluster 0xFC11 of the SONOFF Thermostat Core (TP-WGZBA).
 *
 * Attribute ids and types are taken from zigbee-herdsman-converters,
 * src/devices/sonoff.ts (custom cluster "customSonoffTpWgzba"). The cluster is
 * not manufacturer-code scoped.
 */

const ELEMENT = {
  BOOLEAN: 0x10,
  UINT8: 0x20,
  UINT16: 0x21,
  INT16: 0x29,
};

const ELEMENT_IO = {
  [ELEMENT.BOOLEAN]: { size: 1, read: (buf, i) => buf.readUInt8(i) !== 0, write: (buf, v, i) => buf.writeUInt8(v ? 1 : 0, i) },
  [ELEMENT.UINT8]: { size: 1, read: (buf, i) => buf.readUInt8(i), write: (buf, v, i) => buf.writeUInt8(v, i) },
  [ELEMENT.UINT16]: { size: 2, read: (buf, i) => buf.readUInt16LE(i), write: (buf, v, i) => buf.writeUInt16LE(v, i) },
  [ELEMENT.INT16]: { size: 2, read: (buf, i) => buf.readInt16LE(i), write: (buf, v, i) => buf.writeInt16LE(v, i) },
};

/**
 * ZCL struct (0x4C): uint16 element count followed by (type, value) per
 * element. Value in JS: [{ type, value }, ...]. Only the element types this
 * device uses are supported; parsing stops at an unknown element type.
 */
const struct = new ZCLDataType(
  0x4C,
  'struct',
  -2,
  (buf, value, i) => {
    const start = i;
    i = buf.writeUInt16LE(value.length, i);
    for (const element of value) {
      const io = ELEMENT_IO[element.type];
      if (!io) throw new TypeError(`Unsupported struct element type ${element.type}`);
      i = buf.writeUInt8(element.type, i);
      i = io.write(buf, element.value, i);
    }
    return i - start;
  },
  (buf, i, returnLength) => {
    i = i || 0;
    const start = i;
    const result = [];
    if (buf.length >= i + 2) {
      const count = buf.readUInt16LE(i);
      i += 2;
      // 0xFFFF marks an invalid struct
      for (let n = 0; count !== 0xFFFF && n < count && i < buf.length; n++) {
        const type = buf.readUInt8(i);
        const io = ELEMENT_IO[type];
        if (!io || buf.length < i + 1 + io.size) {
          i = buf.length;
          break;
        }
        result.push({ type, value: io.read(buf, i + 1) });
        i += 1 + io.size;
      }
    }
    return returnLength ? { result, length: i - start } : result;
  },
);

class SonoffTpWgzbaCluster extends Cluster {

  static get ID() {
    return 0xFC11;
  }

  static get NAME() {
    return 'sonoffTpWgzba';
  }

  static get ATTRIBUTES() {
    return {
      childLock: { id: 0x0000, type: ZCLDataTypes.bool },
      temperatureControlThreshold: { id: 0x601F, type: struct },
      radarSensitivityLevel: { id: 0x6020, type: ZCLDataTypes.uint8 },
      radarDoNotDisturbEnable: { id: 0x6021, type: ZCLDataTypes.bool },
      radarDoNotDisturbPeriod: { id: 0x6022, type: struct },
      screenWorkingBrightness: { id: 0x6023, type: ZCLDataTypes.uint8 },
      screenStandbyBrightness: { id: 0x6024, type: ZCLDataTypes.uint8 },
      radarEnable: { id: 0x6035, type: ZCLDataTypes.bool },
    };
  }

  static get COMMANDS() {
    return {};
  }

}

/**
 * Standard thermostat cluster plus the standard ThermostatRunningState
 * attribute (0x0029), which zigbee-clusters does not define. Bit 0 = heating.
 */
class ThermostatRunningStateCluster extends ThermostatCluster {

  static get ATTRIBUTES() {
    return {
      ...super.ATTRIBUTES,
      runningState: {
        id: 0x0029,
        type: ZCLDataTypes.map16('heat', 'cool', 'fan', 'heatStage2', 'coolStage2', 'fanStage2', 'fanStage3'),
      },
    };
  }

}

Cluster.addCluster(SonoffTpWgzbaCluster);
Cluster.addCluster(ThermostatRunningStateCluster);

module.exports = { SonoffTpWgzbaCluster, ELEMENT };
