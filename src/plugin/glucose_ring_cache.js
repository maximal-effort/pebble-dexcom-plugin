'use strict';

var contractMod = require('./dexcom_api_contract');
var MIN_VALID_TS = contractMod.MIN_VALID_TS;
var MAX_FUTURE_DRIFT_SEC = contractMod.MAX_FUTURE_DRIFT_SEC;
var MIN_BG_VALUE = contractMod.MIN_BG_VALUE;
var MAX_BG_VALUE = contractMod.MAX_BG_VALUE;

var RING_CACHE_KEY = 'dexcom_ring_v1';
var RING_CACHE_VERSION = 1;
var STEP_SEC = 300;
var TOLERANCE_SEC = 150;
var FRESH_HOLD_SEC = 360;
var RETENTION_SEC = 23400; // 6.5 hours
var FULL_HISTORY_WINDOW_SEC = 21300; // ~5h55m (71 * 300s)
var SIX_HOURS_SEC = 21600; // 72 * 300s
var MAX_ENTRIES = 80;
var MAX_BINS = 72;

function toNonNegInt(v) {
  return (typeof v === 'number' && isFinite(v) && v > 0) ? Math.floor(v) : 0;
}

function sanitizeReadings(list, nowSec) {
  if (!Array.isArray(list) || list.length === 0) {
    return [];
  }
  var maxTs = nowSec + MAX_FUTURE_DRIFT_SEC;
  var minRetentionTs = nowSec - RETENTION_SEC;
  var seen = Object.create(null);
  var out = [];

  for (var i = 0; i < list.length; i++) {
    var item = list[i];
    if (!item || typeof item !== 'object') {
      continue;
    }
    var ts = toNonNegInt(item.ts);
    if (ts < MIN_VALID_TS || ts > maxTs || ts < minRetentionTs) {
      continue;
    }
    var val = Number(item.value);
    if (!isFinite(val)) {
      continue;
    }
    var rounded = Math.round(val);
    if (rounded < MIN_BG_VALUE || rounded > MAX_BG_VALUE) {
      continue;
    }
    var trend = (typeof item.trend === 'number' && isFinite(item.trend) &&
      Math.floor(item.trend) === item.trend && item.trend >= 0 && item.trend <= 7)
      ? item.trend
      : 0;
    var key = String(ts);
    if (!seen[key]) {
      seen[key] = true;
      out.push({ ts: ts, value: rounded, trend: trend });
    }
  }

  out.sort(function (a, b) {
    return b.ts - a.ts;
  });

  if (out.length > MAX_ENTRIES) {
    out = out.slice(0, MAX_ENTRIES);
  }
  return out;
}

class GlucoseRingCache {
  constructor(opts) {
    opts = opts || {};
    this._storage = opts.storage;
  }

  _emptyState(accountEpoch) {
    return {
      version: RING_CACHE_VERSION,
      accountEpoch: toNonNegInt(accountEpoch),
      backfillCoveredSinceTs: 0,
      backfillCoveredUntilTs: 0,
      fullBackfillUntilTs: 0,
      readings: []
    };
  }

  _writeIfChanged(state) {
    if (!this._storage || typeof this._storage.setItem !== 'function') {
      return;
    }
    var serialized = JSON.stringify(state);
    var existing = typeof this._storage.getItem === 'function'
      ? this._storage.getItem(RING_CACHE_KEY)
      : null;
    if (existing !== serialized) {
      this._storage.setItem(RING_CACHE_KEY, serialized);
    }
  }

  clear(nextEpoch) {
    if (this._storage && typeof this._storage.removeItem === 'function') {
      var existing = typeof this._storage.getItem === 'function'
        ? this._storage.getItem(RING_CACHE_KEY)
        : null;
      if (existing !== null) {
        this._storage.removeItem(RING_CACHE_KEY);
      }
    }
    return this._emptyState(nextEpoch);
  }

