'use strict';

var SecretRedactor = require('./secret_redactor').SecretRedactor;
var LOCKOUT_COOLDOWN_MS = require('./sync_telemetry_store').LOCKOUT_COOLDOWN_MS;

var MAX_CREDENTIAL_LEN = 256;
var CTRL_CHAR_PATTERN = /[\x00-\x1f\x7f]/;

var ALLOWED_MESSAGE_TYPES = Object.freeze({
  status: true,
  reach: true,
  connect: true,
  disconnect: true,
  refresh: true,
  check_api_health: true
});

var ALLOWED_TYPE_ONLY_KEYS = Object.freeze({
  type: true
});

var ALLOWED_CONNECT_KEYS = Object.freeze({
  type: true,
  region: true,
  username: true,
  password: true
});

var ALLOWED_REGION_ONLY_KEYS = Object.freeze({
  type: true,
  region: true
});

function formatSyncMessage(res) {
  if (!res || !res.code) {
    return '';
  }
  switch (res.code) {
    case 'connected':
      return 'Connected to Dexcom Share.';
    case 'disconnected':
      return 'Disconnected from Dexcom Share.';
    case 'lockout_active':
      return 'Dexcom login temporarily locked after too many attempts. Wait ' + res.lockoutRemainingSec + 's before trying again.';
    case 'lockout_triggered':
      return 'Dexcom temporarily locked login after too many attempts. Wait ' + Math.round(LOCKOUT_COOLDOWN_MS / 60000) + ' minutes before trying again.';
    case 'permission_denied':
      return 'Permission to connect to ' + res.host + ' is turned off.';
    case 'permission_blocked':
      return 'Permission to connect to ' + res.host + ' was blocked.';
    case 'api_incompatible':
      return 'Dexcom service returned an unexpected response. Check for a plugin update.';
    case 'auth_failed':
      return 'Invalid Dexcom Share username, password, or region.';
    case 'network_error':
      return 'Could not reach Dexcom Share. Check your internet connection and try again.';
    case 'refresh_cooldown':
      return 'Wait ' + res.cooldownRemainingSec + 's before refreshing again.';
    case 'probe_cooldown':
      return 'Wait ' + res.cooldownRemainingSec + 's before checking the connection again.';
    case 'probe_ok':
      return 'Dexcom service OK.';
    case 'probe_transient':
      return 'Dexcom returned a temporary network or gateway response.';
    case 'probe_drift':
      return 'Dexcom service changed. Check for a plugin update.';
    case 'probe_network_error':
      return 'Could not reach Dexcom to check the connection.';
    default:
      return '';
  }
}

function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function isPlainObject(val) {
  return Boolean(val && typeof val === 'object' && !Array.isArray(val));
}

function hasOnlyAllowedKeys(obj, allowlist) {
  var keys = Object.keys(obj);
  for (var i = 0; i < keys.length; i++) {
    if (!hasOwn(allowlist, keys[i])) {
      return false;
    }
  }
  return true;
}

class PluginConfigController {
  constructor(opts) {
    opts = opts || {};
    this._sync = opts.sync;
    this._presenter = opts.presenter;
    this._reach = opts.reach;
    this._host = opts.host || { refreshSources: function () {} };
    this._contract = opts.contract;
    this._clock = opts.clock || { now: function () { return Date.now(); } };
    this._redactor = opts.redactor || new SecretRedactor();
    this._logger = opts.logger || null;
  }

  _notifySources() {
    if (this._host && typeof this._host.refreshSources === 'function') {
      try {
        this._host.refreshSources(['health/glucose']);
      } catch (e) {
        if (this._logger) {
          this._logger.warn('refreshSources failed:', e);
        }
      }
    }
  }

  _buildStateReply(ok, snapshot, blocked, extra) {
    var nowMs = this._clock.now();
    var state = snapshot ? this._presenter.toConfigState(snapshot, nowMs) : null;
    var reply = {
      ok: Boolean(ok),
      state: state,
      blocked: blocked !== undefined ? blocked : (snapshot ? snapshot.blocked : null)
    };
    if (extra && typeof extra === 'object') {
      var keys = Object.keys(extra);
      for (var i = 0; i < keys.length; i++) {
        if (extra[keys[i]] !== undefined) {
          reply[keys[i]] = extra[keys[i]];
        }
      }
    }
    return reply;
  }

