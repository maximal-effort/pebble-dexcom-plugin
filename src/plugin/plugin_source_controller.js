'use strict';

var SecretRedactor = require('./secret_redactor').SecretRedactor;

class PluginSourceController {
  constructor(opts) {
    opts = opts || {};
    this._sync = opts.sync;
    this._presenter = opts.presenter;
    this._clock = opts.clock || { now: function () { return Date.now(); } };
    this._redactor = opts.redactor || new SecretRedactor();
    this._logger = opts.logger || null;
  }

  handleSource(request, respond) {
    var self = this;
    try {
      if (!request || request.category !== 'health' || request.item !== 'glucose') {
        respond.error('INVALID_REQUEST', 'Unknown source.');
        return Promise.resolve();
      }
      if (request.properties !== undefined && request.properties !== null && !Array.isArray(request.properties)) {
        respond.error('INVALID_REQUEST', 'properties must be an array.');
        return Promise.resolve();
      }
      var requestedProps = Array.isArray(request.properties) ? request.properties : null;
      var needsFullHistory = Boolean(requestedProps && requestedProps.indexOf('history') !== -1);

      return Promise.resolve(this._sync.getSnapshot({
        needsFullHistory: needsFullHistory,
        allowNetwork: true
      })).then(function (snapshot) {
        var envelope = self._presenter.toEnvelope(snapshot, requestedProps, self._clock.now());
        respond.data(envelope);
      }).catch(function (err) {
        var safeErr = self._redactor.scrubError(err);
        if (self._logger) {
          self._logger.error('Source handler error:', safeErr);
        }
        respond.error('PLUGIN_UNAVAILABLE', 'Unable to read Dexcom glucose data.');
      });
    } catch (syncErr) {
      var safeSyncErr = this._redactor.scrubError(syncErr);
      if (self._logger) {
        self._logger.error('Source handler error:', safeSyncErr);
      }
      respond.error('PLUGIN_UNAVAILABLE', 'Unable to read Dexcom glucose data.');
      return Promise.resolve();
    }
  }
}

module.exports = {
  PluginSourceController: PluginSourceController
};
