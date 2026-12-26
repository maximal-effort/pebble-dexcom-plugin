'use strict';

var secretRedactorMod = require('./secret_redactor');
var SecretRedactor = secretRedactorMod.SecretRedactor;
var maskUsername = secretRedactorMod.maskUsername;

var HANDLER_BUDGET_MS = 12000;
var FETCH_DEDUP_MS = 15000;
var ACTION_REFRESH_FLOOR_MS = 60000;
var CONFIG_REFRESH_FLOOR_MS = 5000;
var HEALTH_PROBE_COOLDOWN_MS = 15000;
var PERMISSION_DENIED_BACKOFF_MS = 300000;
var CACHE_FRESH_SEC = 300;
var MIN_STEP_BUDGET_MS = 200;

class GlucoseSyncService {
  constructor(opts) {
    opts = opts || {};
    this._vault = opts.vault;
    this._telemetry = opts.telemetry;
    this._authFlow = opts.authFlow;
    this._client = opts.client;
    this._cache = opts.cache;
    this._reach = opts.reach;
    this._clock = opts.clock || { now: function () { return Date.now(); } };
    this._logger = opts.logger || null;
    this._redactor = opts.redactor || new SecretRedactor();
    this._contract = opts.contract || null;
    this._mutexTail = Promise.resolve();
  }

  _enqueue(fn) {
    var run = this._mutexTail.then(fn, fn);
    this._mutexTail = run.then(function () {}, function () {});
    return run;
  }

  _ensureInitialized() {
    var self = this;
    var nowMs = this._clock.now();
    var tel = this._telemetry.load(nowMs);
    if (tel.initialized) {
      return Promise.resolve({ tel: tel, vaultRecord: null });
    }
    return this._vault.readVault().then(function (vaultRecord) {
      var curMs = self._clock.now();
      var latestTel = self._telemetry.load(curMs);
      // Enforce strict epoch monotonicity even when initialized === false so a killed
      // disconnect/connect can never downgrade accountEpoch and resurrect older credentials.
      if (latestTel.accountEpoch > vaultRecord.accountEpoch) {
        self._cache.clear(latestTel.accountEpoch);
        self._telemetry.resetForDisconnect(latestTel.accountEpoch, curMs, { initialized: false });
        return self._vault.clearVault(latestTel.accountEpoch).then(function () {
          var doneMs = self._clock.now();
          var cleanTel = self._telemetry.resetForDisconnect(latestTel.accountEpoch, doneMs, { initialized: true });
          return { tel: cleanTel, vaultRecord: null, clearedPendingDisconnect: true };
        });
      }
      if (latestTel.initialized && latestTel.accountEpoch >= vaultRecord.accountEpoch) {
        return { tel: latestTel, vaultRecord: null };
      }
      var configured = self._vault.isConfigured(vaultRecord);
      var hydrated = self._telemetry.hydrateFromVault(
        vaultRecord,
        configured,
        configured ? maskUsername(vaultRecord.username) : '',
        curMs
      );
      return { tel: hydrated, vaultRecord: vaultRecord };
    });
  }

  _isEpochCurrent(expectedEpoch) {
    var current = this._telemetry.load(this._clock.now());
    return Boolean(current.initialized && current.accountEpoch === expectedEpoch);
  }

  _commitVaultGuarded(record, expectedEpoch) {
    var self = this;
    if (!this._isEpochCurrent(expectedEpoch)) {
      return Promise.resolve({ applied: false });
    }
    var writePromise = typeof this._vault.commitVaultIfEpoch === 'function'
      ? this._vault.commitVaultIfEpoch(record, expectedEpoch)
      : this._vault.commitVault(record).then(function (saved) {
          return { committed: true, record: saved };
        });
    return writePromise.then(function (commitRes) {
      if (!self._isEpochCurrent(expectedEpoch)) {
        var latestTel = self._telemetry.load(self._clock.now());
        if (commitRes && commitRes.committed && !latestTel.configured) {
          return self._vault.clearVault(latestTel.accountEpoch).then(function () {
            return { applied: false };
          });
        }
        return { applied: false };
      }
      return { applied: Boolean(commitRes && commitRes.committed) };
    });
  }

  _reloadFreshSnapshot(nowMs) {
    var freshTel = this._telemetry.load(nowMs);
    var nowSec = Math.floor(nowMs / 1000);
    if (!freshTel.configured) {
      return this._buildSnapshot('setup', freshTel, null, nowMs, null);
    }
    var freshCache = this._cache.load(freshTel.accountEpoch, nowSec);
    return this._buildSnapshot(this._statusFromState(freshTel, freshCache, nowSec), freshTel, freshCache, nowMs, null);
  }

  _statusFromState(tel, cacheState, nowSec) {
    if (!tel.configured) {
      return 'setup';
    }
    if (tel.authLocked) {
      return 'auth_error';
    }
    if (tel.lastErrorKind === 'permission_denied') {
      return 'permission_denied';
    }
    if (!tel.apiCompatible || tel.lastErrorKind === 'api_incompatible') {
      return 'api_incompatible';
    }
    if (tel.lastErrorKind === 'network_error') {
      return 'network_error';
    }
    if (!this._cache.hasReadingsInSixHourWindow(cacheState, nowSec)) {
      return 'no_data';
    }
    return 'ok';
  }

