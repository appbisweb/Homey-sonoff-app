#!/usr/bin/env node
'use strict';

/**
 * Fetches the newest TP-WGZBA firmware from the public Zigbee OTA index
 * (Koenkk/zigbee-OTA), verifies its checksum and adds it to the driver so
 * Homey can install it. Afterwards run `homey app install`.
 *
 * usage: npm run firmware:update
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { fetchLatestOnline, MANUFACTURER_CODE, IMAGE_TYPE } = require('../lib/firmware');

const DRIVER_DIR = path.join(__dirname, '..', 'drivers', 'tp-wgzba');
const COMPOSE_FILE = path.join(DRIVER_DIR, 'driver.firmware.compose.json');
const INFO_FILE = path.join(__dirname, '..', 'lib', 'firmware-info.json');

(async () => {
  const compose = JSON.parse(fs.readFileSync(COMPOSE_FILE, 'utf8'));
  const known = Math.max(0, ...compose.updates.flatMap(update => update.files.map(file => file.fileVersion)));

  const latest = await fetchLatestOnline();
  if (!latest) throw new Error('No TP-WGZBA firmware found in the online index');
  console.log(`Online: ${latest.version} (file version ${latest.fileVersion}), in app: file version ${known}`);
  if (latest.fileVersion <= known) {
    console.log('The app already contains the newest published firmware.');
    return;
  }

  const response = await fetch(latest.url);
  if (!response.ok) throw new Error(`Download failed: HTTP ${response.status}`);
  const data = Buffer.from(await response.arrayBuffer());
  const sha512 = crypto.createHash('sha512').update(data).digest('hex');
  if (data.length !== latest.size || sha512 !== latest.sha512) {
    throw new Error('Downloaded file does not match size/checksum of the index');
  }

  // Zigbee OTA header: magic 0x0BEEF11E, then manufacturer code, image type and file version.
  if (data.readUInt32LE(0) !== 0x0BEEF11E
    || data.readUInt16LE(10) !== MANUFACTURER_CODE
    || data.readUInt16LE(12) !== IMAGE_TYPE
    || data.readUInt32LE(14) !== latest.fileVersion) {
    throw new Error('OTA header does not belong to a TP-WGZBA image of the announced version');
  }

  const name = path.basename(latest.fileName);
  fs.writeFileSync(path.join(DRIVER_DIR, 'assets', 'firmware', name), data);

  const notes = latest.releaseNotes || 'No release notes published.';
  compose.updates.unshift({
    changelog: { en: `Firmware ${latest.version}\n${notes}`, de: `Firmware ${latest.version}\n${notes}` },
    device: { manufacturerName: 'SONOFF', productId: ['TP-WGZBA'] },
    files: [{
      fileVersion: latest.fileVersion,
      imageType: IMAGE_TYPE,
      manufacturerCode: MANUFACTURER_CODE,
      size: data.length,
      name,
      integrity: `sha512:${sha512}`,
    }],
  });
  fs.writeFileSync(COMPOSE_FILE, `${JSON.stringify(compose, null, 2)}\n`);

  const info = JSON.parse(fs.readFileSync(INFO_FILE, 'utf8'));
  info[String(latest.fileVersion)] = { addedDate: new Date().toISOString().slice(0, 10), source: latest.url };
  fs.writeFileSync(INFO_FILE, `${JSON.stringify(info, null, 2)}\n`);

  console.log(`Added firmware ${latest.version} (${name}). Now run: homey app install`);
})().catch(err => {
  console.error(err.message || err);
  process.exit(1);
});
