'use strict';

const {
  getBundled, parseVersion, fetchLatestOnline, formatDateCode,
} = require('./firmware');

const ONLINE_KEY = 'firmware_online';
// Homey API key with the "homey.device" scope. The app's own API session may
// read the firmware state but not start an update, so starting needs this key.
const API_KEY = 'api_key';
const REQUEST_TIMEOUT_MS = 120000;
const ONLINE_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
const ONLINE_FIRST_CHECK_DELAY_MS = 60 * 1000;

// Observed with Homey 13.5.5: the transfer starts up to a few minutes after the
// request (the device polls for it), takes 6-15 minutes, and Homey needs up to
// several more minutes until the device is back and the update is finalized.
const START_TIMEOUT_MS = 15 * 60 * 1000;
const STALL_TIMEOUT_MS = 10 * 60 * 1000;
const FINALIZE_TIMEOUT_MS = 20 * 60 * 1000;
const POLL_MS = 10 * 1000;

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/**
 * Firmware information and installation for thermostats paired with this
 * app's driver. Installing uses Homey's own Zigbee OTA (Web API
 * /manager/devices/device/:id/firmware), which serves the image shipped in
 * drivers/tp-wgzba/driver.firmware.compose.json. Homey handles one Zigbee
 * firmware update at a time, so installs are queued.
 */
class FirmwareManager {

  constructor(app, driverId) {
    this.app = app;
    this.homey = app.homey;
    this.driverId = driverId;
    this.jobs = {}; // device id -> job
    this.queue = [];
    this.running = false;
  }

  start() {
    this.homey.setTimeout(() => this.checkOnline().catch(() => {}), ONLINE_FIRST_CHECK_DELAY_MS);
    this.homey.setInterval(() => this.checkOnline().catch(() => {}), ONLINE_CHECK_INTERVAL_MS);
  }

  get canInstall() {
    return Boolean(this.homey.settings.get(API_KEY));
  }

  get bundled() {
    return getBundled(this.homey.manifest, this.driverId);
  }

  _localized(text) {
    if (!text || typeof text !== 'object') return text || null;
    return text[this.homey.i18n.getLanguage()] || text.en || Object.values(text)[0] || null;
  }

  /** Look up the newest published firmware in the public Zigbee OTA index. */
  async checkOnline() {
    const previous = this.homey.settings.get(ONLINE_KEY) || {};
    const result = { checkedAt: new Date().toISOString(), latest: previous.latest || null, error: null };
    try {
      result.latest = await fetchLatestOnline();
    } catch (err) {
      result.error = err.message || String(err);
      this.app.error('Online firmware check failed:', result.error);
    }

    const { bundled } = this;
    const newer = Boolean(result.latest && bundled && result.latest.fileVersion > bundled.fileVersion);
    result.notifiedVersion = previous.notifiedVersion || null;
    if (newer && result.notifiedVersion !== result.latest.fileVersion) {
      result.notifiedVersion = result.latest.fileVersion;
      await this.homey.notifications.createNotification({
        excerpt: this.homey.__('notifications.firmware_published', { version: result.latest.version }),
      }).catch(err => this.app.error('Could not create notification:', err.message));
    }
    this.homey.settings.set(ONLINE_KEY, result);
    return this.getOverview();
  }

  /** Firmware shipped with the app and the result of the last online check. */
  getOverview() {
    const { bundled } = this;
    const online = this.homey.settings.get(ONLINE_KEY) || null;
    return {
      canInstall: this.canInstall,
      bundled: bundled ? {
        version: bundled.version,
        size: bundled.size,
        buildDate: bundled.buildDate || null,
        publishedDate: bundled.publishedDate || null,
        source: bundled.source || null,
        changelog: this._localized(bundled.changelog),
      } : null,
      online: online ? {
        checkedAt: online.checkedAt,
        error: online.error,
        latest: online.latest ? { version: online.latest.version, releaseNotes: online.latest.releaseNotes } : null,
        newerThanBundled: Boolean(online.latest && bundled && online.latest.fileVersion > bundled.fileVersion),
      } : null,
    };
  }

  /** Firmware fields for one thermostat of the settings page list. */
  describe(thermostat) {
    const { bundled } = this;
    const installed = parseVersion(thermostat.firmware);
    return {
      firmwareDate: formatDateCode(thermostat.current && thermostat.current.firmware_date_code),
      updateAvailable: Boolean(thermostat.native && bundled && installed !== null && installed < bundled.fileVersion),
      updateVersion: bundled ? bundled.version : null,
      canInstall: this.canInstall,
      update: this._publicJob(this.jobs[thermostat.id]),
    };
  }

  _publicJob(job) {
    if (!job) return null;
    const { token, ...rest } = job;
    return rest;
  }