  _currentStateAndBlocked(regionOverride) {
    var self = this;
    return this._sync.getSnapshot({ allowNetwork: false }).then(function (snapshot) {
      var hasOverride = Boolean(regionOverride && self._contract && self._contract.isValidRegion(regionOverride));
      var targetRegion = hasOverride ? regionOverride : snapshot.region;
      var sameAsActive = targetRegion === snapshot.region;
      return self._reach.checkActiveRegion(targetRegion).then(function (reachStatus) {
        return {
          snapshot: snapshot,
          blocked: reachStatus.blocked || (sameAsActive ? snapshot.blocked : null) || null
        };
      });
    });
  }

  _failWithState(respond, errorMessage, secrets, extra) {
    var self = this;
    var safeMsg = secrets
      ? this._redactor.scrubText(errorMessage || 'Request failed.', secrets)
      : (errorMessage || 'Request failed.');
    return this._currentStateAndBlocked().then(function (cur) {
      if (cur.snapshot && (cur.snapshot.clearedPendingDisconnect || cur.snapshot.permissionTransition)) {
        self._notifySources();
      }
      respond(self._buildStateReply(false, cur.snapshot, cur.blocked, Object.assign({
        error: safeMsg
      }, extra || {})));
    }, function () {
      respond({
        ok: false,
        error: safeMsg,
        state: null,
        blocked: null
      });
    });
  }

