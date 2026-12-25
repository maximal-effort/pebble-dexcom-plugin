'use strict';

class ReachabilityGuard {
  constructor(opts) {
    opts = opts || {};
    this._contract = opts.contract;
    this._permissions = opts.permissionsPort !== undefined
      ? opts.permissionsPort
      : ((typeof Pebble !== 'undefined' && Pebble && Pebble.permissions) ? Pebble.permissions : null);
  }

  getActiveHost(region) {
    var normalized = this._contract.normalizeRegion(region);
    return this._contract.getHost(normalized);
  }

  checkActiveRegion(region) {
    var host = this.getActiveHost(region);
    var perms = this._permissions;
    if (!perms || typeof perms.query !== 'function') {
      return Promise.resolve({
        allowed: true,
        state: 'unknown',
        host: host,
        blocked: null
      });
    }

    return Promise.resolve().then(function () {
      return perms.query('Internet/' + host);
    }).then(function (state) {
      var normalizedState = typeof state === 'string' ? state.toLowerCase() : 'unknown';
      if (normalizedState === 'denied') {
        return {
          allowed: false,
          state: 'denied',
          host: host,
          blocked: { host: host, sure: true }
        };
      }
      // Never pre-block "prompt" so optional OUS/JP triggers Pebble's permission prompt on first fetch()
      return {
        allowed: true,
        state: normalizedState,
        host: host,
        blocked: null
      };
    }, function () {
      return {
        allowed: true,
        state: 'unknown',
        host: host,
        blocked: null
      };
    });
  }

  detectBlockedFailure(err) {
    return Boolean(err && typeof err === 'object' && err.name === 'NotAllowedError');
  }

  buildBlockedInfo(region, sure) {
    return {
      host: this.getActiveHost(region),
      sure: Boolean(sure)
    };
  }
}

module.exports = {
  ReachabilityGuard: ReachabilityGuard
};
