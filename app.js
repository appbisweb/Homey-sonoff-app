'use strict';

const Homey = require('homey');
const { HomeyAPI } = require('homey-api');
const {
  MODEL_ID, ENDPOINT_ID, CLUSTER_ID, SETTINGS, buildWriteFrame,
} = require('./lib/tpwgzba');

const APPLIED_KEY = 'applied';
const FRAME_GAP_MS = 400;
const DELIVERY_CHECK_DELAY_MS = 1500;

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

class ZonoffApp extends Homey.App {

  async onInit() {
    this._sequence = Math.floor(Math.random() * 256);
    this._queue = Promise.resolve();

    this._registerFlowCards();
    this.log('Zonoff Thermostat app started');
  }

  /* ---------------------------------------------------------------- *
   * Homey Web API (used to find the already paired thermostats)
   * ---------------------------------------------------------------- */

  async _getApi() {
    if (!this._apiPromise) {
      this._apiPromise = HomeyAPI.createAppAPI({ homey: this.homey }).catch(err => {
        this._apiPromise = null;
        throw err;
      });
    }
    return this._apiPromise;
  }

  /**
   * All TP-WGZBA thermostats known to this Homey, regardless of which
   * driver they were paired with (e.g. the generic Zigbee driver).
   */
  async _findThermostats() {
    const api = await this._getApi();
    const [devices, zones] = await Promise.all([
      api.devices.getDevices(),
      api.zones.getZones().catch(() => ({})),
    ]);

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

  /** Thermostat list for the settings page (without the Zigbee token). */
  async getThermostats() {
    const applied = this.homey.settings.get(APPLIED_KEY) || {};
    const thermostats = await this._findThermostats();
    return thermostats.map(({ token, ...thermostat }) => ({
      ...thermostat,
      applied: applied[thermostat.id] || null,
    }));
  }

  /* ---------------------------------------------------------------- *
   * Zigbee
   * ---------------------------------------------------------------- */

  /**
   * Send a raw ZCL frame to a Zigbee node identified by its Homey token.
   *
   * The thermostats stay paired with Homey's generic Zigbee driver, so there
   * is no ZigBeeNode instance for them in this app. The frame is handed to
   * Homey through the same channel ZigBeeNode#sendFrame uses internally.
   * Responses of the device are not routed back to this app.
   */
  async _sendFrame(token, frame) {
    const client = this.homey.zigbee.__client;
    if (!client || typeof client.emit !== 'function') {
      throw new Error('Zigbee interface of this Homey version is not accessible');
    }
    return client.emit('sendFrame', {
      token,
      endpointId: ENDPOINT_ID,
      clusterId: CLUSTER_ID,
      frame,
    });
  }

  async _getNodeStats(ieeeAddress) {
    try {
      const api = await this._getApi();
      const state = await api.zigbee.getState();
      const node = state && state.nodes && state.nodes[ieeeAddress];
      if (!node) return null;
      return { ...node.stats, lastSeen: node.lastSeen };
    } catch (err) {
      this.error('Could not read Zigbee statistics:', err.message);
      return null;
    }
  }

  /**
   * Write one or more settings to a thermostat.
   * @param {string} deviceId Homey device id of the thermostat
   * @param {object} values e.g. { radar_detection: true, radar_sensitivity: 'high' }
   */
  async applySettings(deviceId, values) {
    if (!values || typeof values !== 'object') throw new Error('Missing settings');
    const keys = Object.keys(values).filter(key => values[key] !== undefined && values[key] !== null && values[key] !== '');
    if (!keys.length) throw new Error('No settings given');

    // Validate everything before the first frame is sent.
    for (const key of keys) {
      if (!SETTINGS[key]) throw new Error(`Unknown setting: ${key}`);
      buildWriteFrame(0, key, values[key]);
    }

    // Serialize all writes, one frame at a time.
    const run = this._queue.then(() => this._applySettings(deviceId, keys, values));
    this._queue = run.catch(() => {});
    return run;
  }

  async _applySettings(deviceId, keys, values) {
    const thermostat = (await this._findThermostats()).find(item => item.id === deviceId);
    if (!thermostat) throw new Error('Thermostat not found');

    const before = await this._getNodeStats(thermostat.ieeeAddress);

    const written = {};
    for (const key of keys) {
      this._sequence = (this._sequence + 1) & 0xFF;
      const frame = buildWriteFrame(this._sequence, key, values[key]);
      this.log(`[${thermostat.name}] write ${key}=${JSON.stringify(values[key])} frame=${frame.toString('hex')}`);
      await this._sendFrame(thermostat.token, frame);
      written[key] = values[key];
      await sleep(FRAME_GAP_MS);
    }

    await sleep(DELIVERY_CHECK_DELAY_MS);
    const after = await this._getNodeStats(thermostat.ieeeAddress);

    // The device's answer cannot be read by this app. What can be observed is
    // whether Homey got the frames acknowledged and heard from the device.
    let delivery = 'unknown';
    if (before && after) {
      const acked = after.txSuccess - before.txSuccess;
      const failed = after.txError - before.txError;
      const answered = after.rx - before.rx;
      if (acked >= keys.length && answered >= 1) delivery = 'acknowledged';
      else if (failed > 0 || acked < keys.length) delivery = 'failed';
      this.log(`[${thermostat.name}] delivery=${delivery} acked=${acked} failed=${failed} answered=${answered}`);
    }

    const applied = this.homey.settings.get(APPLIED_KEY) || {};
    applied[deviceId] = {
      values: { ...(applied[deviceId] ? applied[deviceId].values : {}), ...written },
      delivery,
      at: new Date().toISOString(),
    };
    this.homey.settings.set(APPLIED_KEY, applied);

    return {
      id: deviceId, name: thermostat.name, written, delivery,
    };
  }

  /* ---------------------------------------------------------------- *
   * Flow
   * ---------------------------------------------------------------- */

  _registerFlowCards() {
    const card = this.homey.flow.getActionCard('set_radar');

    card.registerArgumentAutocompleteListener('thermostat', async query => {
      const thermostats = await this._findThermostats();
      return thermostats
        .filter(item => item.name.toLowerCase().includes(String(query || '').toLowerCase()))
        .map(item => ({ id: item.id, name: item.name, description: item.zone || undefined }));
    });

    card.registerRunListener(async args => {
      const result = await this.applySettings(args.thermostat.id, {
        radar_detection: args.detection === 'on',
        radar_sensitivity: args.sensitivity,
        radar_do_not_disturb: args.do_not_disturb === 'on',
      });
      if (result.delivery === 'failed') throw new Error(this.homey.__('errors.not_delivered'));
      return true;
    });
  }

}

module.exports = ZonoffApp;
