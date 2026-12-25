'use strict';

var SecretRedactor = require('./secret_redactor').SecretRedactor;

function isPlainObject(val) {
  return Boolean(val && typeof val === 'object' && !Array.isArray(val));
}

class PluginActionController {
  constructor(opts) {
    opts = opts || {};
    this._sync = opts.sync;
    this._redactor = opts.redactor || new SecretRedactor();
    this._logger = opts.logger || null;
  }

  handleAction(request, respond) {
    var self = this;
    try {
      if (!isPlainObject(request) || request.action !== 'refresh') {
        respond.error('INVALID_ACTION', 'Unsupported action.');
        return Promise.resolve();
      }

      if (request.args !== undefined && request.args !== null) {
        if (!isPlainObject(request.args) || Object.keys(request.args).length > 0) {
          respond.error('INVALID_ARGS', 'Action refresh accepts no arguments.');
          return Promise.resolve();
        }
      }

      return Promise.resolve(this._sync.refresh({ fromConfig: false })).then(function (result) {
        respond.ok({
          text: 'Synced.',
          refreshed: (result && result.changed) ? ['health/glucose'] : []
        });
      }).catch(function (err) {
        var safeErr = self._redactor.scrubError(err);
        if (self._logger) {
          self._logger.error('Action handler error:', safeErr);
        }
        respond.error('PLUGIN_UNAVAILABLE', 'Unable to sync Dexcom readings.');
      });
    } catch (syncErr) {
      var safeSyncErr = this._redactor.scrubError(syncErr);
      if (this._logger) {
        this._logger.error('Action handler error:', safeSyncErr);
      }
      respond.error('PLUGIN_UNAVAILABLE', 'Unable to sync Dexcom readings.');
      return Promise.resolve();
    }
  }
}

module.exports = {
  PluginActionController: PluginActionController
};