  _buildSnapshot(status, tel, cacheState, nowMs, blocked, meta) {
    var readings = (status === 'setup' || !cacheState || !Array.isArray(cacheState.readings))
      ? []
      : cacheState.readings;
    var latest = readings.length > 0 ? readings[0] : null;
    var snap = {
      status: status,
      configured: Boolean(tel.configured),
      region: tel.activeRegion || 'us',
      usernameMasked: tel.configured ? (tel.usernameMasked || '') : '',
      authLocked: Boolean(tel.authLocked),
      accountEpoch: tel.accountEpoch || 0,
      readings: readings,
      latestTs: latest ? latest.ts : 0,
      latestValue: latest ? latest.value : 0,
      latestTrend: latest ? latest.trend : 0,
      nextAllowedFetchMs: tel.nextAllowedFetchMs || 0,
      apiCompatible: Boolean(tel.apiCompatible),
      apiStatusCode: tel.apiStatusCode || 'compatible',
      apiCheckedAtMs: tel.apiCheckedAtMs || 0,
      apiVersion: this._contract ? this._contract.displayVersion : 'v2.0',
      lockoutUntilMs: tel.lockoutUntilMs || 0,
      warmupSinceMs: tel.warmupSinceMs || 0,
      blocked: blocked || null,
      nowMs: nowMs
    };
    if (meta && meta.clearedPendingDisconnect) {
      snap.clearedPendingDisconnect = true;
    }
    if (meta && meta.permissionTransition) {
      snap.permissionTransition = true;
    }
    return snap;
  }

  _fetchWithSession(vaultRecord, plan, deadlineMs, nowSec) {
    var self = this;
    var region = vaultRecord.region;
    var usedFreshAuth = false;
    var didForceRefresh = false;

    function hasBudget() {
      return (deadlineMs - self._clock.now()) >= MIN_STEP_BUDGET_MS;
    }

    function attachTokensIfChanged(resObj, authState) {
      if (authState && authState.tokensChanged && authState.sessionId) {
        resObj.accountId = authState.accountId;
        resObj.sessionId = authState.sessionId;
        resObj.tokensChanged = true;
      }
      return resObj;
    }

    function performRead(authState) {
      if (!hasBudget()) {
        return Promise.resolve(attachTokensIfChanged({
          outcome: 'network_error',
          fault: { kind: 'network_error', code: 'budget_exceeded', isTransient: true }
        }, authState));
      }
      var readSecrets = {
        username: vaultRecord.username,
        password: vaultRecord.password,
        accountId: authState.accountId || vaultRecord.accountId,
        sessionId: authState.sessionId || vaultRecord.sessionId
      };
      return self._client.readLatestGlucose(
        region,
        authState.sessionId,
        plan.minutes,
        plan.maxCount,
        nowSec,
        readSecrets
      ).then(function (readRes) {
        if (readRes.ok) {
          return {
            outcome: 'ok',
            readings: readRes.readings,
            isEmpty: readRes.isEmpty,
            accountId: authState.accountId,
            sessionId: authState.sessionId,
            tokensChanged: Boolean(authState.tokensChanged)
          };
        }

        if (readRes.fault && readRes.fault.isSessionFault) {
          if (!usedFreshAuth) {
            usedFreshAuth = true;
            var rem = deadlineMs - self._clock.now();
            if (rem < MIN_STEP_BUDGET_MS) {
              return {
                outcome: 'network_error',
                fault: { kind: 'network_error', code: 'budget_exceeded', isTransient: true }
              };
            }
            return self._authFlow.ensureSession(vaultRecord, rem, { forceRefresh: true }).then(function (reAuth) {
              if (!reAuth.ok) {
                if (reAuth.fault && reAuth.fault.isApiIncompatible) {
                  return { outcome: 'api_incompatible', fault: reAuth.fault };
                }
                if (reAuth.isAuthFailure) {
                  return { outcome: 'auth_error', fault: reAuth.fault };
                }
                return { outcome: 'network_error', fault: reAuth.fault };
              }
              didForceRefresh = true;
              return performRead(reAuth);
            });
          }
          if (didForceRefresh && (readRes.fault.code === 'invalidargument' || readRes.fault.code === 'http_401')) {
            return attachTokensIfChanged({
              outcome: 'api_incompatible',
              fault: { kind: 'api_incompatible', code: readRes.fault.code, isApiIncompatible: true }
            }, authState);
          }
        }

        if (readRes.fault && readRes.fault.isApiIncompatible) {
          return attachTokensIfChanged({ outcome: 'api_incompatible', fault: readRes.fault }, authState);
        }
        if (readRes.fault && readRes.fault.isAuthFailure) {
          return attachTokensIfChanged({ outcome: 'auth_error', fault: readRes.fault }, authState);
        }
        return attachTokensIfChanged({ outcome: 'network_error', fault: readRes.fault }, authState);
      });
    }

    var initialAuthBudget = deadlineMs - this._clock.now();
    if (!vaultRecord.sessionId) {
      usedFreshAuth = true;
      didForceRefresh = true;
    }

    return this._authFlow.ensureSession(vaultRecord, initialAuthBudget).then(function (authState) {
      if (!authState.ok) {
        if (authState.fault && authState.fault.isApiIncompatible) {
          return { outcome: 'api_incompatible', fault: authState.fault };
        }
        if (authState.isAuthFailure) {
          return { outcome: 'auth_error', fault: authState.fault };
        }
        return { outcome: 'network_error', fault: authState.fault };
      }
      return performRead(authState);
    }).catch(function (err) {
      if (self._reach.detectBlockedFailure(err)) {
        return {
          outcome: 'permission_denied',
          blocked: self._reach.buildBlockedInfo(region, false)
        };
      }
      if (err && err.isRedirect) {
        return {
          outcome: 'api_incompatible',
          fault: { kind: 'api_incompatible', code: err.code || 'http_redirect', isApiIncompatible: true }
        };
      }
      if (self._logger) {
        var safeErr = self._redactor.scrubError(err, {
          username: vaultRecord.username,
          password: vaultRecord.password,
          accountId: vaultRecord.accountId,
          sessionId: vaultRecord.sessionId
        });
        self._logger.warn('Dexcom sync transport error:', safeErr);
      }
      return {
        outcome: 'network_error',
        fault: { kind: 'network_error', code: (err && err.code) || 'transport_error', isTransient: true }
      };
    });
  }

