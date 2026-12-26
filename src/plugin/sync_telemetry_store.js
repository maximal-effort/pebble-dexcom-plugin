'use strict';

var normalizeRegion = require('./dexcom_api_contract').normalizeRegion;

var TELEMETRY_KEY = 'dexcom_telemetry_v1';
var TELEMETRY_VERSION = 1;
var BACKOFF_SCHEDULE_MS = [60000, 120000, 240000, 480000, 900000];
var API_INCOMPATIBLE_BACKOFF_MS = 3600000;
var LOCKOUT_COOLDOWN_MS = 300000;
var DRIFT_CONFIRM_THRESHOLD = 2;
var DRIFT_CONFIRM_MIN_SPAN_MS = 120000;
var DRIFT_CONFIRM_HARD_STRIKES = 3;
var READING_SCHEMA_DRIFT_CODES = Object.freeze({
  no_valid_readings: true,
  non_array_readings: true,
  invalid_readings_json: true,
  http_200: true
});
var PROBE_UNVERIFIABLE_DRIFT_CODES = Object.freeze({
  no_valid_readings: true,
  non_array_readings: true,
  invalid_readings_json: true
});

function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function toNonNegInt(val) {
  return (typeof val === 'number' && isFinite(val) && val > 0) ? Math.floor(val) : 0;
}

function sanitizeForClock(state, nowMs) {
  var ts = toNonNegInt(nowMs);
  if (ts <= 0) {
    return { state: state, mutated: false };
  }
  var mutated = false;
  var pastFields = [
    'lastFetchAttemptMs',
    'lastActionRefreshMs',
    'lastConfigRefreshMs',
    'lastHealthProbeMs',
    'apiCheckedAtMs',
    'warmupSinceMs',
    'firstDriftFailMs'
  ];
  for (var i = 0; i < pastFields.length; i++) {
    var key = pastFields[i];
    if (state[key] > ts) {
      state[key] = 0;
      mutated = true;
    }
  }
  var maxNextFetch = ts + (state.apiCompatible
    ? BACKOFF_SCHEDULE_MS[BACKOFF_SCHEDULE_MS.length - 1]
    : API_INCOMPATIBLE_BACKOFF_MS);
  if (state.nextAllowedFetchMs > maxNextFetch) {
    state.nextAllowedFetchMs = maxNextFetch;
    mutated = true;
  }
  var maxLockout = ts + LOCKOUT_COOLDOWN_MS;
  if (state.lockoutUntilMs > maxLockout) {
    state.lockoutUntilMs = maxLockout;
    mutated = true;
  }
  return { state: state, mutated: mutated };
}

function defaultState() {
  return {
    version: TELEMETRY_VERSION,
    initialized: false,
    configured: false,
    authLocked: false,
    accountEpoch: 0,
    activeRegion: 'us',
    usernameMasked: '',
    lastFetchAttemptMs: 0,
    lastActionRefreshMs: 0,
    lastConfigRefreshMs: 0,
    lastHealthProbeMs: 0,
    failStreak: 0,
    nextAllowedFetchMs: 0,
    driftConsecutiveFails: 0,
    firstDriftFailMs: 0,
    apiCompatible: true,
    apiStatusCode: 'compatible',
    apiCheckedAtMs: 0,
    lockoutUntilMs: 0,
    lastErrorKind: '',
    warmupSinceMs: 0
  };
}

function normalizeState(raw) {
  var d = defaultState();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return d;
  }
  return {
    version: TELEMETRY_VERSION,
    initialized: Boolean(raw.initialized),
    configured: Boolean(raw.configured),
    authLocked: Boolean(raw.authLocked),
    accountEpoch: toNonNegInt(raw.accountEpoch),
    activeRegion: normalizeRegion(raw.activeRegion),
    usernameMasked: typeof raw.usernameMasked === 'string' ? raw.usernameMasked : '',
    lastFetchAttemptMs: toNonNegInt(raw.lastFetchAttemptMs),
    lastActionRefreshMs: toNonNegInt(raw.lastActionRefreshMs),
    lastConfigRefreshMs: toNonNegInt(raw.lastConfigRefreshMs),
    lastHealthProbeMs: toNonNegInt(raw.lastHealthProbeMs),
    failStreak: toNonNegInt(raw.failStreak),
    nextAllowedFetchMs: toNonNegInt(raw.nextAllowedFetchMs),
    driftConsecutiveFails: toNonNegInt(raw.driftConsecutiveFails),
    firstDriftFailMs: toNonNegInt(raw.firstDriftFailMs),
    apiCompatible: raw.apiCompatible === false ? false : true,
    apiStatusCode: typeof raw.apiStatusCode === 'string' && raw.apiStatusCode.length > 0
      ? raw.apiStatusCode
      : 'compatible',
    apiCheckedAtMs: toNonNegInt(raw.apiCheckedAtMs),
    lockoutUntilMs: toNonNegInt(raw.lockoutUntilMs),
    lastErrorKind: typeof raw.lastErrorKind === 'string' ? raw.lastErrorKind : '',
    warmupSinceMs: toNonNegInt(raw.warmupSinceMs)
  };
}

