'use strict';

const { ZigBeeDevice } = require('homey-zigbeedriver');
const { CLUSTER } = require('zigbee-clusters');
const { SonoffTpWgzbaCluster, ELEMENT, parseWindowNotification } = require('../../lib/SonoffTpWgzbaCluster');
const {
  SENSITIVITY, BRIGHTNESS_RANGE, FACTORY_THRESHOLDS, RECOMMENDED_THRESHOLDS, parsePeriod,
} = require('../../lib/tpwgzba');
const { parseVersion, formatDateCode } = require('../../lib/firmware');
const { TimeServer } = require('../../lib/TimeServer');

const SETPOINT_POLL_INTERVAL_MS = 5 * 60 * 1000;
const HEATING_POLL_INTERVAL_MS = 60 * 1000;
const SETTINGS_SYNC_INTERVAL_MS = 30 * 60 * 1000;
const READ_TIMEOUT_MS = 8000;

const CAPABILITY_HEATING = 'tpwgzba_heating';
const CAPABILITY_STATUS = 'tpwgzba_status';
const CAPABILITY_WINDOW = 'tpwgzba_window_open';
// Used until the setting "window_stop_limit" is stored for a device.
const DEFAULT_WINDOW_LIMIT_MINUTES = 60;
// Pause between the two writes that end an open-window stop.
const WINDOW_END_PAUSE_MS = 3000;
// The thermostat reports the end of the stop within seconds.
const WINDOW_END_CHECKS = 4;
const WINDOW_END_CHECK_INTERVAL_MS = 5000;
const WRITE_ATTEMPTS = 3;
// Target change that ends an open-window stop: 0.5 °C, always downwards.
const SETPOINT_NUDGE = 50;
const SETPOINT_MIN = 500;
const STORE_RESTORE_SETPOINT = 'restore_setpoint';

// Device settings that map 1:1 to a value of writeConfig()/readConfig().
const DIRECT_SETTINGS = ['radar_detection', 'radar_sensitivity', 'radar_do_not_disturb', 'active_brightness', 'standby_brightness', 'open_window'];
const THRESHOLD_SETTINGS = ['hysteresis_low', 'hysteresis_high'];

// Homey fixes the tile indicator of the class "thermostat"; a custom status
// text is only possible while the device is listed with another class.
const CLASS_HOMEY_INDICATOR = 'thermostat';
const CLASS_CUSTOM_INDICATOR = 'heater';

const formatTemperature = value => `${Math.round(value * 10) / 10}°`;
// Dropdown ids of the threshold settings: "-0.4", "0", "1.2"
const thresholdId = value => String(Math.round(value * 10) / 10);
// "22:07" -> "22:00", the nearest entry of the time dropdowns
const toQuarterHour = time => {
  const [hours, minutes] = time.split(':').map(Number);
  const total = (Math.round((hours * 60 + minutes) / 15) * 15) % 1440;
  return `${pad(Math.floor(total / 60))}:${pad(total % 60)}`;
};