  getSnapshot(options) {
    options = options || {};
    if (options.allowNetwork === false) {
      return this._getSnapshotUnlocked(options);
    }
    var self = this;
    return this._enqueue(function () {
      return self._getSnapshotUnlocked(options);
    });
  }

  _getSnapshotUnlocked(options) {
    options = options || {};
    var self = this;
    var needsFullHistory = Boolean(options.needsFullHistory);
    var forceFullHistory = Boolean(options.forceFullHistory);
    var allowNetwork = options.allowNetwork !== false;
    var bypassDedup = Boolean(options.bypassDedup);
    var bypassBackoff = Boolean(options.bypassBackoff);
    var bypassTransientBackoff = Boolean(options.bypassTransientBackoff);
    var nowMs = this._clock.now();
    var nowSec = Math.floor(nowMs / 1000);
    var deadlineMs = nowMs + HANDLER_BUDGET_MS;

    return this._ensureInitialized().then(function (init) {
      var tel = init.tel;
      var vaultRecord = init.vaultRecord;
      var clearedPendingDisconnect = Boolean(init.clearedPendingDisconnect);

      if (!tel.configured) {
        return self._buildSnapshot('setup', tel, null, nowMs, null, {
          clearedPendingDisconnect: clearedPendingDisconnect
        });
      }

      var expectedEpoch = tel.accountEpoch;
      var cacheState = self._cache.load(expectedEpoch, nowSec);

      if (tel.authLocked) {
        return self._buildSnapshot('auth_error', tel, cacheState, nowMs, null, {
          clearedPendingDisconnect: clearedPendingDisconnect
        });
      }

      return self._reach.checkActiveRegion(tel.activeRegion).then(function (reachStatus) {
        // Account epoch CAS check immediately after async permissions.query()
        if (!self._isEpochCurrent(expectedEpoch)) {
          return self._reloadFreshSnapshot(self._clock.now());
        }

        // Reload telemetry after await so concurrent same-epoch updates are not clobbered
        tel = self._telemetry.load(self._clock.now());
        if (!tel.configured) {
          return self._buildSnapshot('setup', tel, null, self._clock.now(), null, {
            clearedPendingDisconnect: clearedPendingDisconnect
          });
        }
        if (tel.authLocked) {
          return self._buildSnapshot('auth_error', tel, cacheState, self._clock.now(), null, {
            clearedPendingDisconnect: clearedPendingDisconnect
          });
        }

        if (!reachStatus.allowed) {
          var deniedTransition = tel.lastErrorKind !== 'permission_denied';
          if (allowNetwork && deniedTransition) {
            tel = self._telemetry.recordPermissionDenied(nowMs, 0);
          }
          return self._buildSnapshot('permission_denied', tel, cacheState, nowMs, reachStatus.blocked, {
            clearedPendingDisconnect: clearedPendingDisconnect,
            permissionTransition: deniedTransition
          });
        }

        var grantedTransition = false;
        if (tel.lastErrorKind === 'permission_denied' && reachStatus.state === 'granted') {
          grantedTransition = true;
          if (allowNetwork) {
            tel = self._telemetry.clearPermissionDenied(self._clock.now());
          } else {
            tel = Object.assign({}, tel, {
              lastErrorKind: '',
              nextAllowedFetchMs: 0
            });
          }
        }

        if (!allowNetwork) {
          return self._buildSnapshot(self._statusFromState(tel, cacheState, nowSec), tel, cacheState, nowMs, null, {
            clearedPendingDisconnect: clearedPendingDisconnect,
            permissionTransition: grantedTransition
          });
        }

        // Active outage / api_err / absent-permissions denied backoff: 0 Keystore IPCs, 0 HTTP calls
        var isConfirmedDriftBackoff = !tel.apiCompatible;
        var backoffActive = tel.nextAllowedFetchMs > nowMs &&
          !bypassBackoff &&
          (!bypassTransientBackoff || isConfirmedDriftBackoff);
        if (backoffActive) {
          var backoffStatus = isConfirmedDriftBackoff
            ? 'api_incompatible'
            : (tel.lastErrorKind || 'network_error');
          return self._buildSnapshot(backoffStatus, tel, cacheState, nowMs, null);
        }

        var needsBackfill = needsFullHistory && self._cache.needsBackfill(cacheState, nowSec);
        var latest = cacheState.readings.length > 0 ? cacheState.readings[0] : null;
        var cacheIsFresh = Boolean(
          latest &&
          (nowSec - latest.ts) < CACHE_FRESH_SEC &&
          !needsBackfill &&
          tel.lastErrorKind === ''
        );

        if (!bypassDedup && cacheIsFresh) {
          return self._buildSnapshot('ok', tel, cacheState, nowMs, null);
        }

        // 15s dedup floor (bypassed once when upgrading to a needed history backfill)
        if (!bypassDedup && !needsBackfill && tel.lastFetchAttemptMs > 0 && (nowMs - tel.lastFetchAttemptMs) < FETCH_DEDUP_MS) {
          return self._buildSnapshot(self._statusFromState(tel, cacheState, nowSec), tel, cacheState, nowMs, null);
        }

        var loadVaultPromise = vaultRecord ? Promise.resolve(vaultRecord) : self._vault.readVault();
        return loadVaultPromise.then(function (record) {
          // Account epoch CAS check immediately after async secureStorage.getItem()
          if (!self._isEpochCurrent(expectedEpoch) || !record || record.accountEpoch !== expectedEpoch) {
            return self._reloadFreshSnapshot(self._clock.now());
          }
          if (!self._vault.isConfigured(record)) {
            return self._reloadFreshSnapshot(self._clock.now());
          }
          if (record.authLock) {
            var healedTel = self._telemetry.recordAuthLocked(self._clock.now(), false);
            return self._buildSnapshot('auth_error', healedTel, cacheState, self._clock.now(), null);
          }

          tel = self._telemetry.recordFetchAttempt(nowMs);
          var plan = self._cache.planFetch(cacheState, nowSec, needsFullHistory, {
            forceFullHistory: forceFullHistory
          });
          var fetchStartSec = Math.floor(self._clock.now() / 1000);

          return self._fetchWithSession(record, plan, deadlineMs, nowSec).then(function (result) {
            var finishMs = self._clock.now();
            var finishSec = Math.floor(finishMs / 1000);

            // Account epoch CAS check after every await before persisting anything
            if (!self._isEpochCurrent(expectedEpoch)) {
              return self._reloadFreshSnapshot(finishMs);
            }

            if (result.outcome === 'ok') {
              var tokensNeedSave = Boolean(
                result.tokensChanged ||
                result.accountId !== record.accountId ||
                result.sessionId !== record.sessionId
              );
              var commitTokenPromise = tokensNeedSave
                ? self._commitVaultGuarded(Object.assign({}, record, {
                    accountId: result.accountId,
                    sessionId: result.sessionId
                  }), expectedEpoch)
                : Promise.resolve({ applied: true });

              return commitTokenPromise.then(function (commitRes) {
                if (!commitRes.applied || !self._isEpochCurrent(expectedEpoch)) {
                  return self._reloadFreshSnapshot(finishMs);
                }

                var updatedCache = self._cache.mergeReadings(
                  expectedEpoch,
                  result.readings,
                  fetchStartSec,
                  plan.minutes,
                  finishSec
                );
                var isEmpty = result.readings.length === 0;
                var hasInWindow = self._cache.hasReadingsInSixHourWindow(updatedCache, finishSec);
                var updatedTel = self._telemetry.recordSuccess(finishMs, {
                  isEmpty: isEmpty,
                  hasInWindow: hasInWindow
                });
                var okStatus = !updatedTel.apiCompatible
                  ? 'api_incompatible'
                  : (hasInWindow ? 'ok' : 'no_data');
                return self._buildSnapshot(
                  okStatus,
                  updatedTel,
                  updatedCache,
                  finishMs,
                  null
                );
              });
            }

            if (result.outcome === 'permission_denied') {
              var permTel = self._telemetry.recordPermissionDenied(finishMs, PERMISSION_DENIED_BACKOFF_MS);
              return self._buildSnapshot('permission_denied', permTel, cacheState, finishMs, result.blocked);
            }

            if (result.outcome === 'auth_error') {
              return self._commitVaultGuarded(Object.assign({}, record, {
                authLock: true,
                sessionId: ''
              }), expectedEpoch).then(function (commitRes) {
                if (!commitRes.applied || !self._isEpochCurrent(expectedEpoch)) {
                  return self._reloadFreshSnapshot(finishMs);
                }
                var lockedTel = self._telemetry.recordAuthLocked(
                  finishMs,
                  Boolean(result.fault && result.fault.isLockout)
                );
                return self._buildSnapshot('auth_error', lockedTel, cacheState, finishMs, null);
              });
            }

            if (result.outcome === 'api_incompatible') {
              var persistDriftReauth = (result.tokensChanged && result.sessionId)
                ? self._commitVaultGuarded(Object.assign({}, record, {
                    accountId: result.accountId || record.accountId,
                    sessionId: result.sessionId
                  }), expectedEpoch).then(function (commitRes) {
                    return commitRes.applied;
                  }, function () {
                    return true;
                  })
                : Promise.resolve(true);

              return persistDriftReauth.then(function (stillCurrent) {
                if (!stillCurrent || !self._isEpochCurrent(expectedEpoch)) {
                  return self._reloadFreshSnapshot(finishMs);
                }
                var driftTel = self._telemetry.recordDrift(
                  false,
                  (result.fault && result.fault.code) || 'contract_drift',
                  finishMs
                );
                var driftStatus = driftTel.apiCompatible ? 'network_error' : 'api_incompatible';
                return self._buildSnapshot(driftStatus, driftTel, cacheState, finishMs, null);
              });
            }

            var persistReauth = (result.tokensChanged && result.sessionId)
              ? self._commitVaultGuarded(Object.assign({}, record, {
                  accountId: result.accountId || record.accountId,
                  sessionId: result.sessionId
                }), expectedEpoch).then(function (commitRes) {
                  return commitRes.applied;
                }, function () {
                  return true;
                })
              : Promise.resolve(true);

            return persistReauth.then(function (stillCurrent) {
              if (!stillCurrent || !self._isEpochCurrent(expectedEpoch)) {
                return self._reloadFreshSnapshot(finishMs);
              }
              var failTel = self._telemetry.recordFailure('network_error', finishMs);
              return self._buildSnapshot('network_error', failTel, cacheState, finishMs, null);
            });
          });
        });
      });
    });
  }

