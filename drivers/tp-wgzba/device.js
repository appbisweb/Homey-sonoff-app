'use strict';

const { ZigBeeDevice } = require('homey-zigbeedriver');
const { CLUSTER } = require('zigbee-clusters');

const SETPOINT_POLL_INTERVAL_MS = 5 * 60 * 1000;

/**
 * SONOFF Thermostat Core (TP-WGZBA) paired directly with this app.
 * Temperature and setpoint use the standard thermostat cluster (0x0201).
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
    }
  }

}

module.exports = TpWgzbaDevice;
