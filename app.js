'use strict';

const Homey = require('homey');
const { MODEL_ID } = require('./lib/tpwgzba');
const FirmwareManager = require('./lib/FirmwareManager');
const { request } = require('./lib/http');

const APPLIED_KEY = 'applied';
// Homey API key (my.homey.app → Settings → API Keys). The app's own API
// session may not start firmware updates or change a device's tile indicator.
const API_KEY = 'api_key';
const KEY_REQUEST_TIMEOUT_MS = 120000;
const DRIVER_ID = 'tp-wgzba';
const READ_CONFIG_TIMEOUT_MS = 12000;
// The thermostat list is reused for a few seconds, e.g. while typing in a Flow card.
const LIST_CACHE_MS = 5000;
// Same budget the Web API client gave these reads.
const LIST_TIMEOUT_MS = 10000;

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

class SonoffApp extends Homey.App {

  async onInit() {
    this._queue = Promise.resolve();

    this.firmware = new FirmwareManager(this, DRIVER_ID);
    this.firmware.start();

    this._registerFlowCards();
    this.log('SONOFF Thermostat app started');
  }

  /* ---------------------------------------------------------------- *
   * Homey Web API (used to find the already paired thermostats)
   * ---------------------------------------------------------------- */

  /**
   * Full Web API client with realtime events. It keeps every device of the
   * Homey in memory, so it is only loaded while a firmware update runs
   * (progress events) and released afterwards. Everything else uses plain
   * HTTP requests.
   */
  async _getApi() {
    if (!this._apiPromise) {
      // eslint-disable-next-line global-require
      const { HomeyAPI } = require('homey-api');
      this._apiPromise = HomeyAPI.createAppAPI({ homey: this.homey }).catch(err => {
        this._apiPromise = null;
        throw err;
      });
    }
    return this._apiPromise;
  }

  async _releaseApi() {
    const promise = this._apiPromise;
    this._apiPromise = null;
    if (!promise) return;
    try {
      (await promise).destroy();
    } catch (err) {
      this.error('Could not release the Web API client:', err.message);
    }
  }

