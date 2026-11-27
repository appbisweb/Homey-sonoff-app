'use strict';

module.exports = {

  async getThermostats({ homey }) {
    return homey.app.getThermostats();
  },

  async applySettings({ homey, params, body }) {
    return homey.app.applySettings(params.id, body);
  },

};