  connect(username, password, region) {
    var self = this;
    return this._enqueue(function () {
      var nowMs = self._clock.now();
      var deadlineMs = nowMs + HANDLER_BUDGET_MS;
      var targetRegion = self._contract ? self._contract.normalizeRegion(region) : (region || 'us');

      return self._ensureInitialized().then(function (init) {
        var tel = init.tel;

        if (tel.lockoutUntilMs > nowMs) {
          var remSec = Math.ceil((tel.lockoutUntilMs - nowMs) / 1000);
          return self._getSnapshotUnlocked({ allowNetwork: false }).then(function (snapshot) {
            return {
              ok: false,
              code: 'lockout_active',
              lockoutRemainingSec: remSec,
              snapshot: snapshot,
              blocked: null
            };
          });
        }

        return self._reach.checkActiveRegion(targetRegion).then(function (reachStatus) {
          if (!reachStatus.allowed) {
            return self._getSnapshotUnlocked({ allowNetwork: false }).then(function (snapshot) {
              return {
                ok: false,
                code: 'permission_denied',
                host: reachStatus.host,
                snapshot: snapshot,
                blocked: reachStatus.blocked
              };
            });
          }

          // Verify credentials in memory BEFORE mutating any storage or global telemetry
          return self._authFlow.authenticateFresh(
            targetRegion,
            username,
            password,
            deadlineMs - self._clock.now()
          ).then(function (authRes) {
            if (!authRes.ok) {
              if (authRes.fault && authRes.fault.isLockout) {
                self._telemetry.recordLockout(self._clock.now());
                return self._getSnapshotUnlocked({ allowNetwork: false }).then(function (snapshot) {
                  return {
                    ok: false,
                    code: 'lockout_triggered',
                    snapshot: snapshot,
                    blocked: null
                  };
                });
              }
              if (authRes.fault && authRes.fault.isApiIncompatible) {
                var displayVer = self._contract ? self._contract.displayVersion : 'v2.0';
                return self._getSnapshotUnlocked({ allowNetwork: false }).then(function (snapshot) {
                  if (!tel.configured) {
                    snapshot = Object.assign({}, snapshot, {
                      apiCompatible: false,
                      apiStatusCode: authRes.fault.code || 'contract_drift'
                    });
                  }
                  return {
                    ok: false,
                    code: 'api_incompatible',
                    probe: {
                      ok: false,
                      compatible: false,
                      region: targetRegion,
                      version: displayVer,
                      code: authRes.fault.code || 'contract_drift'
                    },
                    snapshot: snapshot,
                    blocked: null
                  };
                });
              }
              if (authRes.isAuthFailure) {
                return self._getSnapshotUnlocked({ allowNetwork: false }).then(function (snapshot) {
                  return {
                    ok: false,
                    code: 'auth_failed',
                    snapshot: snapshot,
                    blocked: null
                  };
                });
              }
              return self._getSnapshotUnlocked({ allowNetwork: false }).then(function (snapshot) {
                return {
                  ok: false,
                  code: 'network_error',
                  snapshot: snapshot,
                  blocked: null
                };
              });
            }

            // Best-effort initial 6h reading fetch in memory before committing
            var remainingMs = deadlineMs - self._clock.now();
            var initialFetchStartSec = Math.floor(self._clock.now() / 1000);
            var initialReadPromise;
            if (remainingMs > 500) {
              initialReadPromise = self._client.readLatestGlucose(
                targetRegion,
                authRes.sessionId,
                365,
                72,
                initialFetchStartSec,
                {
                  username: username,
                  password: password,
                  accountId: authRes.accountId,
                  sessionId: authRes.sessionId
                }
              ).then(function (r) {
                return r.ok ? r.readings : null;
              }, function () {
                return null;
              });
            } else {
              initialReadPromise = Promise.resolve(null);
            }

            return initialReadPromise.then(function (initialReadings) {
              var preCommitTel = self._telemetry.load(self._clock.now());
              var nextEpoch = (preCommitTel.accountEpoch || 0) + 1;

              // Kill-safe write ordering: mark telemetry uninitialized BEFORE await commitVault
              self._telemetry.markUninitialized();

              return self._vault.commitVault({
                version: 1,
                accountEpoch: nextEpoch,
                region: targetRegion,
                username: username,
                password: password,
                accountId: authRes.accountId,
                sessionId: authRes.sessionId,
                authLock: false
              }).then(function () {
                var commitMs = self._clock.now();
                var commitSec = Math.floor(commitMs / 1000);
                self._cache.clear(nextEpoch);
                var cacheState;
                if (initialReadings !== null) {
                  cacheState = self._cache.mergeReadings(
                    nextEpoch,
                    initialReadings,
                    initialFetchStartSec,
                    365,
                    commitSec
                  );
                } else {
                  cacheState = self._cache.load(nextEpoch, commitSec);
                }

                var isEmptyInitial = initialReadings !== null && initialReadings.length === 0;
                var committedTel = self._telemetry.resetForConnect({
                  nowMs: commitMs,
                  accountEpoch: nextEpoch,
                  region: targetRegion,
                  usernameMasked: maskUsername(username),
                  didFetchReadings: initialReadings !== null,
                  isEmptyInitial: isEmptyInitial
                });

                var status = self._statusFromState(committedTel, cacheState, commitSec);
                return {
                  ok: true,
                  code: 'connected',
                  snapshot: self._buildSnapshot(status, committedTel, cacheState, commitMs, null),
                  blocked: null
                };
              }, function (vaultErr) {
                self._telemetry.saveIfChanged(preCommitTel);
                throw vaultErr;
              });
            });
          }, function (err) {
            if (self._reach.detectBlockedFailure(err)) {
              var blocked = self._reach.buildBlockedInfo(targetRegion, false);
              return self._getSnapshotUnlocked({ allowNetwork: false }).then(function (snapshot) {
                return {
                  ok: false,
                  code: 'permission_blocked',
                  host: blocked.host,
                  snapshot: snapshot,
                  blocked: blocked
                };
              });
            }
            if (err && err.isRedirect) {
              var redirVer = self._contract ? self._contract.displayVersion : 'v2.0';
              return self._getSnapshotUnlocked({ allowNetwork: false }).then(function (snapshot) {
                if (!tel.configured) {
                  snapshot = Object.assign({}, snapshot, {
                    apiCompatible: false,
                    apiStatusCode: err.code || 'http_redirect'
                  });
                }
                return {
                  ok: false,
                  code: 'api_incompatible',
                  probe: {
                    ok: false,
                    compatible: false,
                    region: targetRegion,
                    version: redirVer,
                    code: err.code || 'http_redirect'
                  },
                  snapshot: snapshot,
                  blocked: null
                };
              });
            }
            if (self._logger) {
              var safeConnectErr = self._redactor.scrubError(err, {
                username: username,
                password: password
              });
              self._logger.warn('Dexcom connect failed:', safeConnectErr);
            }
            return self._getSnapshotUnlocked({ allowNetwork: false }).then(function (snapshot) {
              return {
                ok: false,
                code: 'network_error',
                snapshot: snapshot,
                blocked: null
              };
            });
          });
        });
      });
    });
  }

