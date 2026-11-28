'use strict';

const { ZigBeeDevice } = require('homey-zigbeedriver');
const { CLUSTER } = require('zigbee-clusters');
const { SonoffTpWgzbaCluster, ELEMENT } = require('../../lib/SonoffTpWgzbaCluster');
const {
  SENSITIVITY, BRIGHTNESS_RANGE, FACTORY_THRESHOLDS, RECOMMENDED_THRESHOLDS, parsePeriod,
} = require('../../lib/tpwgzba');
const { parseVersion } = require('../../lib/firmware');

const SETPOINT_POLL_INTERVAL_MS = 5 * 60 * 1000;
const READ_TIMEOUT_MS = 8000;

// Limits as published by zigbee-herdsman-converters for this device.
const HYSTERESIS_LOW = { min: -2.6, max: -0.2 };
const HYSTERESIS_HIGH = { min: 0, max: 2.6 };
const HYSTERESIS_STEP = 0.2;

const pad = value => String(value).padStart(2, '0');
const minutesToTime = minutes => `${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)}`;
const sensitivityName = level => Object.keys(SENSITIVITY).find(name => SENSITIVITY[name] === level);

function assertHysteresis(key, value, range) {
  const steps = (value - range.min) / HYSTERESIS_STEP;
  if (typeof value !== 'number' || value < range.min - 1e-9 || value > range.max + 1e-9 || Math.abs(steps - Math.round(steps)) > 1e-6) {
    throw new Error(`Invalid ${key}: expected ${range.min} to ${range.max} in steps of ${HYSTERESIS_STEP}`);
  }
}

/**
 * SONOFF Thermostat Core (TP-WGZBA) paired directly with this app.
 * Temperature and setpoint use the standard thermostat cluster (0x0201),
 * radar/display/hysteresis settings the manufacturer cluster (0xFC11).
 */
class TpWgzbaDevice extends ZigBeeDevice {

  async onNodeInit({ zclNode }) {
    const thermostat = zclNode.endpoints[1].clusters[CLUSTER.THERMOSTAT.NAME];

    this.registerCapability('measure_temperature', CLUSTER.THERMOSTAT, {
      get: 'localTemperature',
      report: 'localTemperature',
      reportParser: value => Math.round(value / 10) / 10,
      getOpts: { getOnStart: true },
    });

    // The device does not support reporting of the setpoint, so it is polled.
    this.registerCapability('target_temperature', CLUSTER.THERMOSTAT, {
      get: 'occupiedHeatingSetpoint',
      report: 'occupiedHeatingSetpoint',
      reportParser: value => Math.round(value / 50) / 2,
      getOpts: { getOnStart: true, pollInterval: SETPOINT_POLL_INTERVAL_MS },
    });

    this.registerCapabilityListener('target_temperature', async value => {
      await thermostat.writeAttributes({ occupiedHeatingSetpoint: Math.round(value * 100) });
    });

    if (this.isFirstInit()) {
      await this.configureAttributeReporting([{
        endpointId: 1,
        cluster: CLUSTER.THERMOSTAT,
        attributeName: 'localTemperature',
        minInterval: 30,
        maxInterval: 1800,
        minChange: 10,
      }]).catch(err => this.error('Could not configure temperature reporting', err));

      // Not awaited: pairing should not wait for (or fail on) these extra steps.
      this._setupNewDevice().catch(err => this.error('Setup of new thermostat failed', err));
    }
  }

  /**
   * Runs once after pairing: replaces the factory heating thresholds (-2/+2 °C,
   * which let the room heat 2 °C beyond the target) with the recommended ones
   * and tells the user if a newer firmware is shipped with the app.
   */
  async _setupNewDevice() {
    const config = await this.readConfig();
    const name = this.getName();

    if (config.hysteresis_low === FACTORY_THRESHOLDS.hysteresis_low && config.hysteresis_high === FACTORY_THRESHOLDS.hysteresis_high) {
      await this.writeConfig(RECOMMENDED_THRESHOLDS);
      const after = await this.readConfig();
      const applied = after.hysteresis_low === RECOMMENDED_THRESHOLDS.hysteresis_low && after.hysteresis_high === RECOMMENDED_THRESHOLDS.hysteresis_high;
      this.log(`recommended thresholds ${applied ? 'applied' : 'NOT applied'}:`, after.hysteresis_low, after.hysteresis_high);
      await this.homey.notifications.createNotification({
        excerpt: this.homey.__(applied ? 'notifications.thresholds_applied' : 'notifications.thresholds_failed', { name }),
      }).catch(this.error);
    }

    const { bundled } = this.homey.app.firmware;
    const installed = parseVersion(config.firmware);
    if (bundled && installed !== null && installed < bundled.fileVersion) {
      await this.homey.notifications.createNotification({
        excerpt: this.homey.__('notifications.firmware_available', { name, installed: config.firmware, version: bundled.version }),
      }).catch(this.error);
    }
  }

  get _custom() {
    const cluster = this.zclNode && this.zclNode.endpoints[1] && this.zclNode.endpoints[1].clusters[SonoffTpWgzbaCluster.NAME];
    if (!cluster) throw new Error('Manufacturer cluster is not available on this device');
    return cluster;
  }

