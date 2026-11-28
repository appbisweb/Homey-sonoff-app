'use strict';

/**
 * SONOFF Thermostat Core (TP-WGZBA) – manufacturer cluster definition.
 *
 * Source of truth: zigbee-herdsman-converters, src/devices/sonoff.ts
 * (device "TP-WGZBA", custom cluster "customSonoffTpWgzba").
 * The cluster is NOT manufacturer-code scoped there, so plain ZCL
 * "Write Attributes" frames without a manufacturer code are used.
 */

const MODEL_ID = 'TP-WGZBA';
const ENDPOINT_ID = 1;
const CLUSTER_ID = 0xFC11;

// ZCL data type ids
const ZCL_TYPE = {
  BOOLEAN: 0x10,
  UINT8: 0x20,
  UINT16: 0x21,
  STRUCT: 0x4C,
};

// ZCL global command ids
const ZCL_COMMAND = {
  WRITE_ATTRIBUTES: 0x02,
};

const SENSITIVITY = { low: 0, medium: 1, high: 2 };
const BRIGHTNESS_RANGE = { min: 0, max: 8 };

// Heating start/stop thresholds relative to the target temperature (°C).
// The device ships with -2 / +2; for slow underfloor heating the app uses a
// narrow band that stops at the target.
const FACTORY_THRESHOLDS = { hysteresis_low: -2, hysteresis_high: 2 };
const RECOMMENDED_THRESHOLDS = { hysteresis_low: -0.4, hysteresis_high: 0 };

/**
 * Settings exposed by this app. `key` is the public name (identical to the
 * Zigbee2MQTT expose name), `attribute` the ZCL attribute in cluster 0xFC11.
 */
const SETTINGS = {
  radar_detection: { attribute: 0x6035, type: 'bool' },
  radar_sensitivity: { attribute: 0x6020, type: 'enum', values: SENSITIVITY },
  radar_do_not_disturb: { attribute: 0x6021, type: 'bool' },
  radar_do_not_disturb_period: { attribute: 0x6022, type: 'period' },
  active_brightness: { attribute: 0x6023, type: 'uint8', ...BRIGHTNESS_RANGE },
  standby_brightness: { attribute: 0x6024, type: 'uint8', ...BRIGHTNESS_RANGE },
};

function parseTime(value, key) {
  const match = /^([01][0-9]|2[0-3]):([0-5][0-9])$/.exec(String(value).trim());
  if (!match) throw new Error(`Invalid ${key}: expected HH:mm between 00:00 and 23:59`);
  return Number(match[1]) * 60 + Number(match[2]);
}

/** "HH:mm-HH:mm" -> [startMinutes, endMinutes] */
function parsePeriod(value, key) {
  const parts = String(value).split('-');
  if (parts.length !== 2) throw new Error(`Invalid ${key}: expected HH:mm-HH:mm`);
  return [parseTime(parts[0], `${key} start`), parseTime(parts[1], `${key} end`)];
}

/**
 * Encode a public setting value into { type, data } for a ZCL attribute record.
 */
function encodeValue(key, value) {
  const def = SETTINGS[key];
  if (!def) throw new Error(`Unknown setting: ${key}`);

  switch (def.type) {
    case 'bool': {
      if (typeof value !== 'boolean') throw new Error(`Invalid ${key}: expected true or false`);
      return { type: ZCL_TYPE.BOOLEAN, data: Buffer.from([value ? 1 : 0]) };
    }
    case 'enum': {
      if (!Object.prototype.hasOwnProperty.call(def.values, value)) {
        throw new Error(`Invalid ${key}: expected one of ${Object.keys(def.values).join(', ')}`);
      }
      return { type: ZCL_TYPE.UINT8, data: Buffer.from([def.values[value]]) };
    }
    case 'uint8': {
      if (!Number.isInteger(value) || value < def.min || value > def.max) {
        throw new Error(`Invalid ${key}: expected an integer between ${def.min} and ${def.max}`);
      }
      return { type: ZCL_TYPE.UINT8, data: Buffer.from([value]) };
    }
    case 'period': {
      // ZCL struct: uint16 element count, then (type, value) per element.
      const [start, end] = parsePeriod(value, key);
      const data = Buffer.alloc(2 + 3 + 3);
      data.writeUInt16LE(2, 0);
      data.writeUInt8(ZCL_TYPE.UINT16, 2);
      data.writeUInt16LE(start, 3);
      data.writeUInt8(ZCL_TYPE.UINT16, 5);
      data.writeUInt16LE(end, 6);
      return { type: ZCL_TYPE.STRUCT, data };
    }
    default:
      throw new Error(`Unsupported setting type: ${def.type}`);
  }
}

/**
 * Build a ZCL global "Write Attributes" frame for a single setting.
 *
 * Frame control 0x10: global command, client -> server, not manufacturer
 * specific, default response disabled (the device still answers with a
 * Write Attributes Response).
 */
function buildWriteFrame(sequenceNumber, key, value) {
  const { type, data } = encodeValue(key, value);
  const header = Buffer.alloc(6);
  header.writeUInt8(0x10, 0);
  header.writeUInt8(sequenceNumber & 0xFF, 1);
  header.writeUInt8(ZCL_COMMAND.WRITE_ATTRIBUTES, 2);
  header.writeUInt16LE(SETTINGS[key].attribute, 3);
  header.writeUInt8(type, 5);
  return Buffer.concat([header, data]);
}

module.exports = {
  MODEL_ID,
  ENDPOINT_ID,
  CLUSTER_ID,
  SETTINGS,
  SENSITIVITY,
  BRIGHTNESS_RANGE,
  FACTORY_THRESHOLDS,
  RECOMMENDED_THRESHOLDS,
  buildWriteFrame,
  encodeValue,
  parsePeriod,
};