  disconnect() {
    var self = this;
    return this._enqueue(function () {
      return self._ensureInitialized().then(function (init) {
        if (init.clearedPendingDisconnect) {
          var alreadyMs = self._clock.now();
          return {
            ok: true,
            code: 'disconnected',
            snapshot: self._buildSnapshot('setup', init.tel, null, alreadyMs, null, {
              clearedPendingDisconnect: true
            }),
            blocked: null
          };
        }

        var nextEpoch = (init.tel.accountEpoch || 0) + 1;

        // Kill-safe disconnect: synchronously wipe localStorage cache & persist uninitialized
        // telemetry with bumped epoch BEFORE await clearVault, flipping initialized: true
        // only after clearVault resolves so crashes or Keystore errors retry clearVault.
        self._cache.clear(nextEpoch);
        self._telemetry.resetForDisconnect(nextEpoch, self._clock.now(), { initialized: false });

        return self._vault.clearVault(nextEpoch).then(function () {
          var nowMs = self._clock.now();
          var cleanTel = self._telemetry.resetForDisconnect(nextEpoch, nowMs, { initialized: true });
          return {
            ok: true,
            code: 'disconnected',
            snapshot: self._buildSnapshot('setup', cleanTel, null, nowMs, null),
            blocked: null
          };
        });
      });
    });
  }