  load(expectedEpoch, nowSec) {
    var epoch = toNonNegInt(expectedEpoch);
    var effNow = toNonNegInt(nowSec) || Math.floor(Date.now() / 1000);
    if (!this._storage || typeof this._storage.getItem !== 'function') {
      return this._emptyState(epoch);
    }
    var raw = this._storage.getItem(RING_CACHE_KEY);
    if (typeof raw !== 'string' || raw.length === 0) {
      return this._emptyState(epoch);
    }
    var parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (e) {
      this.clear(epoch);
      return this._emptyState(epoch);
    }
    if (!parsed || typeof parsed !== 'object' || toNonNegInt(parsed.accountEpoch) !== epoch) {
      this.clear(epoch);
      return this._emptyState(epoch);
    }
    var readings = sanitizeReadings(parsed.readings, effNow);
    var coveredSince = toNonNegInt(parsed.backfillCoveredSinceTs);
    var coveredUntil = toNonNegInt(parsed.backfillCoveredUntilTs);
    var fullBackfillUntil = toNonNegInt(parsed.fullBackfillUntilTs);
    if (coveredUntil === 0 && coveredSince > 0 && readings.length > 0) {
      coveredUntil = readings[0].ts;
    }
    if (coveredUntil > effNow + MAX_FUTURE_DRIFT_SEC) {
      coveredSince = 0;
      coveredUntil = 0;
    }
    if (fullBackfillUntil > effNow + MAX_FUTURE_DRIFT_SEC) {
      fullBackfillUntil = 0;
    }
    return {
      version: RING_CACHE_VERSION,
      accountEpoch: epoch,
      backfillCoveredSinceTs: coveredSince,
      backfillCoveredUntilTs: coveredUntil,
      fullBackfillUntilTs: fullBackfillUntil,
      readings: readings
    };
  }

  mergeReadings(expectedEpoch, incoming, fetchStartSec, requestedMinutes, nowSec) {
    var epoch = toNonNegInt(expectedEpoch);
    var effNow = toNonNegInt(nowSec) || Math.floor(Date.now() / 1000);
    var effFetchStart = toNonNegInt(fetchStartSec) || effNow;
    var reqMin = Math.max(1, Math.floor(Number(requestedMinutes) || 20));
    var current = this.load(epoch, effNow);

    var prevLatestTs = current.readings.length > 0 ? current.readings[0].ts : 0;
    var windowStartTs = Math.max(MIN_VALID_TS, effFetchStart - reqMin * 60);

    var combined = [];
    if (Array.isArray(incoming)) {
      for (var i = 0; i < incoming.length; i++) {
        combined.push(incoming[i]);
      }
    }
    for (var j = 0; j < current.readings.length; j++) {
      combined.push(current.readings[j]);
    }

    var merged = sanitizeReadings(combined, effNow);
    var isFullWindowFetch = (reqMin * 60) >= FULL_HISTORY_WINDOW_SEC;
    var verifiedMark = isFullWindowFetch
      ? Math.max(effFetchStart, merged.length > 0 ? merged[0].ts : 0)
      : 0;

    // Contiguous window union: never narrowed by delta fetches, never derived from oldestReading.ts,
    // and resets whenever prevLatestTs === 0 or the fetch window fails to overlap backfillCoveredUntilTs.
    var nextCovered;
    var nextCoveredUntil;
    var fullBackfillUntilTs;
    if (current.backfillCoveredSinceTs > 0 &&
        prevLatestTs > 0 &&
        current.backfillCoveredUntilTs > 0 &&
        windowStartTs <= current.backfillCoveredUntilTs) {
      nextCovered = Math.min(current.backfillCoveredSinceTs, windowStartTs);
      nextCoveredUntil = Math.max(current.backfillCoveredUntilTs, effFetchStart);
      fullBackfillUntilTs = isFullWindowFetch
        ? Math.max(current.fullBackfillUntilTs || 0, verifiedMark)
        : (current.fullBackfillUntilTs || 0);
    } else {
      nextCovered = windowStartTs;
      nextCoveredUntil = effFetchStart;
      fullBackfillUntilTs = verifiedMark;
    }

    var nextState = {
      version: RING_CACHE_VERSION,
      accountEpoch: epoch,
      backfillCoveredSinceTs: nextCovered,
      backfillCoveredUntilTs: nextCoveredUntil,
      fullBackfillUntilTs: fullBackfillUntilTs,
      readings: merged
    };

    this._writeIfChanged(nextState);
    return nextState;
  }

  needsBackfill(state, nowSec) {
    var effNow = toNonNegInt(nowSec) || Math.floor(Date.now() / 1000);
    if (!state || !state.backfillCoveredSinceTs) {
      return true;
    }
    return state.backfillCoveredSinceTs > (effNow - FULL_HISTORY_WINDOW_SEC);
  }

  hasInternalGaps(state, nowSec) {
    var effNow = toNonNegInt(nowSec) || Math.floor(Date.now() / 1000);
    if (!state || !Array.isArray(state.readings) || state.readings.length < 2) {
      return false;
    }
    var windowMinTs = effNow - FULL_HISTORY_WINDOW_SEC;
    var verifiedUntilTs = toNonNegInt(state.fullBackfillUntilTs);
    var readings = state.readings;
    for (var i = 0; i < readings.length - 1; i++) {
      var newer = readings[i];
      var older = readings[i + 1];
      if (!newer || !older) {
        continue;
      }
      if (newer.ts < windowMinTs || newer.ts <= verifiedUntilTs) {
        break;
      }
      if ((newer.ts - Math.max(older.ts, windowMinTs)) > 600) {
        return true;
      }
    }
    return false;
  }

