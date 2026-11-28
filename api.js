'use strict';

module.exports = {

  async getThermostats({ homey }) {
    return homey.app.getThermostats();
  },

  async applySettings({ homey, params, body }) {
    return homey.app.applySettings(params.id, body);
  },

  async getFirmware({ homey }) {
    return homey.app.firmware.getOverview();
  },

  async checkFirmware({ homey }) {
    return homey.app.firmware.checkOnline();
  },

  async getFirmwareJobs({ homey }) {
    return homey.app.firmware.getJobs();
  },

  async installFirmware({ homey, params }) {
    return homey.app.firmware.install(params.id);
  },

};