  refresh(options) {
    options = options || {};
    var self = this;
    var fromConfig = Boolean(options.fromConfig);

    return this._enqueue(function () {
      var nowMs = self._clock.now();
      var nowSec = Math.floor(nowMs / 1000);

      return self._ensureInitialized().then(function (init) {
        var tel = init.tel;

        // 0 network calls on setup or authLocked
        if (!tel.configured) {
          return {
            ok: true,
            changed: false,
            throttled: false,
            snapshot: self._buildSnapshot('setup', tel, null, nowMs, null)
          };
        }

        var beforeCache = self._cache.load(tel.accountEpoch, nowSec);
        if (tel.authLocked) {
          return {
            ok: true,
            changed: false,
            throttled: false,
            snapshot: self._buildSnapshot('auth_error', tel, beforeCache, nowMs, null)
          };
        }

        if (fromConfig) {
          if (tel.lastConfigRefreshMs > 0 && (nowMs - tel.lastConfigRefreshMs) < CONFIG_REFRESH_FLOOR_MS) {
            var remSec = Math.ceil((CONFIG_REFRESH_FLOOR_MS - (nowMs - tel.lastConfigRefreshMs)) / 1000);
            return self._getSnapshotUnlocked({ allowNetwork: false }).then(function (snap) {
              return {
                ok: false,
                code: 'refresh_cooldown',
                changed: false,
                throttled: true,
                cooldownRemainingSec: remSec,
                snapshot: snap
              };
            });
          }
          self._telemetry.recordConfigRefresh(nowMs);
        } else {
          // Public action enforces hard >= 60s sync floor
          if (tel.lastActionRefreshMs > 0 && (nowMs - tel.lastActionRefreshMs) < ACTION_REFRESH_FLOOR_MS) {
            return self._getSnapshotUnlocked({ allowNetwork: false }).then(function (snap) {
              return {
                ok: true,
                changed: false,
                throttled: true,
                snapshot: snap
              };
            });
          }
          self._telemetry.recordActionRefresh(nowMs);
        }

        var beforeStatus = self._statusFromState(tel, beforeCache, nowSec);
        var beforeLatestTs = beforeCache.readings.length > 0 ? beforeCache.readings[0].ts : 0;
        var beforeLatestVal = beforeCache.readings.length > 0 ? beforeCache.readings[0].value : 0;
        var beforeCount = beforeCache.readings.length;

        return self._getSnapshotUnlocked({
          needsFullHistory: true,
          forceFullHistory: fromConfig,
          allowNetwork: true,
          bypassDedup: true,
          bypassBackoff: fromConfig,
          bypassTransientBackoff: !fromConfig
        }).then(function (afterSnapshot) {
          var changed =
            afterSnapshot.status !== beforeStatus ||
            afterSnapshot.latestTs !== beforeLatestTs ||
            afterSnapshot.latestValue !== beforeLatestVal ||
            afterSnapshot.readings.length !== beforeCount;
          return {
            ok: true,
            changed: changed,
            throttled: false,
            snapshot: afterSnapshot
          };
        });
      });
    });
  }