class SyncTelemetryStore {
  constructor(opts) {
    opts = opts || {};
    this._storage = opts.storage;
  }

  load(nowMs) {
    if (!this._storage || typeof this._storage.getItem !== 'function') {
      return defaultState();
    }
    var raw = this._storage.getItem(TELEMETRY_KEY);
    if (typeof raw !== 'string' || raw.length === 0) {
      return defaultState();
    }
    try {
      var res = sanitizeForClock(normalizeState(JSON.parse(raw)), nowMs);
      if (res.mutated) {
        return this.saveIfChanged(res.state);
      }
      return res.state;
    } catch (e) {
      return defaultState();
    }
  }

  saveIfChanged(next) {
    var normalized = normalizeState(next);
    if (!this._storage || typeof this._storage.setItem !== 'function') {
      return normalized;
    }
    var serialized = JSON.stringify(normalized);
    var currentRaw = typeof this._storage.getItem === 'function'
      ? this._storage.getItem(TELEMETRY_KEY)
      : null;
    if (currentRaw !== serialized) {
      this._storage.setItem(TELEMETRY_KEY, serialized);
    }
    return normalized;
  }

  backoffDelayForStreak(streak) {
    var idx = Math.max(0, Math.min(BACKOFF_SCHEDULE_MS.length - 1, Math.floor(streak) - 1));
    return BACKOFF_SCHEDULE_MS[idx];
  }

  recordFetchAttempt(nowMs) {
    var ts = toNonNegInt(nowMs);
    var state = this.load(ts);
    state.lastFetchAttemptMs = ts;
    return this.saveIfChanged(state);
  }

  recordActionRefresh(nowMs) {
    var ts = toNonNegInt(nowMs);
    var state = this.load(ts);
    state.lastActionRefreshMs = ts;
    return this.saveIfChanged(state);
  }

  recordConfigRefresh(nowMs) {
    var ts = toNonNegInt(nowMs);
    var state = this.load(ts);
    state.lastConfigRefreshMs = ts;
    return this.saveIfChanged(state);
  }

  recordHealthProbe(nowMs) {
    var ts = toNonNegInt(nowMs);
    var state = this.load(ts);
    state.lastHealthProbeMs = ts;
    return this.saveIfChanged(state);
  }

  recordPermissionDenied(nowMs, backoffMs) {
    var ts = toNonNegInt(nowMs);
    var state = this.load(ts);
    state.driftConsecutiveFails = 0;
    state.firstDriftFailMs = 0;
    state.lastErrorKind = 'permission_denied';
    var delay = toNonNegInt(backoffMs);
    if (delay > 0) {
      state.nextAllowedFetchMs = Math.max(state.nextAllowedFetchMs, ts + delay);
    }
    return this.saveIfChanged(state);
  }

  clearPermissionDenied(nowMs) {
    var state = this.load(nowMs);
    if (state.lastErrorKind !== 'permission_denied') {
      return state;
    }
    state.lastErrorKind = '';
    state.nextAllowedFetchMs = 0;
    return this.saveIfChanged(state);
  }

  recordAuthLocked(nowMs, isLockout) {
    var ts = toNonNegInt(nowMs);
    var state = this.load(ts);
    state.authLocked = true;
    state.driftConsecutiveFails = 0;
    state.firstDriftFailMs = 0;
    state.lastErrorKind = 'auth_error';
    if (isLockout) {
      state.lockoutUntilMs = ts + LOCKOUT_COOLDOWN_MS;
    }
    return this.saveIfChanged(state);
  }

  markUninitialized() {
    var state = this.load();
    state.initialized = false;
    return this.saveIfChanged(state);
  }

