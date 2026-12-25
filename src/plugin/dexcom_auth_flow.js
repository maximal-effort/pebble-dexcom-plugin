'use strict';

var DEFAULT_BUDGET_MS = 12000;
var MIN_STEP_MS = 200;

class DexcomAuthFlow {
  constructor(opts) {
    opts = opts || {};
    this._client = opts.client;
    this._clock = opts.clock || { now: function () { return Date.now(); } };
  }

  _hasRemainingBudget(deadlineMs) {
    return (deadlineMs - this._clock.now()) >= MIN_STEP_MS;
  }

  _budgetExceededResult() {
    return {
      ok: false,
      accountId: '',
      sessionId: '',
      tokensChanged: false,
      compatible: true,
      isAuthFailure: false,
      fault: {
        kind: 'network_error',
        code: 'budget_exceeded',
        isAuthFailure: false,
        isPasswordOnly: false,
        isAccountStale: false,
        isSessionFault: false,
        isLockout: false,
        isApiIncompatible: false,
        isTransient: true
      }
    };
  }

  authenticateFresh(region, username, password, budgetMs) {
    var self = this;
    var deadlineMs = this._clock.now() + (budgetMs === undefined ? DEFAULT_BUDGET_MS : budgetMs);
    if (!this._hasRemainingBudget(deadlineMs)) {
      return Promise.resolve(this._budgetExceededResult());
    }

    return this._client.authenticateAccount(region, username, password).then(function (accRes) {
      if (!accRes.ok) {
        return {
          ok: false,
          accountId: '',
          sessionId: '',
          tokensChanged: false,
          compatible: accRes.compatible,
          isAuthFailure: accRes.isAuthFailure,
          fault: accRes.fault
        };
      }
      if (!self._hasRemainingBudget(deadlineMs)) {
        return self._budgetExceededResult();
      }
      return self._client.loginByAccountId(region, accRes.accountId, password).then(function (sessRes) {
        if (!sessRes.ok) {
          return {
            ok: false,
            accountId: accRes.accountId,
            sessionId: '',
            tokensChanged: false,
            compatible: sessRes.compatible,
            isAuthFailure: sessRes.isAuthFailure,
            fault: sessRes.fault
          };
        }
        return {
          ok: true,
          accountId: accRes.accountId,
          sessionId: sessRes.sessionId,
          tokensChanged: true,
          compatible: true,
          isAuthFailure: false,
          fault: null
        };
      });
    });
  }

  ensureSession(vault, budgetMs, options) {
    var self = this;
    options = options || {};
    var forceRefresh = Boolean(options.forceRefresh);
    var deadlineMs = this._clock.now() + (budgetMs === undefined ? DEFAULT_BUDGET_MS : budgetMs);

    if (!forceRefresh && vault && typeof vault.sessionId === 'string' && vault.sessionId.length > 0) {
      return Promise.resolve({
        ok: true,
        accountId: vault.accountId || '',
        sessionId: vault.sessionId,
        tokensChanged: false,
        compatible: true,
        isAuthFailure: false,
        fault: null
      });
    }

    if (vault && typeof vault.accountId === 'string' && vault.accountId.length > 0) {
      if (!this._hasRemainingBudget(deadlineMs)) {
        return Promise.resolve(this._budgetExceededResult());
      }
      return this._client.loginByAccountId(vault.region, vault.accountId, vault.password).then(function (sessRes) {
        if (sessRes.ok) {
          return {
            ok: true,
            accountId: vault.accountId,
            sessionId: sessRes.sessionId,
            tokensChanged: true,
            compatible: true,
            isAuthFailure: false,
            fault: null
          };
        }

        // ZERO_UUID (isAuthFailure + isPasswordOnly) or any password-only fault must NEVER
        // fall back to AuthenticatePublisherAccount (prevents double-auth lockout amplification).
        if (sessRes.fault && sessRes.fault.isAccountStale && !sessRes.fault.isPasswordOnly) {
          var remaining = deadlineMs - self._clock.now();
          if (remaining < MIN_STEP_MS) {
            return self._budgetExceededResult();
          }
          return self.authenticateFresh(vault.region, vault.username, vault.password, remaining);
        }

        return {
          ok: false,
          accountId: vault.accountId,
          sessionId: '',
          tokensChanged: false,
          compatible: sessRes.compatible,
          isAuthFailure: sessRes.isAuthFailure,
          fault: sessRes.fault
        };
      });
    }

    return this.authenticateFresh(vault.region, vault.username, vault.password, deadlineMs - this._clock.now());
  }
}

module.exports = {
  DexcomAuthFlow: DexcomAuthFlow
};