  getJobs() {
    const jobs = {};
    for (const [id, job] of Object.entries(this.jobs)) jobs[id] = this._publicJob(job);
    return jobs;
  }

  /** Queue the installation of the bundled firmware on one thermostat. */
  async install(deviceId) {
    const thermostat = (await this.app._findThermostats()).find(item => item.id === deviceId);
    if (!thermostat) throw new Error('Thermostat not found');
    if (!this.app._getNativeDevice(thermostat.token)) throw new Error(this.homey.__('errors.firmware_not_native'));
    if (!this.canInstall) throw new Error(this.homey.__('errors.firmware_no_key'));

    const active = this.jobs[deviceId];
    if (active && ['queued', 'starting', 'installing', 'finishing'].includes(active.state)) return this._publicJob(active);

    const job = {
      id: deviceId, name: thermostat.name, token: thermostat.token, state: 'queued', progress: null, error: null,
      version: this.bundled ? this.bundled.version : null, queuedAt: new Date().toISOString(), finishedAt: null,
    };
    this.jobs[deviceId] = job;
    this.queue.push(job);
    this._drain().catch(err => this.app.error('Firmware queue failed:', err));
    return this._publicJob(job);
  }

  async _drain() {
    if (this.running) return;
    this.running = true;
    try {
      while (this.queue.length) {
        const job = this.queue.shift();
        try {
          await this._run(job);
          job.state = 'done';
        } catch (err) {
          job.state = 'failed';
          job.error = err.message || String(err);
          this.app.error(`[${job.name}] firmware update failed:`, job.error);
        }
        job.progress = null;
        job.finishedAt = new Date().toISOString();
        this.app.log(`[${job.name}] firmware update ${job.state}`);
      }
    } finally {
      this.running = false;
    }
  }

  /** Call Homey's firmware API for a device with the stored API key. */
  async _firmwareCall(deviceId, method, path, body) {
    const key = this.homey.settings.get(API_KEY);
    if (!key) throw new Error(this.homey.__('errors.firmware_no_key'));

    const baseUrl = await this.homey.api.getLocalUrl();
    const response = await fetch(`${baseUrl}/api/manager/devices/device/${deviceId}/firmware${path}`, {
      method,
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: method === 'GET' ? undefined : JSON.stringify(body || {}),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const text = await response.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch (err) {
      data = null;
    }
    if (!response.ok) {
      throw new Error((data && (data.error_description || data.error || data.message)) || `HTTP ${response.status}`);
    }
    return data;
  }

  async _run(job) {
    const api = await this.app._getApi();
    let lastEventAt = Date.now();
    let transferDone = false;
    let sawProgress = false;

    const subscription = await api.subscribe(`homey:device:${job.id}`, {
      onEvent: (event, data) => {
        if (event !== 'firmware-update-state' || !data) return;
        lastEventAt = Date.now();
        if (typeof data.progress === 'number') {
          sawProgress = true;
          job.state = 'installing';
          job.progress = data.progress;
        } else if (sawProgress) {
          transferDone = true;
        }
      },
    });

    try {
      job.state = 'starting';
      const check = await this._firmwareCall(job.id, 'POST', '/check');
      if (!check || !check.availableVersion) throw new Error(this.homey.__('errors.firmware_none'));
      this.app.log(`[${job.name}] starting firmware update ${check.currentVersion} -> ${check.availableVersion}`);
      await this._firmwareCall(job.id, 'POST', '/start', {});

      // Transfer
      const startedAt = Date.now();
      while (!transferDone) {
        await sleep(2000);
        if (!sawProgress && Date.now() - startedAt > START_TIMEOUT_MS) {
          await this._firmwareCall(job.id, 'POST', '/abort', {}).catch(() => {});
          throw new Error(this.homey.__('errors.firmware_not_started'));
        }
        if (sawProgress && Date.now() - lastEventAt > STALL_TIMEOUT_MS) {
          throw new Error(this.homey.__('errors.firmware_stalled', { progress: job.progress }));
        }
      }

      // Homey reports "being installed" until the device has restarted and rejoined.
      job.state = 'finishing';
      job.progress = 100;
      const finalizeUntil = Date.now() + FINALIZE_TIMEOUT_MS;
      let finalized = false;
      while (!finalized && Date.now() < finalizeUntil) {
        await sleep(POLL_MS);
        finalized = await this._firmwareCall(job.id, 'POST', '/check').then(() => true, () => false);
      }

      // The version the device itself reports decides whether the update worked.
      const device = this.app._getNativeDevice(job.token);
      const config = device ? await device.readConfig().catch(() => ({})) : {};
      job.installed = config.firmware || null;
      if (job.installed !== job.version) {
        throw new Error(this.homey.__('errors.firmware_version', { installed: job.installed || '?', expected: job.version }));
      }
    } finally {
      subscription.unsubscribe();
    }
  }

}

module.exports = FirmwareManager;
