'use strict';

var VAULT_KEY = 'dexcom_vault_v1';
var VAULT_VERSION = 1;

class CredentialVault {
  constructor(opts) {
    opts = opts || {};
    this._secure = opts.secureStorage;
    this._contract = opts.contract;
    this._logger = opts.logger || null;
  }

  defaultRecord(accountEpoch) {
    var epoch = (typeof accountEpoch === 'number' && isFinite(accountEpoch) && accountEpoch >= 0)
      ? Math.floor(accountEpoch)
      : 0;
    return {
      version: VAULT_VERSION,
      accountEpoch: epoch,
      region: 'us',
      username: '',
      password: '',
      accountId: '',
      sessionId: '',
      authLock: false
    };
  }

  isConfigured(record) {
    return Boolean(
      record &&
      typeof record.username === 'string' && record.username.length > 0 &&
      typeof record.password === 'string' && record.password.length > 0
    );
  }

  _sanitize(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return this.defaultRecord(0);
    }
    var epoch = (typeof raw.accountEpoch === 'number' && isFinite(raw.accountEpoch) && raw.accountEpoch >= 0)
      ? Math.floor(raw.accountEpoch)
      : 0;
    return {
      version: VAULT_VERSION,
      accountEpoch: epoch,
      region: this._contract.normalizeRegion(raw.region),
      username: typeof raw.username === 'string' ? raw.username : '',
      password: typeof raw.password === 'string' ? raw.password : '',
      accountId: typeof raw.accountId === 'string' ? raw.accountId : '',
      sessionId: typeof raw.sessionId === 'string' ? raw.sessionId : '',
      authLock: Boolean(raw.authLock)
    };
  }

  readVault() {
    var self = this;
    if (!this._secure || typeof this._secure.getItem !== 'function') {
      return Promise.resolve(this.defaultRecord(0));
    }
    return Promise.resolve(this._secure.getItem(VAULT_KEY)).then(function (raw) {
      if (typeof raw !== 'string' || raw.length === 0) {
        return self.defaultRecord(0);
      }
      try {
        return self._sanitize(JSON.parse(raw));
      } catch (e) {
        if (self._logger) {
          self._logger.warn('CredentialVault: corrupted vault record, resetting');
        }
        return self.defaultRecord(0);
      }
    });
  }

  commitVault(record) {
    var sanitized = this._sanitize(record);
    if (!this._secure || typeof this._secure.setItem !== 'function') {
      return Promise.reject(new Error('Secure storage unavailable'));
    }
    return Promise.resolve(this._secure.setItem(VAULT_KEY, JSON.stringify(sanitized))).then(function () {
      return sanitized;
    });
  }

  commitVaultIfEpoch(record, expectedEpoch) {
    var self = this;
    var sanitized = this._sanitize(record);
    var epoch = (typeof expectedEpoch === 'number' && isFinite(expectedEpoch) && expectedEpoch >= 0)
      ? Math.floor(expectedEpoch)
      : 0;
    if (!this._secure ||
        typeof this._secure.getItem !== 'function' ||
        typeof this._secure.setItem !== 'function') {
      return Promise.reject(new Error('Secure storage unavailable'));
    }
    return this.readVault().then(function (current) {
      if (current.accountEpoch > epoch) {
        return { committed: false, record: current };
      }
      return Promise.resolve(self._secure.setItem(VAULT_KEY, JSON.stringify(sanitized))).then(function () {
        return { committed: true, record: sanitized };
      });
    });
  }

  clearVault(nextEpoch) {
    var cleared = this.defaultRecord(nextEpoch);
    if (!this._secure || typeof this._secure.setItem !== 'function') {
      return Promise.reject(new Error('Secure storage unavailable'));
    }
    return Promise.resolve(this._secure.setItem(VAULT_KEY, JSON.stringify(cleared))).then(function () {
      return cleared;
    });
  }
}

CredentialVault.VAULT_KEY = VAULT_KEY;

module.exports = {
  CredentialVault: CredentialVault,
  VAULT_KEY: VAULT_KEY
};