  /**
   * One request to Homey's Web API. Throws on an HTTP error; the error carries
   * the HTTP status as `statusCode`.
   */
  async _request(token, method, path, body, { timeout = KEY_REQUEST_TIMEOUT_MS, plainTextErrors = false } = {}) {
    const baseUrl = await this.homey.api.getLocalUrl();
    const response = await request(`${baseUrl}${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: method === 'GET' ? undefined : JSON.stringify(body || {}),
      timeout,
    });
    const { text } = response;
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch (err) {
      data = null;
    }
    if (!response.ok) {
      const error = new Error((data && (data.error_description || data.error || data.message))
        || (plainTextErrors && data === null && text.trim().slice(0, 300))
        || `HTTP ${response.status}`);
      error.statusCode = response.status;
      throw error;
    }
    return data;
  }

  /** Read from Homey's Web API with the app's own session. */
  async _get(path) {
    return this._request(await this.homey.api.getOwnerApiToken(), 'GET', path, undefined, {
      timeout: LIST_TIMEOUT_MS, plainTextErrors: true,
    });
  }

  /**
   * All TP-WGZBA thermostats known to this Homey. Thermostats paired with
   * another driver (e.g. Homey's generic Zigbee driver) are listed so the
   * settings page can explain how to move them to this app.
   *
   * Concurrent callers share one read and the result is reused for a few
   * seconds. `fresh` forces a new read; use it wherever the answer decides
   * which device is written to.
   */
  async _findThermostats({ fresh = false } = {}) {
    const cached = this._thermostats;
    if (cached && !fresh && (cached.settledAt === null || Date.now() - cached.settledAt < LIST_CACHE_MS)) {
      return cached.promise;
    }

    const entry = { promise: this._loadThermostats(), settledAt: null };
    this._thermostats = entry;
    entry.promise.then(() => {
      entry.settledAt = Date.now();
    }, () => {
      if (this._thermostats === entry) this._thermostats = null;
    });
    return entry.promise;
  }

  async _loadThermostats() {
    const [deviceList, zoneList] = await Promise.all([
      this._get('/api/manager/devices/device'),
      this._get('/api/manager/zones/zone').catch(() => null),
    ]);
    const devices = deviceList || {};
    const zones = zoneList || {};

    return Object.values(devices)
      .filter(device => device.settings
        && device.settings.zb_product_id === MODEL_ID
        && device.data
        && typeof device.data.token === 'string')
      .map(device => ({
        id: device.id,
        name: device.name,
        zone: zones[device.zone] ? zones[device.zone].name : null,
        ieeeAddress: device.settings.zb_ieee_address,
        firmware: device.settings.zb_sw_build_id || null,
        available: device.available !== false,
        token: device.data.token,
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  /**
   * Call Homey's Web API with the stored API key.
   * Throws if no key is stored or the key lacks the required right.
   */
  async callWithKey(method, path, body) {
    const key = this.homey.settings.get(API_KEY);
    if (!key) throw new Error(this.homey.__('errors.firmware_no_key'));

    return this._request(key, method, path, body);
  }

  get hasApiKey() {
    return Boolean(this.homey.settings.get(API_KEY));
  }

  /**
   * Choose which capability the device tile shows (null = Homey's default).
   * Returns false if the app is not allowed to change it.
   * @param {Homey.Device} device device of this app's driver
   */
  async setDeviceIndicator(device, capabilityId) {
    try {
      if (!this.hasApiKey) return false;
      // The device knows its own Homey id; older Homey versions need a lookup.
      let id = typeof device.getId === 'function' ? device.getId() : null;
      if (!id) {
        const { token } = device.getData();
        const thermostat = (await this._findThermostats({ fresh: true })).find(item => item.token === token);
        id = thermostat ? thermostat.id : null;
      }
      if (!id) return false;
      await this.callWithKey('PUT', `/api/manager/devices/device/${id}`, { uiIndicator: capabilityId });
      return true;
    } catch (err) {
      this.error('Could not set the tile indicator:', err.message);
      return false;
    }
  }

  /**
   * Device instance of this app's own driver for a Zigbee token, or null if the
   * thermostat is paired with another driver (e.g. Homey's generic Zigbee driver).
   */
  _getNativeDevice(token) {
    try {
      return this.homey.drivers.getDriver(DRIVER_ID).getDevices()
        .find(device => device.getData().token === token) || null;
    } catch (err) {
      return null;
    }
  }

  /**
   * Thermostat of this app's driver by its Homey device id. The driver knows
   * its devices, so the Web API (and its list of all devices) is only asked on
   * Homey versions where a device cannot tell its own id.
   * Throws if the id is unknown or belongs to another driver.
   */
  async _resolveNative(deviceId) {
    let device = null;
    try {
      device = this.homey.drivers.getDriver(DRIVER_ID).getDevices()
        .find(item => typeof item.getId === 'function' && item.getId() === deviceId) || null;
      // Same conditions as for the list: a TP-WGZBA with a Zigbee token.
      if (device && (device.getSetting('zb_product_id') !== MODEL_ID || typeof device.getData().token !== 'string')) {
        device = null;
      }
    } catch (err) {
      device = null;
    }
    if (device) {
      return { device, thermostat: { id: deviceId, name: device.getName(), token: device.getData().token } };
    }

    // The id decides which device is written to, so the list must be current.
    const thermostat = (await this._findThermostats({ fresh: true })).find(item => item.id === deviceId);
    if (!thermostat) throw new Error('Thermostat not found');
    device = this._getNativeDevice(thermostat.token);
    if (!device) throw new Error(this.homey.__('errors.not_native'));
    return { device, thermostat };
  }

  /** Settings as read from the device; null if they cannot be read. */
  async _readCurrent(thermostat) {
    const device = this._getNativeDevice(thermostat.token);
    if (!device) return null;
    try {
      return await Promise.race([
        device.readConfig(),
        sleep(READ_CONFIG_TIMEOUT_MS).then(() => { throw new Error('timeout'); }),
      ]);
    } catch (err) {
      this.error(`[${thermostat.name}] could not read settings:`, err.message);
      return null;
    }
  }

  /** Thermostat list for the settings page (without the Zigbee token). */
  async getThermostats() {
    const applied = this.homey.settings.get(APPLIED_KEY) || {};
    const thermostats = await this._findThermostats();
    return Promise.all(thermostats.map(async ({ token, ...thermostat }) => {
      const device = this._getNativeDevice(token);
      const native = Boolean(device);
      const current = native ? await this._readCurrent({ token, name: thermostat.name }) : null;
      const item = {
        ...thermostat,
        timeSync: device && typeof device.getStoreValue === 'function' ? device.getStoreValue('time_sync') || null : null,
        windowOpen: device ? device.getCapabilityValue('tpwgzba_window_open') : null,
        windowState: device && typeof device.getStoreValue === 'function' ? device.getStoreValue('window_state') || null : null,
        windowEnd: device && typeof device.getStoreValue === 'function' ? device.getStoreValue('window_end') || null : null,
        windowReadable: device ? device.windowReadable === true : null,
        antiStuck: device ? await device.readAntiStuck() : null,
        firmware: (current && current.firmware) || thermostat.firmware,
        native,
        current,
        applied: applied[thermostat.id] || null,
      };
      return { ...item, ...this.firmware.describe(item) };
    }));
  }

  /* ---------------------------------------------------------------- *
   * Writing settings
   * ---------------------------------------------------------------- */

  /**
   * Write one or more settings to a thermostat that is paired with this app.
   * @param {string} deviceId Homey device id of the thermostat
   * @param {object} values e.g. { radar_detection: true, radar_sensitivity: 'high' }
   */
  async applySettings(deviceId, values) {
    if (!values || typeof values !== 'object') throw new Error('Missing settings');
    const keys = Object.keys(values).filter(key => values[key] !== undefined && values[key] !== null && values[key] !== '');
    if (!keys.length) throw new Error('No settings given');

    // One thermostat at a time.
    const run = this._queue.then(async () => {
      const { device, thermostat } = await this._resolveNative(deviceId);
      return this._applyNative(device, thermostat, keys, values);
    });
    this._queue = run.catch(() => {});
    return run;
  }

  /**
   * Thermostat paired with this app: confirmed writes through the driver,
   * followed by reading the values back from the device.
   */
  async _applyNative(device, thermostat, keys, values) {
    const wanted = {};
    for (const key of keys) wanted[key] = values[key];

    await device.writeConfig(wanted);
    const current = await this._readCurrent(thermostat);
    // Keep the device's own settings page in Homey in step.
    device.syncSettings().catch(err => this.error(`[${thermostat.name}] settings sync failed:`, err.message));

    let delivery = 'unknown';
    if (current) {
      const same = (a, b) => (typeof a === 'number' && typeof b === 'number' ? Math.abs(a - b) < 0.005 : a === b);
      delivery = keys.every(key => same(current[key], wanted[key])) ? 'confirmed' : 'mismatch';
    }
    this.log(`[${thermostat.name}] wrote ${JSON.stringify(wanted)} delivery=${delivery} current=${JSON.stringify(current)}`);
    this._storeApplied(thermostat.id, wanted, delivery);

    return {
      id: thermostat.id, name: thermostat.name, written: wanted, delivery, current,
    };
  }

  _storeApplied(deviceId, written, delivery) {
    const applied = this.homey.settings.get(APPLIED_KEY) || {};
    applied[deviceId] = {
      values: { ...(applied[deviceId] ? applied[deviceId].values : {}), ...written },
      delivery,
      at: new Date().toISOString(),
    };
    this.homey.settings.set(APPLIED_KEY, applied);
  }

  /* ---------------------------------------------------------------- *
   * Flow
   * ---------------------------------------------------------------- */

  _registerFlowCards() {
    const card = this.homey.flow.getActionCard('set_radar');

    card.registerArgumentAutocompleteListener('thermostat', async query => {
      const thermostats = await this._findThermostats();
      return thermostats
        .filter(item => this._getNativeDevice(item.token))
        .filter(item => item.name.toLowerCase().includes(String(query || '').toLowerCase()))
        .map(item => ({ id: item.id, name: item.name, description: item.zone || undefined }));
    });

    this.homey.flow.getConditionCard('tpwgzba_is_heating')
      .registerRunListener(async args => args.device.getCapabilityValue('tpwgzba_heating') === true);

    this.homey.flow.getConditionCard('tpwgzba_window_is_open')
      .registerRunListener(async args => args.device.getCapabilityValue('tpwgzba_window_open') === true);

    card.registerRunListener(async args => {
      const result = await this.applySettings(args.thermostat.id, {
        radar_detection: args.detection === 'on',
        radar_sensitivity: args.sensitivity,
        radar_do_not_disturb: args.do_not_disturb === 'on',
      });
      if (result.delivery === 'failed' || result.delivery === 'mismatch') throw new Error(this.homey.__('errors.not_delivered'));
      return true;
    });
  }

}

module.exports = SonoffApp;