  hasReadingsInSixHourWindow(state, nowSec) {
    var effNow = toNonNegInt(nowSec) || Math.floor(Date.now() / 1000);
    if (!state || !Array.isArray(state.readings) || state.readings.length === 0) {
      return false;
    }
    var latest = state.readings[0];
    return Boolean(latest && (effNow - latest.ts) < SIX_HOURS_SEC);
  }

  planFetch(state, nowSec, needsFullHistory, opts) {
    if (opts && opts.forceFullHistory) {
      return { minutes: 365, maxCount: 72, isBackfill: true };
    }
    if (!needsFullHistory) {
      return { minutes: 20, maxCount: 3, isBackfill: false };
    }
    var effNow = toNonNegInt(nowSec) || Math.floor(Date.now() / 1000);
    if (!state || !Array.isArray(state.readings) || state.readings.length === 0) {
      return { minutes: 365, maxCount: 72, isBackfill: true };
    }

    if (this.needsBackfill(state, effNow) || this.hasInternalGaps(state, effNow)) {
      return { minutes: 365, maxCount: 72, isBackfill: true };
    }

    var latestTs = state.readings[0].ts;
    var gap = Math.max(0, effNow - latestTs);

    if (gap <= 540) {
      return { minutes: 20, maxCount: 3, isBackfill: false };
    }
    if (gap <= FULL_HISTORY_WINDOW_SEC) {
      return {
        minutes: Math.ceil(gap / 60) + 10,
        maxCount: Math.min(72, Math.ceil(gap / STEP_SEC) + 2),
        isBackfill: false
      };
    }
    return { minutes: 365, maxCount: 72, isBackfill: true };
  }

  toSeries(state, maxBins, nowSec) {
    var readings = (state && Array.isArray(state.readings)) ? state.readings : [];
    return buildGlucoseSeries(readings, maxBins, nowSec);
  }
}

function buildGlucoseSeries(readings, maxBins, nowSec) {
  var bins = Math.min(MAX_BINS, Math.max(1, Math.floor(Number(maxBins) || MAX_BINS)));
  var effNow = toNonNegInt(nowSec) || Math.floor(Date.now() / 1000);
  if (!Array.isArray(readings) || readings.length === 0) {
    return null;
  }

  var sorted = readings;
  var latestTs = sorted[0].ts;
  var diff = Math.max(0, effNow - latestTs);
  var displayShift = diff < FRESH_HOLD_SEC
    ? 0
    : Math.min(bins, Math.floor(diff / STEP_SEC));
  var anchorTs = latestTs + displayShift * STEP_SEC;
  var start = anchorTs - (bins - 1) * STEP_SEC;

  var values = new Array(bins);
  var nonNullCount = 0;
  var j = 0;
  var n = sorted.length;

  for (var i = bins - 1; i >= 0; i--) {
    var tBin = anchorTs - (bins - 1 - i) * STEP_SEC;
    while (j < n && sorted[j].ts > tBin + TOLERANCE_SEC) {
      j += 1;
    }
    var bestDiff = TOLERANCE_SEC + 1;
    var bestVal = null;
    var k = j;
    while (k < n && sorted[k].ts > tBin - TOLERANCE_SEC) {
      var d = Math.abs(sorted[k].ts - tBin);
      if (d < bestDiff) {
        bestDiff = d;
        bestVal = sorted[k].value;
      }
      k += 1;
    }
    values[i] = bestVal;
    if (bestVal !== null) {
      nonNullCount += 1;
    }
  }

  if (nonNullCount === 0) {
    return null;
  }

  return {
    series: {
      start: Math.floor(start),
      stepSec: STEP_SEC,
      numericValue: {
        values: values,
        unit: 'mg/dL'
      }
    }
  };
}

GlucoseRingCache.RING_CACHE_KEY = RING_CACHE_KEY;
GlucoseRingCache.STEP_SEC = STEP_SEC;
GlucoseRingCache.MAX_BINS = MAX_BINS;
GlucoseRingCache.FULL_HISTORY_WINDOW_SEC = FULL_HISTORY_WINDOW_SEC;
GlucoseRingCache.SIX_HOURS_SEC = SIX_HOURS_SEC;

module.exports = {
  GlucoseRingCache: GlucoseRingCache,
  buildGlucoseSeries: buildGlucoseSeries,
  RING_CACHE_KEY: RING_CACHE_KEY,
  STEP_SEC: STEP_SEC,
  MAX_BINS: MAX_BINS
};