  /**
   * Read the radar/display/hysteresis settings and the firmware version from
   * the device. Attributes the device does not answer are left out.
   */
  async readConfig() {
    const opts = { timeout: READ_TIMEOUT_MS };
    const [radar, control, basic, state] = await Promise.all([
      this._custom.readAttributes([
        'radarEnable', 'radarSensitivityLevel', 'radarDoNotDisturbEnable', 'radarDoNotDisturbPeriod',
        'screenWorkingBrightness', 'screenStandbyBrightness',
      ], opts).catch(err => { this.error('read radar settings failed', err.message); return {}; }),
      this._custom.readAttributes(['temperatureControlThreshold'], opts)
        .catch(err => { this.error('read hysteresis failed', err.message); return {}; }),
      this.zclNode.endpoints[1].clusters[CLUSTER.BASIC.NAME].readAttributes(['swBuildId', 'dateCode'], opts)
        .catch(err => { this.error('read firmware version failed', err.message); return {}; }),
      this.zclNode.endpoints[1].clusters[CLUSTER.THERMOSTAT.NAME].readAttributes(['runningState'], opts)
        .catch(err => { this.error('read running state failed', err.message); return {}; }),
    ]);

    const config = {};
    if (typeof radar.radarEnable === 'boolean') config.radar_detection = radar.radarEnable;
    if (sensitivityName(radar.radarSensitivityLevel)) config.radar_sensitivity = sensitivityName(radar.radarSensitivityLevel);
    if (typeof radar.radarDoNotDisturbEnable === 'boolean') config.radar_do_not_disturb = radar.radarDoNotDisturbEnable;
    const period = radar.radarDoNotDisturbPeriod;
    if (Array.isArray(period) && period.length === 2 && period.every(element => element.type === ELEMENT.UINT16 && element.value < 1440)) {
      config.radar_do_not_disturb_period = `${minutesToTime(period[0].value)}-${minutesToTime(period[1].value)}`;
    }
    if (typeof radar.screenWorkingBrightness === 'number') config.active_brightness = radar.screenWorkingBrightness;
    if (typeof radar.screenStandbyBrightness === 'number') config.standby_brightness = radar.screenStandbyBrightness;
    const threshold = control.temperatureControlThreshold;
    if (Array.isArray(threshold) && threshold.length === 2 && threshold.every(element => element.type === ELEMENT.INT16)) {
      config.hysteresis_low = threshold[0].value / 100;
      config.hysteresis_high = threshold[1].value / 100;
    }
    if (typeof basic.swBuildId === 'string') config.firmware = basic.swBuildId;
    if (typeof basic.dateCode === 'string') config.firmware_date_code = basic.dateCode;
    if (state.runningState && typeof state.runningState.getBits === 'function') {
      config.heating = state.runningState.getBits().includes('heat');
    }
    return config;
  }

  /**
   * Write settings to the device. Every value is validated before the first
   * write. Returns the keys that were written.
   */
  async writeConfig(values) {
    const attributes = {};

    for (const [key, value] of Object.entries(values)) {
      switch (key) {
        case 'radar_detection':
        case 'radar_do_not_disturb':
          if (typeof value !== 'boolean') throw new Error(`Invalid ${key}: expected true or false`);
          attributes[key === 'radar_detection' ? 'radarEnable' : 'radarDoNotDisturbEnable'] = value;
          break;
        case 'radar_sensitivity':
          if (!Object.prototype.hasOwnProperty.call(SENSITIVITY, value)) throw new Error(`Invalid ${key}`);
          attributes.radarSensitivityLevel = SENSITIVITY[value];
          break;
        case 'radar_do_not_disturb_period': {
          const [start, end] = parsePeriod(value, key);
          attributes.radarDoNotDisturbPeriod = [{ type: ELEMENT.UINT16, value: start }, { type: ELEMENT.UINT16, value: end }];
          break;
        }
        case 'active_brightness':
        case 'standby_brightness':
          if (!Number.isInteger(value) || value < BRIGHTNESS_RANGE.min || value > BRIGHTNESS_RANGE.max) {
            throw new Error(`Invalid ${key}: expected an integer between ${BRIGHTNESS_RANGE.min} and ${BRIGHTNESS_RANGE.max}`);
          }
          attributes[key === 'active_brightness' ? 'screenWorkingBrightness' : 'screenStandbyBrightness'] = value;
          break;
        case 'hysteresis_low':
          assertHysteresis(key, value, HYSTERESIS_LOW);
          break;
        case 'hysteresis_high':
          assertHysteresis(key, value, HYSTERESIS_HIGH);
          break;
        default:
          throw new Error(`Unknown setting: ${key}`);
      }
    }

    // Both thresholds live in one struct, so the other one is kept as read from the device.
    if (values.hysteresis_low !== undefined || values.hysteresis_high !== undefined) {
      let { hysteresis_low: low, hysteresis_high: high } = values;
      if (low === undefined || high === undefined) {
        const current = await this.readConfig();
        if (typeof current.hysteresis_low !== 'number' || typeof current.hysteresis_high !== 'number') {
          throw new Error('Could not read the current thresholds from the device');
        }
        if (low === undefined) low = current.hysteresis_low;
        if (high === undefined) high = current.hysteresis_high;
      }
      attributes.temperatureControlThreshold = [
        { type: ELEMENT.INT16, value: Math.round(low * 100) },
        { type: ELEMENT.INT16, value: Math.round(high * 100) },
      ];
    }

    // One attribute per frame keeps a rejected value from affecting the others.
    for (const [name, value] of Object.entries(attributes)) {
      this.log(`write ${name}=${JSON.stringify(value)}`);
      await this._custom.writeAttributes({ [name]: value }, { timeout: READ_TIMEOUT_MS });
    }
    return Object.keys(values);
  }

}

module.exports = TpWgzbaDevice;
