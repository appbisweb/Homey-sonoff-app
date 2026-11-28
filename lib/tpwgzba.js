'use strict';

/**
 * SONOFF Thermostat Core (TP-WGZBA) – shared constants and validation.
 *
 * Source of truth for the device's attributes: zigbee-herdsman-converters,
 * src/devices/sonoff.ts (device "TP-WGZBA", custom cluster "customSonoffTpWgzba").
 */

const MODEL_ID = 'TP-WGZBA';

const SENSITIVITY = { low: 0, medium: 1, high: 2 };
const BRIGHTNESS_RANGE = { min: 0, max: 8 };

// Heating start/stop thresholds relative to the target temperature (°C).
// The device ships with -2 / +2. A narrow band that stops at the target suits
// slow underfloor heating; other systems may need a wider band.
const FACTORY_THRESHOLDS = { hysteresis_low: -2, hysteresis_high: 2 };
const RECOMMENDED_THRESHOLDS = { hysteresis_low: -0.4, hysteresis_high: 0 };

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

module.exports = {
  MODEL_ID,
  SENSITIVITY,
  BRIGHTNESS_RANGE,
  FACTORY_THRESHOLDS,
  RECOMMENDED_THRESHOLDS,
  parsePeriod,
};