// Limits as published by zigbee-herdsman-converters for this device.
const HYSTERESIS_LOW = { min: -2.6, max: -0.2 };
const HYSTERESIS_HIGH = { min: 0, max: 2.6 };
const HYSTERESIS_STEP = 0.2;

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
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
    this._startedAt = Date.now();
    const thermostat = zclNode.endpoints[1].clusters[CLUSTER.THERMOSTAT.NAME];

    // The thermostat reads the current time from Homey (do-not-disturb period,
    // weekly schedule). Without an answer its clock is wrong.
    zclNode.endpoints[1].bind(CLUSTER.TIME.NAME, new TimeServer({
      getTimeZone: () => this.homey.clock.getTimezone(),
      onRequest: (attributes, values, timeZone) => this._onTimeRequest(attributes, values, timeZone),
    }));

    // Devices paired with an earlier version of the driver get the new capabilities.
    for (const capability of [CAPABILITY_HEATING, CAPABILITY_STATUS, CAPABILITY_WINDOW]) {
      if (!this.hasCapability(capability)) await this.addCapability(capability);
    }
    if (this.getCapabilityValue(CAPABILITY_WINDOW) === null) {
      await this.setCapabilityValue(CAPABILITY_WINDOW, false).catch(this.error);
    }

    // The thermostat reports when its open-window detection stops the heating
    // ("OP" on its display) and when it ends.
    try {
      this._custom.on('attr.hvacMessageNotification', value => {
        this._onWindowNotification(value, 'report').catch(err => this.error('window notification failed', err.message));
      });
    } catch (err) {
      this.error('Could not listen for open-window reports', err.message);
    }

    this.registerCapability('measure_temperature', CLUSTER.THERMOSTAT, {
      get: 'localTemperature',
      report: 'localTemperature',
      reportParser: value => {
        this._statusSoon();
        return Math.round(value / 10) / 10;
      },
      getOpts: { getOnStart: true },
    });

    // The device does not support reporting of the setpoint, so it is polled.
    this.registerCapability('target_temperature', CLUSTER.THERMOSTAT, {
      get: 'occupiedHeatingSetpoint',
      report: 'occupiedHeatingSetpoint',
      reportParser: value => {
        this._statusSoon();
        return Math.round(value / 50) / 2;
      },
      getOpts: { getOnStart: true, pollInterval: SETPOINT_POLL_INTERVAL_MS },
    });

    this.registerCapabilityListener('target_temperature', async value => {
      // The user's new target replaces one that was still to be restored.
      if (this.getStoreValue(STORE_RESTORE_SETPOINT)) await this.unsetStoreValue(STORE_RESTORE_SETPOINT);
      await thermostat.writeAttributes({ occupiedHeatingSetpoint: Math.round(value * 100) });
      this._statusSoon();
      // A new target can switch the heating on or off right away.
      this.homey.setTimeout(() => this._pollHeating().catch(() => {}), 5000);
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
      this._setupNewDevice()
        .catch(err => this.error('Setup of new thermostat failed', err))
        .then(() => this.syncSettings().catch(() => {}));
    }

    // Heating state (relay) for the flame on the tile, the "Heating" sensor and Insights.
    this._heatingTimer = this.homey.setInterval(() => {
      this._pollHeating().catch(() => {})
        .then(() => this._limitWindowStop())
        .catch(err => this.error('open-window limit failed', err.message));
    }, HEATING_POLL_INTERVAL_MS);
    this._syncTimer = this.homey.setInterval(() => this.syncSettings().catch(() => {}), SETTINGS_SYNC_INTERVAL_MS);
    this.homey.setTimeout(() => {
      this._pollHeating().catch(() => {});
      this.syncSettings().catch(err => this.error('Initial settings sync failed', err.message));
      this._applyDisplayMode(this.getSetting('status_display')).catch(err => this.error('Could not apply status display', err.message));
    }, 4000);
  }

  onDeleted() {
    this.homey.clearInterval(this._heatingTimer);
    this.homey.clearInterval(this._syncTimer);
    if (super.onDeleted) super.onDeleted();
  }

  /** Remember when the thermostat last asked for the time (diagnostics). */
  _onTimeRequest(attributes, values, timeZone) {
    const local = new Date(Date.UTC(2000, 0, 1) + values.localTime * 1000).toISOString().slice(0, 19).replace('T', ' ');
    this.log(`time requested (attributes ${attributes.join(',')}), answered local time ${local} (${timeZone})`);
    const previous = this.getStoreValue('time_sync') || {};
    this.setStoreValue('time_sync', {
      count: (previous.count || 0) + 1,
      lastAt: new Date().toISOString(),
      attributes,
      localTime: local,
      timeZone,
    }).catch(() => {});
  }

  /* ------------------------------------------------------------------ *
   * Tile status and heating state
   * ------------------------------------------------------------------ */

  async _pollHeating() {
    const cluster = this.zclNode.endpoints[1].clusters[CLUSTER.THERMOSTAT.NAME];
    const { runningState } = await cluster.readAttributes(['runningState'], { timeout: READ_TIMEOUT_MS });
    if (!runningState || typeof runningState.getBits !== 'function') return;
    const heating = runningState.getBits().includes('heat');
    if (this.getCapabilityValue(CAPABILITY_HEATING) !== heating) {
      await this.setCapabilityValue(CAPABILITY_HEATING, heating);
    }
    await this._pollWindow(heating).catch(err => this.error('open-window check failed', err.message));
    await this._updateStatus();
  }

  /**
   * Open-window state. The thermostat reports it by itself; in addition it is
   * read every minute, so a missed report does not hide a stop. A thermostat
   * that never had a stop does not return a state; it becomes readable with the
   * first one. Without a readable state, a missed "window closed" report is
   * corrected once the thermostat heats again, which it never does while its
   * open-window stop is active.
   */
  async _pollWindow(heating) {
    const { hvacMessageNotification: value } = await this._custom
      .readAttributes(['hvacMessageNotification'], { timeout: READ_TIMEOUT_MS }).catch(() => ({}));
    this.windowReadable = parseWindowNotification(value) !== null;
    if (this.windowReadable) {
      await this._onWindowNotification(value, 'read');
      return;
    }
    if (heating && this.getCapabilityValue(CAPABILITY_WINDOW) === true) {
      this.log('heating again: open-window stop has ended');
      await this._setWindowOpen(false, 'heating');
    }
  }

  async _onWindowNotification(value, source) {
    const open = parseWindowNotification(value);
    if (source === 'report') this.log(`open-window report ${JSON.stringify(value)} -> ${open}`);
    if (open === null) return;
    await this._setWindowOpen(open, source, value);
  }

  async _setWindowOpen(open, source, raw) {
    if (this.getCapabilityValue(CAPABILITY_WINDOW) === open) return;
    this.log(`open window detected: ${open} (${source})`);
    if (open) {
      this._windowEndTriedAt = 0;
      this._windowEndFailureShown = false;
    }
    // Start of the stop for _limitWindowStop(), also after a restart of the
    // app; shown in GET /thermostats.
    await this.setStoreValue('window_state', {
      open, source, raw: raw || null, at: new Date().toISOString(),
    }).catch(err => this.error('Could not store the open-window state', err.message));
    await this.setCapabilityValue(CAPABILITY_WINDOW, open);
    this._statusSoon();
  }

  /* ------------------------------------------------------------------ *
   * Time limit of the open-window stop
   *
   * According to SONOFF's manual the thermostat only ends the stop when the
   * target or mode is changed, when the temperature rises by more than 1.5 °C
   * within 5 minutes, or when a door/window sensor linked to it reports
   * "closed". Slow systems like underfloor heating never heat up that fast, so
   * the heating can stay blocked for many hours after the window was closed.
   * ------------------------------------------------------------------ */

  get _windowLimitMinutes() {
    const value = this.getSetting('window_stop_limit');
    return value === null || value === undefined ? DEFAULT_WINDOW_LIMIT_MINUTES : Number(value);
  }

  /** Runs every minute: end an open-window stop that exceeds the time limit. */
  async _limitWindowStop() {
    if (this._endingWindowStop) return;
    this._endingWindowStop = true;
    try {
      await this._restoreSetpoint();

      const limit = this._windowLimitMinutes * 60 * 1000;
      if (!limit || this.getCapabilityValue(CAPABILITY_WINDOW) !== true) return;
      const state = this.getStoreValue('window_state');
      const openedAt = (state && state.open && Date.parse(state.at)) || this._startedAt;
      // After a failed attempt the next one follows after the same time.
      if (Date.now() - Math.max(openedAt, this._windowEndTriedAt || 0) < limit) return;

      this._windowEndTriedAt = Date.now();
      const minutes = Math.round((Date.now() - openedAt) / 60000);
      this.log(`open-window stop active for ${minutes} minutes, ending it`);
      const method = await this._endWindowStop();
      this.log(`open-window stop ${method ? `ended (${method})` : 'NOT ended'}`);
      // Diagnostics, shown in GET /thermostats.
      await this.setStoreValue('window_end', { at: new Date().toISOString(), minutes, method });

      if (!method && this._windowEndFailureShown) return;
      this._windowEndFailureShown = !method;
      await this.homey.notifications.createNotification({
        excerpt: this.homey.__(method ? 'notifications.window_ended' : 'notifications.window_not_ended', { name: this.getName(), minutes }),
      });
    } finally {
      this._endingWindowStop = false;
    }
  }

  /**
   * Restart the detection; if the stop is still active, change the target for
   * a moment. Returns the step that worked, or null.
   */
  async _endWindowStop() {
    const steps = { detection: () => this._restartWindowDetection(), setpoint: () => this._nudgeSetpoint() };
    for (const [name, step] of Object.entries(steps)) {
      try {
        await step();
      } catch (err) {
        this.error(`ending the open-window stop (${name}) failed`, err.message);
      }
      if (await this._windowStopEnded()) return name;
    }
    return null;
  }

  /** Whether the thermostat reports the end of the stop or heats again. */
  async _windowStopEnded() {
    for (let check = 0; check < WINDOW_END_CHECKS; check++) {
      await sleep(WINDOW_END_CHECK_INTERVAL_MS);
      if (this.getCapabilityValue(CAPABILITY_WINDOW) === false) return true;
      await this._pollHeating().catch(() => {});
      if (this.getCapabilityValue(CAPABILITY_WINDOW) === false) return true;
    }
    return false;
  }

  /** Switch the open-window detection off and on again. */
  async _restartWindowDetection() {
    const { openWindow } = await this._custom.readAttributes(['openWindow'], { timeout: READ_TIMEOUT_MS });
    if (openWindow !== true) throw new Error('detection is not switched on');
    await this._writeAttribute(this._custom, 'openWindow', false);
    await sleep(WINDOW_END_PAUSE_MS);
    await this._writeAttribute(this._custom, 'openWindow', true, WRITE_ATTEMPTS);
  }

  /** Lower the target by 0.5 °C for a moment and put the same value back. */
  async _nudgeSetpoint() {
    const cluster = this.zclNode.endpoints[1].clusters[CLUSTER.THERMOSTAT.NAME];
    const { occupiedHeatingSetpoint: target } = await cluster.readAttributes(['occupiedHeatingSetpoint'], { timeout: READ_TIMEOUT_MS });
    if (typeof target !== 'number' || target - SETPOINT_NUDGE < SETPOINT_MIN) throw new Error(`target ${target} cannot be lowered`);
    // Stored first, so the target is also restored if a write fails or the app restarts.
    await this.setStoreValue(STORE_RESTORE_SETPOINT, target);
    await this._writeAttribute(cluster, 'occupiedHeatingSetpoint', target - SETPOINT_NUDGE);
    await sleep(WINDOW_END_PAUSE_MS);
    await this._restoreSetpoint();
  }

  /** Put back the target that _nudgeSetpoint() changed, if there is one. */
  async _restoreSetpoint() {
    const target = this.getStoreValue(STORE_RESTORE_SETPOINT);
    if (!target) return;
    const cluster = this.zclNode.endpoints[1].clusters[CLUSTER.THERMOSTAT.NAME];
    await this._writeAttribute(cluster, 'occupiedHeatingSetpoint', target, WRITE_ATTEMPTS);
    await this.unsetStoreValue(STORE_RESTORE_SETPOINT);
  }

  /** Write one attribute; throws if the thermostat rejects or does not answer it. */
  async _writeAttribute(cluster, name, value, attempts = 1) {
    this.log(`write ${name}=${JSON.stringify(value)}`);
    for (let attempt = 1; ; attempt++) {
      try {
        const response = await cluster.writeAttributes({ [name]: value }, { timeout: READ_TIMEOUT_MS });
        const failed = ((response && response.attributes) || []).find(record => record.status && record.status !== 'SUCCESS');
        if (failed) throw new Error(`The thermostat rejected ${name} (${failed.status})`);
        return;
      } catch (err) {
        if (attempt >= attempts) throw err;
        await sleep(WINDOW_END_PAUSE_MS);
      }
    }
  }

  /** Update the status text shortly after capability values have settled. */
  _statusSoon() {
    this.homey.clearTimeout(this._statusTimer);
    this._statusTimer = this.homey.setTimeout(() => this._updateStatus().catch(() => {}), 1500);
  }

  /**
   * Text shown as tile indicator: "🔥 22.5° • 21.9°" (target • measured);
   * "🪟" instead of the flame while the open-window stop is active.
   */
  async _updateStatus() {
    const mode = this.getSetting('status_display');
    const target = this.getCapabilityValue('target_temperature');
    const measured = this.getCapabilityValue('measure_temperature');
    const parts = [];
    if (mode !== 'measured' && typeof target === 'number') parts.push(formatTemperature(target));
    if (mode !== 'target' && typeof measured === 'number') parts.push(formatTemperature(measured));
    if (!parts.length) return;
    let prefix = '';
    if (this.getCapabilityValue(CAPABILITY_WINDOW) === true) prefix = '🪟 ';
    else if (this.getCapabilityValue(CAPABILITY_HEATING) === true) prefix = '🔥 ';
    const text = `${prefix}${parts.join(' • ')}`;
    if (this.getCapabilityValue(CAPABILITY_STATUS) !== text) await this.setCapabilityValue(CAPABILITY_STATUS, text);
  }

  /** Switch between Homey's own thermostat indicator and the status text. */
  async _applyDisplayMode(mode) {
    const custom = mode !== 'homey';
    const deviceClass = custom ? CLASS_CUSTOM_INDICATOR : CLASS_HOMEY_INDICATOR;
    if (this.getClass() !== deviceClass) {
      await this.setClass(deviceClass);
      this.log('device class set to', deviceClass);
    }
    await this._updateStatus();
    const done = await this.homey.app.setDeviceIndicator(this, custom ? CAPABILITY_STATUS : null);
    if (!done) this.log('tile indicator not set by the app; choose it under "Status indicator" in the device settings');
  }

  /* ------------------------------------------------------------------ *
   * Device settings ("Advanced settings" of the device in Homey)
   * ------------------------------------------------------------------ */

  /** Show the values stored in the thermostat in the device settings. */
  async syncSettings() {
    const config = await this.readConfig();
    const settings = {};
    for (const key of DIRECT_SETTINGS) if (config[key] !== undefined) settings[key] = config[key];
    for (const key of THRESHOLD_SETTINGS) if (typeof config[key] === 'number') settings[key] = thresholdId(config[key]);
    if (config.radar_do_not_disturb_period) {
      // The device settings offer quarter hours; other times are shown rounded.
      [settings.radar_dnd_start, settings.radar_dnd_end] = config.radar_do_not_disturb_period.split('-').map(toQuarterHour);
    }
    if (config.firmware) {
      const date = formatDateCode(config.firmware_date_code);
      settings.firmware_info = date ? `${config.firmware} (${date})` : config.firmware;
      const { bundled } = this.homey.app.firmware;
      const installed = parseVersion(config.firmware);
      settings.firmware_update = bundled && installed !== null && installed < bundled.fileVersion
        ? this.homey.__('device.firmware_available', { version: bundled.version })
        : this.homey.__('device.firmware_current');
    }
    Object.assign(settings, this._summaries(config));
    if (Object.keys(settings).length) await this.setSettings(settings);
    return config;
  }

  /**
   * Read-only lines that show the current values in the list of device
   * settings, where Homey's app does not show what a dropdown is set to.
   */
  _summaries(config) {
    const text = (key, tokens) => this.homey.__(`device.summary.${key}`, tokens);
    const summaries = {
      status_display_info: text(`status_${this.getSetting('status_display') || 'both'}`),
    };

    if (typeof config.radar_detection === 'boolean' && config.radar_sensitivity) {
      const parts = [config.radar_detection ? text(`sensitivity_${config.radar_sensitivity}`) : text('radar_off')];
      if (config.radar_do_not_disturb && config.radar_do_not_disturb_period) {
        const [start, end] = config.radar_do_not_disturb_period.split('-');
        parts.push(text('dnd_on', { start, end }));
      } else {
        parts.push(text('dnd_off'));
      }
      summaries.radar_info = parts.join(' · ');
    }

    if (typeof config.hysteresis_low === 'number' && typeof config.hysteresis_high === 'number') {
      const comma = this.homey.i18n.getLanguage() === 'de';
      const degrees = value => {
        const number = Math.abs(value).toFixed(1);
        return `${value < 0 ? '−' : '+'}${comma ? number.replace('.', ',') : number}`;
      };
      summaries.hysteresis_info = text('thresholds', { low: degrees(config.hysteresis_low), high: degrees(config.hysteresis_high) });
      if (typeof config.open_window === 'boolean') {
        summaries.hysteresis_info += ` · ${text(config.open_window ? 'window_on' : 'window_off')}`;
        const minutes = this._windowLimitMinutes;
        if (config.open_window && minutes) summaries.hysteresis_info += ` (${text('window_limit', { minutes })})`;
      }
    }
    return summaries;
  }

  async onSettings({ newSettings, changedKeys }) {
    const values = {};
    for (const key of changedKeys) {
      if (DIRECT_SETTINGS.includes(key)) values[key] = newSettings[key];
      if (THRESHOLD_SETTINGS.includes(key)) values[key] = Number(newSettings[key]);
    }
    if (changedKeys.includes('radar_dnd_start') || changedKeys.includes('radar_dnd_end')) {
      values.radar_do_not_disturb_period = `${newSettings.radar_dnd_start}-${newSettings.radar_dnd_end}`;
    }

    if (Object.keys(values).length) {
      await this.writeConfig(values);
      // The device decides: only accept the settings if it reports them back.
      const current = await this.readConfig();
      const same = (a, b) => (typeof a === 'number' && typeof b === 'number' ? Math.abs(a - b) < 0.005 : a === b);
      const rejected = Object.keys(values).filter(key => !same(current[key], values[key]));
      if (rejected.length) throw new Error(this.homey.__('device.not_applied', { keys: rejected.join(', ') }));
    }

    if (changedKeys.includes('status_display')) {
      // The new setting is only stored after this method returns.
      this.homey.setTimeout(() => {
        this._applyDisplayMode(newSettings.status_display).catch(err => this.error('Could not apply status display', err.message));
      }, 500);
    }

    // Refresh the read-only summary lines once the new settings are stored.
    this.homey.setTimeout(() => {
      this.syncSettings().catch(err => this.error('Settings sync after saving failed', err.message));
    }, 1500);
  }

  /**
   * Runs once after pairing. The factory heating thresholds (-2/+2 °C) let the
   * room heat 2 °C beyond the target: the user is told about it, or – if enabled
   * in the app settings – they are replaced by the recommended ones. Also tells
   * the user if a newer firmware is shipped with the app.
   */
  async _setupNewDevice() {
    const config = await this.readConfig();
    const name = this.getName();

    const factory = config.hysteresis_low === FACTORY_THRESHOLDS.hysteresis_low && config.hysteresis_high === FACTORY_THRESHOLDS.hysteresis_high;
    if (factory && this.homey.settings.get('auto_thresholds') !== true) {
      // Changing how the heating is controlled is left to the user unless enabled in the app settings.
      await this.homey.notifications.createNotification({
        excerpt: this.homey.__('notifications.thresholds_factory', { name }),
      }).catch(this.error);
    } else if (factory) {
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
      this._custom.readAttributes(['temperatureControlThreshold', 'openWindow'], opts)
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
    if (typeof control.openWindow === 'boolean') config.open_window = control.openWindow;
    if (typeof basic.swBuildId === 'string') config.firmware = basic.swBuildId;
    if (typeof basic.dateCode === 'string') config.firmware_date_code = basic.dateCode;
    if (state.runningState && typeof state.runningState.getBits === 'function') {
      config.heating = state.runningState.getBits().includes('heat');
    }
    return config;
  }

  /**
   * Weekly valve anti-sticking run of firmware 1.0.6 and newer (diagnostics):
   * it switches the heating on for some minutes. Null on older firmware.
   */
  async readAntiStuck() {
    const { antiStuckEnable: enabled, antiStuckSchedule: schedule } = await this._custom
      .readAttributes(['antiStuckEnable', 'antiStuckSchedule'], { timeout: READ_TIMEOUT_MS }).catch(() => ({}));
    if (typeof enabled !== 'boolean') return null;
    const [day, start, minutes] = (schedule || []).map(element => element.value);
    return { enabled, day, start: typeof start === 'number' ? minutesToTime(start) : undefined, minutes };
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
        case 'open_window':
          if (typeof value !== 'boolean') throw new Error(`Invalid ${key}: expected true or false`);
          attributes[{ radar_detection: 'radarEnable', radar_do_not_disturb: 'radarDoNotDisturbEnable', open_window: 'openWindow' }[key]] = value;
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
      await this._writeAttribute(this._custom, name, value);
    }
    return Object.keys(values);
  }

}

module.exports = TpWgzbaDevice;