  handleMessage(message, respond) {
    var self = this;
    var secretsForRedaction = null;

    try {
      if (!isPlainObject(message) ||
          typeof message.type !== 'string' ||
          !hasOwn(ALLOWED_MESSAGE_TYPES, message.type)) {
        return this._failWithState(respond, 'Unsupported configuration request.');
      }

      var type = message.type;

      if (type === 'status') {
        if (!hasOnlyAllowedKeys(message, ALLOWED_TYPE_ONLY_KEYS)) {
          return this._failWithState(respond, 'Unexpected arguments for status request.');
        }
        return this._currentStateAndBlocked().then(function (cur) {
          if (cur.snapshot && (cur.snapshot.clearedPendingDisconnect || cur.snapshot.permissionTransition)) {
            self._notifySources();
          }
          respond(self._buildStateReply(true, cur.snapshot, cur.blocked));
        }).catch(function (err) {
          return self._handleUnexpectedError(respond, err, secretsForRedaction);
        });
      }

      if (type === 'reach') {
        if (!hasOnlyAllowedKeys(message, ALLOWED_REGION_ONLY_KEYS)) {
          return this._failWithState(respond, 'Unexpected arguments for reachability check.');
        }
        if (message.region !== undefined && (!this._contract || !this._contract.isValidRegion(message.region))) {
          return this._failWithState(respond, 'Invalid Dexcom region.');
        }
        return this._currentStateAndBlocked(message.region).then(function (cur) {
          if (cur.snapshot && (cur.snapshot.clearedPendingDisconnect || cur.snapshot.permissionTransition)) {
            self._notifySources();
          }
          respond(self._buildStateReply(true, cur.snapshot, cur.blocked));
        }).catch(function (err) {
          return self._handleUnexpectedError(respond, err, secretsForRedaction);
        });
      }

      if (type === 'connect') {
        if (!hasOnlyAllowedKeys(message, ALLOWED_CONNECT_KEYS)) {
          return this._failWithState(respond, 'Unexpected fields in connect request.');
        }
        if (typeof message.username !== 'string' || typeof message.password !== 'string') {
          return this._failWithState(respond, 'Username and password must be strings.');
        }
        if (message.username.length > MAX_CREDENTIAL_LEN || message.password.length > MAX_CREDENTIAL_LEN) {
          return this._failWithState(respond, 'Username and password must be 256 characters or fewer.');
        }
        var username = message.username.trim();
        var password = message.password;
        secretsForRedaction = { username: username, password: password };

        if (username.length === 0 || password.length === 0) {
          return this._failWithState(respond, 'Enter your Dexcom Share username and password.');
        }
        if (CTRL_CHAR_PATTERN.test(username) || CTRL_CHAR_PATTERN.test(password)) {
          return this._failWithState(respond, 'Credentials contain invalid control characters.');
        }

        var region = message.region === undefined ? 'us' : message.region;
        if (!this._contract || !this._contract.isValidRegion(region)) {
          return this._failWithState(respond, 'Select a valid Dexcom region (US, Outside US, or Japan).');
        }

        return this._sync.connect(username, password, region).then(function (res) {
          if (res.ok) {
            self._notifySources();
            respond(self._buildStateReply(true, res.snapshot, res.blocked || null, {
              message: res.message || formatSyncMessage(res) || 'Connected to Dexcom Share.'
            }));
            return;
          }
          var connectErr = res.error
            ? self._redactor.scrubText(res.error, secretsForRedaction)
            : (formatSyncMessage(res) || 'Connection failed.');
          respond(self._buildStateReply(false, res.snapshot, res.blocked || null, {
            error: connectErr,
            probe: res.probe
          }));
        }).catch(function (err) {
          return self._handleUnexpectedError(respond, err, secretsForRedaction);
        });
      }

      if (type === 'disconnect') {
        if (!hasOnlyAllowedKeys(message, ALLOWED_TYPE_ONLY_KEYS)) {
          return this._failWithState(respond, 'Unexpected arguments for disconnect request.');
        }
        return this._sync.disconnect().then(function (res) {
          self._notifySources();
          respond(self._buildStateReply(true, res.snapshot, null, {
            message: res.message || formatSyncMessage(res) || 'Disconnected from Dexcom Share.'
          }));
        }).catch(function (err) {
          var safeErr = self._redactor.scrubError(err, secretsForRedaction);
          if (self._logger) {
            self._logger.error('Disconnect failed:', safeErr);
          }
          respond({
            ok: false,
            code: 'disconnect_pending',
            error: 'Could not clear saved credentials yet. Tap Disconnect again to retry.',
            state: null,
            blocked: null
          });
        });
      }

      if (type === 'refresh') {
        if (!hasOnlyAllowedKeys(message, ALLOWED_TYPE_ONLY_KEYS)) {
          return this._failWithState(respond, 'Unexpected arguments for refresh request.');
        }
        return this._sync.refresh({ fromConfig: true }).then(function (res) {
          if (res.throttled) {
            respond(self._buildStateReply(false, res.snapshot, (res.snapshot && res.snapshot.blocked) || null, {
              error: res.error || formatSyncMessage(res) || 'Please wait before refreshing again.'
            }));
            return;
          }
          var blocked = (res.snapshot && res.snapshot.blocked) || null;
          var status = res.snapshot ? res.snapshot.status : 'network_error';
          var isErrorStatus = (
            status === 'setup' ||
            status === 'auth_error' ||
            status === 'network_error' ||
            status === 'permission_denied' ||
            status === 'api_incompatible'
          );
          if (isErrorStatus) {
            if (res.changed) {
              self._notifySources();
            }
            var errReply = self._buildStateReply(false, res.snapshot, blocked);
            errReply.error = (errReply.state && errReply.state.statusLong) || 'Unable to sync Dexcom readings.';
            respond(errReply);
            return;
          }
          self._notifySources();
          respond(self._buildStateReply(true, res.snapshot, blocked, {
            message: res.changed ? 'Synced latest Dexcom readings.' : 'Dexcom readings are up to date.'
          }));
        }).catch(function (err) {
          return self._handleUnexpectedError(respond, err, secretsForRedaction);
        });
      }

      if (type === 'check_api_health') {
        if (!hasOnlyAllowedKeys(message, ALLOWED_REGION_ONLY_KEYS)) {
          return this._failWithState(respond, 'Unexpected arguments for connection check.');
        }
        if (message.region !== undefined && (!this._contract || !this._contract.isValidRegion(message.region))) {
          return this._failWithState(respond, 'Invalid Dexcom region.');
        }
        return this._sync.checkApiHealth(message.region).then(function (res) {
          if (res.ok) {
            if (res.changed) {
              self._notifySources();
            }
            respond(self._buildStateReply(true, res.snapshot, res.blocked || null, {
              message: res.message || formatSyncMessage(res),
              probe: res.probe
            }));
            return;
          }
          var probeErr = res.error
            ? self._redactor.scrubText(res.error)
            : (formatSyncMessage(res) || 'Connection check failed.');
          respond(self._buildStateReply(false, res.snapshot, res.blocked || null, {
            error: probeErr,
            code: res.code,
            probe: res.probe
          }));
        }).catch(function (err) {
          return self._handleUnexpectedError(respond, err, secretsForRedaction);
        });
      }

      return this._failWithState(respond, 'Unsupported configuration request.');
    } catch (syncErr) {
      return this._handleUnexpectedError(respond, syncErr, secretsForRedaction);
    }
  }

  _handleUnexpectedError(respond, err, secrets) {
    var safeErr = this._redactor.scrubError(err, secrets);
    if (this._logger) {
      this._logger.error('Config handler error:', safeErr);
    }
    return this._failWithState(respond, 'Unexpected error. Please try again.');
  }
}

PluginConfigController.MAX_CREDENTIAL_LEN = MAX_CREDENTIAL_LEN;

module.exports = {
  PluginConfigController: PluginConfigController,
  MAX_CREDENTIAL_LEN: MAX_CREDENTIAL_LEN
};
