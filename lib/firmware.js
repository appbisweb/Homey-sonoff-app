'use strict';

const INFO = require('./firmware-info.json');

// OTA identity of the TP-WGZBA (zigbee OTA header fields).
const MANUFACTURER_CODE = 0x1286;
const IMAGE_TYPE = 0x200E;

// Public index of Zigbee OTA images maintained by the Zigbee2MQTT project.
const ONLINE_INDEX_URL = 'https://raw.githubusercontent.com/Koenkk/zigbee-OTA/master/index.json';
const ONLINE_TIMEOUT_MS = 30000;

/** OTA file version 0x00001005 -> "1.0.5" */
function versionString(fileVersion) {
  return `${(fileVersion >> 12) & 0xF}.${(fileVersion >> 8) & 0xF}.${fileVersion & 0xFF}`;
}

/** "1.0.5" -> 0x1005; null if the string is not a version of this form */
function parseVersion(version) {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(String(version || '').trim());
  if (!match) return null;
  return (Number(match[1]) << 12) | (Number(match[2]) << 8) | Number(match[3]);
}

/** Zigbee date code "20261012" -> "2026-10-12" */
function formatDateCode(dateCode) {
  const match = /^(\d{4})(\d{2})(\d{2})/.exec(String(dateCode || ''));
  return match ? `${match[1]}-${match[2]}-${match[3]}` : null;
}

/**
 * Newest firmware shipped with this app, taken from the driver's
 * `firmwareUpdates` section of the app manifest.
 */
function getBundled(manifest, driverId) {
  const driver = ((manifest && manifest.drivers) || []).find(item => item.id === driverId);
  const updates = (driver && driver.firmwareUpdates && driver.firmwareUpdates.updates) || [];
  let best = null;
  for (const update of updates) {
    for (const file of update.files || []) {
      if (file.manufacturerCode !== MANUFACTURER_CODE || file.imageType !== IMAGE_TYPE) continue;
      if (!best || file.fileVersion > best.fileVersion) {
        best = {
          fileVersion: file.fileVersion,
          version: versionString(file.fileVersion),
          size: file.size,
          changelog: update.changelog || {},
          ...(INFO[String(file.fileVersion)] || {}),
        };
      }
    }
  }
  return best;
}

/** Pick the newest image for this device type from the public index. */
function pickLatest(index) {
  let best = null;
  for (const entry of Array.isArray(index) ? index : []) {
    if (entry.manufacturerCode !== MANUFACTURER_CODE || entry.imageType !== IMAGE_TYPE) continue;
    if (typeof entry.fileVersion !== 'number') continue;
    if (!best || entry.fileVersion > best.fileVersion) best = entry;
  }
  if (!best) return null;
  return {
    fileVersion: best.fileVersion,
    version: versionString(best.fileVersion),
    size: best.fileSize,
    fileName: best.fileName,
    url: best.url,
    sha512: best.sha512,
    releaseNotes: best.releaseNotes || null,
  };
}

async function fetchLatestOnline() {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ONLINE_TIMEOUT_MS);
  try {
    const response = await fetch(ONLINE_INDEX_URL, { signal: controller.signal });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return pickLatest(await response.json());
  } finally {
    clearTimeout(timer);
  }
}

module.exports = {
  MANUFACTURER_CODE,
  IMAGE_TYPE,
  ONLINE_INDEX_URL,
  versionString,
  parseVersion,
  formatDateCode,
  getBundled,
  pickLatest,
  fetchLatestOnline,
};