  hydrateFromVault(vaultRecord, configured, usernameMasked, nowMs) {
    var latestTel = this.load(nowMs);
    var isCfg = Boolean(configured);
    var sameEpoch = latestTel.accountEpoch === vaultRecord.accountEpoch;
    var base = sameEpoch ? latestTel : defaultState();
    var hydrated = Object.assign({}, base, {
      initialized: true,
      configured: isCfg,
      authLocked: Boolean(vaultRecord.authLock),
      accountEpoch: vaultRecord.accountEpoch,
      activeRegion: normalizeRegion(vaultRecord.region),
      usernameMasked: isCfg ? (usernameMasked || '') : '',
      driftConsecutiveFails: 0,
      firstDriftFailMs: 0,
      lastErrorKind: vaultRecord.authLock ? 'auth_error' : base.lastErrorKind,
      lockoutUntilMs: latestTel.lockoutUntilMs,
      lastActionRefreshMs: latestTel.lastActionRefreshMs,
      lastConfigRefreshMs: latestTel.lastConfigRefreshMs,
      lastHealthProbeMs: latestTel.lastHealthProbeMs
    });
    return this.saveIfChanged(hydrated);
  }

  recordFailure(kind, nowMs) {
    var ts = toNonNegInt(nowMs);
    var state = this.load(ts);
    state.failStreak += 1;
    state.driftConsecutiveFails = 0;
    state.firstDriftFailMs = 0;
    state.nextAllowedFetchMs = ts + this.backoffDelayForStreak(state.failStreak);
    state.lastErrorKind = kind || 'network_error';
    return this.saveIfChanged(state);
  }

  recordSuccess(nowMs, opts) {
    opts = opts || {};
    var ts = toNonNegInt(nowMs);
    var state = this.load(ts);
    state.failStreak = 0;
    state.apiCheckedAtMs = ts;
    if (opts.isEmpty && !state.apiCompatible && hasOwn(READING_SCHEMA_DRIFT_CODES, state.apiStatusCode)) {
      state.lastErrorKind = 'api_incompatible';
      state.nextAllowedFetchMs = ts + API_INCOMPATIBLE_BACKOFF_MS;
      return this.saveIfChanged(state);
    }
    state.nextAllowedFetchMs = 0;
    state.driftConsecutiveFails = 0;
    state.firstDriftFailMs = 0;
    state.apiCompatible = true;
    state.apiStatusCode = 'compatible';
    if (opts.isEmpty) {
      state.warmupSinceMs = state.warmupSinceMs || ts;
      state.lastErrorKind = opts.hasInWindow ? '' : 'no_data';
    } else {
      state.warmupSinceMs = 0;
      state.lastErrorKind = '';
    }
    return this.saveIfChanged(state);
  }

  recordDrift(compatible, detailCode, nowMs, opts) {
    var ts = toNonNegInt(nowMs);
    var state = this.load(ts);
    state.apiCheckedAtMs = ts;
    if (compatible) {
      if (opts && opts.fromFaultProbe && !state.apiCompatible && hasOwn(PROBE_UNVERIFIABLE_DRIFT_CODES, state.apiStatusCode)) {
        return this.saveIfChanged(state);
      }
      state.driftConsecutiveFails = 0;
      state.firstDriftFailMs = 0;
      state.apiCompatible = true;
      state.apiStatusCode = detailCode || 'compatible';
      if (state.lastErrorKind === 'api_incompatible') {
        state.lastErrorKind = (opts && opts.hasCachedReadings === false) ? 'network_error' : '';
        state.nextAllowedFetchMs = 0;
        state.failStreak = 0;
      }
      return this.saveIfChanged(state);
    }

    if (state.driftConsecutiveFails === 0 || !state.firstDriftFailMs || state.firstDriftFailMs > ts) {
      state.firstDriftFailMs = ts;
    }
    state.driftConsecutiveFails += 1;
    state.failStreak += 1;
    var spanMs = ts - state.firstDriftFailMs;
    var confirmed = Boolean(opts && opts.forceConfirmed) ||
      state.driftConsecutiveFails >= DRIFT_CONFIRM_HARD_STRIKES ||
      (state.driftConsecutiveFails >= DRIFT_CONFIRM_THRESHOLD && spanMs >= DRIFT_CONFIRM_MIN_SPAN_MS);
    if (confirmed) {
      state.apiCompatible = false;
      state.apiStatusCode = detailCode || 'contract_drift';
      state.lastErrorKind = 'api_incompatible';
      state.nextAllowedFetchMs = ts + API_INCOMPATIBLE_BACKOFF_MS;
    } else {
      state.lastErrorKind = 'network_error';
      state.nextAllowedFetchMs = ts + this.backoffDelayForStreak(state.failStreak);
    }
    return this.saveIfChanged(state);
  }