  checkApiHealth(regionOverride) {
    var self = this;
    return this._enqueue(function () {
      var nowMs = self._clock.now();

      return self._ensureInitialized().then(function (init) {
        var tel = init.tel;
        var region = (regionOverride && self._contract && self._contract.isValidRegion(regionOverride))
          ? regionOverride
          : tel.activeRegion;
        var affectsActiveAccount = Boolean(tel.configured && region === tel.activeRegion);
        var beforeCompatible = Boolean(tel.apiCompatible);
        var beforeStatusCode = tel.apiStatusCode;
        var beforeErrorKind = tel.lastErrorKind;

        if (tel.lastHealthProbeMs > 0 && (nowMs - tel.lastHealthProbeMs) < HEALTH_PROBE_COOLDOWN_MS) {
          var remSec = Math.ceil((HEALTH_PROBE_COOLDOWN_MS - (nowMs - tel.lastHealthProbeMs)) / 1000);
          return self._getSnapshotUnlocked({ allowNetwork: false }).then(function (snapshot) {
            return {
              ok: false,
              code: 'probe_cooldown',
              changed: false,
              throttled: true,
              cooldownRemainingSec: remSec,
              snapshot: snapshot,
              blocked: null
            };
          });
        }

        return self._reach.checkActiveRegion(region).then(function (reachStatus) {
          if (!reachStatus.allowed) {
            return self._getSnapshotUnlocked({ allowNetwork: false }).then(function (snapshot) {
              return {
                ok: false,
                code: 'permission_denied',
                changed: false,
                host: reachStatus.host,
                snapshot: snapshot,
                blocked: reachStatus.blocked
              };
            });
          }

          self._telemetry.recordHealthProbe(nowMs);
          var displayVersion = self._contract ? self._contract.displayVersion : 'v2.0';

          return self._client.probeEndpointContract(region).then(function (probeRes) {
            var doneMs = self._clock.now();
            if (probeRes.compatible === true) {
              var changedOk = false;
              var afterOkTel = null;
              if (affectsActiveAccount) {
                var probeSec = Math.floor(doneMs / 1000);
                var probeCache = self._cache.load(tel.accountEpoch, probeSec);
                var hasCachedInWindow = self._cache.hasReadingsInSixHourWindow(probeCache, probeSec);
                afterOkTel = self._telemetry.recordDrift(true, 'compatible', doneMs, {
                  fromFaultProbe: true,
                  hasCachedReadings: hasCachedInWindow
                });
                changedOk =
                  afterOkTel.apiCompatible !== beforeCompatible ||
                  afterOkTel.apiStatusCode !== beforeStatusCode ||
                  afterOkTel.lastErrorKind !== beforeErrorKind;
              }
              if (affectsActiveAccount && afterOkTel && !afterOkTel.apiCompatible) {
                return self._getSnapshotUnlocked({ allowNetwork: false }).then(function (snapshot) {
                  return {
                    ok: true,
                    code: 'probe_drift',
                    changed: false,
                    displayVersion: displayVersion,
                    probe: {
                      ok: false,
                      compatible: false,
                      endpoint: 'read',
                      region: region,
                      version: displayVersion,
                      code: afterOkTel.apiStatusCode
                    },
                    snapshot: snapshot,
                    blocked: null
                  };
                });
              }
              return self._getSnapshotUnlocked({ allowNetwork: false }).then(function (snapshot) {
                return {
                  ok: true,
                  code: 'probe_ok',
                  changed: changedOk,
                  displayVersion: displayVersion,
                  probe: {
                    ok: true,
                    compatible: true,
                    endpoint: probeRes.endpoint,
                    region: region,
                    version: displayVersion,
                    code: probeRes.code
                  },
                  snapshot: snapshot,
                  blocked: null
                };
              });
            }

            if (probeRes.isTransient) {
              return self._getSnapshotUnlocked({ allowNetwork: false }).then(function (snapshot) {
                return {
                  ok: false,
                  code: 'probe_transient',
                  changed: false,
                  displayVersion: displayVersion,
                  probe: {
                    ok: false,
                    compatible: null,
                    transient: true,
                    endpoint: probeRes.endpoint,
                    region: region,
                    version: displayVersion,
                    code: probeRes.code
                  },
                  snapshot: snapshot,
                  blocked: null
                };
              });
            }

            var changedDrift = false;
            if (affectsActiveAccount) {
              var afterDriftTel = self._telemetry.recordDrift(
                false,
                probeRes.code || 'contract_drift',
                doneMs,
                { forceConfirmed: true }
              );
              changedDrift =
                afterDriftTel.apiCompatible !== beforeCompatible ||
                afterDriftTel.apiStatusCode !== beforeStatusCode ||
                afterDriftTel.lastErrorKind !== beforeErrorKind;
            }
            return self._getSnapshotUnlocked({ allowNetwork: false }).then(function (snapshot) {
              return {
                ok: true,
                code: 'probe_drift',
                changed: changedDrift,
                displayVersion: displayVersion,
                probe: {
                  ok: false,
                  compatible: false,
                  endpoint: probeRes.endpoint,
                  region: region,
                  version: displayVersion,
                  code: probeRes.code
                },
                snapshot: snapshot,
                blocked: null
              };
            });
          }, function (err) {
            if (self._reach.detectBlockedFailure(err)) {
              var blocked = self._reach.buildBlockedInfo(region, false);
              return self._getSnapshotUnlocked({ allowNetwork: false }).then(function (snapshot) {
                return {
                  ok: false,
                  code: 'permission_blocked',
                  changed: false,
                  host: blocked.host,
                  snapshot: snapshot,
                  blocked: blocked
                };
              });
            }
            if (err && err.isRedirect) {
              var redirDoneMs = self._clock.now();
              var redirChanged = false;
              if (affectsActiveAccount) {
                var afterRedirTel = self._telemetry.recordDrift(
                  false,
                  err.code || 'http_redirect',
                  redirDoneMs,
                  { forceConfirmed: true }
                );
                redirChanged =
                  afterRedirTel.apiCompatible !== beforeCompatible ||
                  afterRedirTel.apiStatusCode !== beforeStatusCode ||
                  afterRedirTel.lastErrorKind !== beforeErrorKind;
              }
              return self._getSnapshotUnlocked({ allowNetwork: false }).then(function (snapshot) {
                return {
                  ok: true,
                  code: 'probe_drift',
                  changed: redirChanged,
                  displayVersion: displayVersion,
                  probe: {
                    ok: false,
                    compatible: false,
                    region: region,
                    version: displayVersion,
                    code: err.code || 'http_redirect'
                  },
                  snapshot: snapshot,
                  blocked: null
                };
              });
            }
            if (self._logger) {
              self._logger.warn('Dexcom API health probe failed:', err);
            }
            return self._getSnapshotUnlocked({ allowNetwork: false }).then(function (snapshot) {
              return {
                ok: false,
                code: 'probe_network_error',
                changed: false,
                displayVersion: displayVersion,
                probe: {
                  ok: false,
                  compatible: null,
                  transient: true,
                  region: region,
                  version: displayVersion,
                  code: (err && err.code) || 'network_error'
                },
                snapshot: snapshot,
                blocked: null
              };
            });
          });
        });
      });
    });
  }
}

GlucoseSyncService.HANDLER_BUDGET_MS = HANDLER_BUDGET_MS;
GlucoseSyncService.FETCH_DEDUP_MS = FETCH_DEDUP_MS;
GlucoseSyncService.ACTION_REFRESH_FLOOR_MS = ACTION_REFRESH_FLOOR_MS;
GlucoseSyncService.CONFIG_REFRESH_FLOOR_MS = CONFIG_REFRESH_FLOOR_MS;
GlucoseSyncService.HEALTH_PROBE_COOLDOWN_MS = HEALTH_PROBE_COOLDOWN_MS;
GlucoseSyncService.PERMISSION_DENIED_BACKOFF_MS = PERMISSION_DENIED_BACKOFF_MS;

module.exports = {
  GlucoseSyncService: GlucoseSyncService,
  HANDLER_BUDGET_MS: HANDLER_BUDGET_MS,
  FETCH_DEDUP_MS: FETCH_DEDUP_MS,
  ACTION_REFRESH_FLOOR_MS: ACTION_REFRESH_FLOOR_MS,
  CONFIG_REFRESH_FLOOR_MS: CONFIG_REFRESH_FLOOR_MS,
  HEALTH_PROBE_COOLDOWN_MS: HEALTH_PROBE_COOLDOWN_MS,
  PERMISSION_DENIED_BACKOFF_MS: PERMISSION_DENIED_BACKOFF_MS
};