  recordLockout(nowMs) {
    var ts = toNonNegInt(nowMs);
    var state = this.load(ts);
    state.lockoutUntilMs = ts + LOCKOUT_COOLDOWN_MS;
    return this.saveIfChanged(state);
  }

  resetForConnect(opts) {
    opts = opts || {};
    var ts = toNonNegInt(opts.nowMs);
    var prev = this.load(ts);
    var didFetchReadings = Boolean(opts.didFetchReadings);
    var isEmptyInitial = didFetchReadings && Boolean(opts.isEmptyInitial);
    var next = defaultState();
    next.initialized = true;
    next.configured = true;
    next.authLocked = false;
    next.accountEpoch = toNonNegInt(opts.accountEpoch);
    next.activeRegion = normalizeRegion(opts.region);
    next.usernameMasked = typeof opts.usernameMasked === 'string' ? opts.usernameMasked : '';
    next.lastFetchAttemptMs = didFetchReadings ? ts : 0;
    next.lastActionRefreshMs = prev.lastActionRefreshMs;
    next.lastConfigRefreshMs = prev.lastConfigRefreshMs;
    next.lastHealthProbeMs = prev.lastHealthProbeMs;
    next.apiCompatible = true;
    next.apiStatusCode = 'compatible';
    next.apiCheckedAtMs = ts;
    next.lastErrorKind = isEmptyInitial ? 'no_data' : (didFetchReadings ? '' : 'network_error');
    next.warmupSinceMs = isEmptyInitial ? ts : 0;
    return this.saveIfChanged(next);
  }

  resetForDisconnect(nextEpoch, nowMs, opts) {
    var prev = this.load(nowMs);
    var fresh = defaultState();
    fresh.initialized = (opts && opts.initialized !== undefined) ? Boolean(opts.initialized) : true;
    fresh.configured = false;
    fresh.authLocked = false;
    fresh.accountEpoch = toNonNegInt(nextEpoch);
    fresh.lockoutUntilMs = prev.lockoutUntilMs;
    fresh.lastHealthProbeMs = prev.lastHealthProbeMs;
    fresh.lastActionRefreshMs = prev.lastActionRefreshMs;
    fresh.lastConfigRefreshMs = prev.lastConfigRefreshMs;
    return this.saveIfChanged(fresh);
  }
}

SyncTelemetryStore.TELEMETRY_KEY = TELEMETRY_KEY;
SyncTelemetryStore.BACKOFF_SCHEDULE_MS = BACKOFF_SCHEDULE_MS;
SyncTelemetryStore.API_INCOMPATIBLE_BACKOFF_MS = API_INCOMPATIBLE_BACKOFF_MS;
SyncTelemetryStore.LOCKOUT_COOLDOWN_MS = LOCKOUT_COOLDOWN_MS;
SyncTelemetryStore.DRIFT_CONFIRM_THRESHOLD = DRIFT_CONFIRM_THRESHOLD;
SyncTelemetryStore.DRIFT_CONFIRM_MIN_SPAN_MS = DRIFT_CONFIRM_MIN_SPAN_MS;
SyncTelemetryStore.DRIFT_CONFIRM_HARD_STRIKES = DRIFT_CONFIRM_HARD_STRIKES;

module.exports = {
  SyncTelemetryStore: SyncTelemetryStore,
  TELEMETRY_KEY: TELEMETRY_KEY,
  BACKOFF_SCHEDULE_MS: BACKOFF_SCHEDULE_MS,
  API_INCOMPATIBLE_BACKOFF_MS: API_INCOMPATIBLE_BACKOFF_MS,
  LOCKOUT_COOLDOWN_MS: LOCKOUT_COOLDOWN_MS,
  DRIFT_CONFIRM_THRESHOLD: DRIFT_CONFIRM_THRESHOLD,
  DRIFT_CONFIRM_MIN_SPAN_MS: DRIFT_CONFIRM_MIN_SPAN_MS,
  DRIFT_CONFIRM_HARD_STRIKES: DRIFT_CONFIRM_HARD_STRIKES
};
