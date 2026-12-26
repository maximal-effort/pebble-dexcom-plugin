'use strict';

var MAX_FUTURE_DRIFT_SEC = require('./dexcom_api_contract').MAX_FUTURE_DRIFT_SEC;
var ringCacheMod = require('./glucose_ring_cache');
var buildGlucoseSeries = ringCacheMod.buildGlucoseSeries;
var MAX_BINS = ringCacheMod.MAX_BINS;

var PLUGIN_DISPLAY_NAME = 'Pebble Dexcom Plugin';
var PROVIDER_ID = 'dexcom';
var INSTANCE_ID = 'primary';
var LIVE_SCALAR_MAX_AGE_SEC = 600;
var FRESH_OK_MAX_AGE_SEC = 315;
var EXTENDED_WARMUP_SEC = 900;
var LOW_SENTINEL_MAX = 39;
var HIGH_SENTINEL_MIN = 401;
var DELTA_MIN_GAP_SEC = 150;
var DELTA_MAX_GAP_SEC = 450;

var STATUS_TEMPLATES = Object.freeze({
  ok: Object.freeze({
    code: 'ok',
    tone: 'ok',
    shortText: 'ok',
    longText: 'Dexcom Share synced'
  }),
  ok_stale: Object.freeze({
    code: 'ok_stale',
    tone: 'warn',
    shortText: 'ok',
    longText: 'Dexcom reading older than 10 minutes'
  }),
  setup: Object.freeze({
    code: 'setup',
    tone: 'neutral',
    shortText: 'setup',
    longText: 'Configure Dexcom Share in plugin settings'
  }),
  auth_error: Object.freeze({
    code: 'auth_error',
    tone: 'err',
    shortText: 'auth',
    longText: 'Dexcom login failed; update credentials in settings'
  }),
  network_error: Object.freeze({
    code: 'network_error',
    tone: 'warn',
    shortText: 'net',
    longText: 'Dexcom Share temporarily unreachable'
  }),
  no_data: Object.freeze({
    code: 'no_data',
    tone: 'warn',
    shortText: 'nodata',
    longText: 'No recent Dexcom readings in last 6 hours'
  }),
  api_incompatible: Object.freeze({
    code: 'api_incompatible',
    tone: 'err',
    shortText: 'api_err',
    longText: 'Dexcom Share API contract drift detected'
  }),
  permission_denied: Object.freeze({
    code: 'permission_denied',
    tone: 'err',
    shortText: 'denied',
    longText: 'Enable Dexcom host permission in plugin settings'
  })
});

var TREND_TABLE = Object.freeze([
  Object.freeze({ arrow: '?', name: 'Unknown' }),
  Object.freeze({ arrow: '↑↑', name: 'DoubleUp' }),
  Object.freeze({ arrow: '↑', name: 'SingleUp' }),
  Object.freeze({ arrow: '↗', name: 'FortyFiveUp' }),
  Object.freeze({ arrow: '→', name: 'Flat' }),
  Object.freeze({ arrow: '↘', name: 'FortyFiveDown' }),
  Object.freeze({ arrow: '↓', name: 'SingleDown' }),
  Object.freeze({ arrow: '↓↓', name: 'DoubleDown' })
]);

function pad2(n) {
  return n < 10 ? ('0' + n) : String(n);
}

function formatShortTime(tsSec) {
  var d = new Date(tsSec * 1000);
  return pad2(d.getHours()) + ':' + pad2(d.getMinutes());
}

function resolveStatusTemplate(snapshot, nowSec) {
  var status = snapshot.status || 'setup';
  if (status === 'ok') {
    var latest = (snapshot.readings && snapshot.readings.length > 0) ? snapshot.readings[0] : null;
    if (latest && (nowSec - latest.ts) >= LIVE_SCALAR_MAX_AGE_SEC) {
      return STATUS_TEMPLATES.ok_stale;
    }
    return STATUS_TEMPLATES.ok;
  }
  if (Object.prototype.hasOwnProperty.call(STATUS_TEMPLATES, status)) {
    return STATUS_TEMPLATES[status];
  }
  return STATUS_TEMPLATES.network_error;
}

class GlucoseSourcePresenter {
  constructor(opts) {
    opts = opts || {};
    this._apiVersionShort = opts.apiVersionShort || 'v2.0';
    this._buildSeries = typeof opts.buildSeries === 'function' ? opts.buildSeries : buildGlucoseSeries;
  }

  _computeValidUntilMs(snapshot, nowMs, nowSec) {
    var status = snapshot.status || 'setup';
    var readings = Array.isArray(snapshot.readings) ? snapshot.readings : [];
    var latest = readings.length > 0 ? readings[0] : null;

    if (status === 'setup' || status === 'auth_error' || status === 'permission_denied') {
      return Math.floor(nowMs + 300000);
    }

    if (status === 'api_incompatible') {
      var apiTarget = snapshot.nextAllowedFetchMs || (nowMs + 3600000);
      return Math.floor(Math.min(nowMs + 3600000, Math.max(nowMs + 60000, apiTarget)));
    }

    if (status === 'ok' && latest && (nowSec - latest.ts) < FRESH_OK_MAX_AGE_SEC) {
      var expectedNextMs = (latest.ts + FRESH_OK_MAX_AGE_SEC) * 1000;
      return Math.floor(Math.min(nowMs + 330000, Math.max(nowMs + 30000, expectedNextMs)));
    }

    var floorMs = 60000;
    var isExtendedWarmup =
      (snapshot.warmupSinceMs > 0 && (nowMs - snapshot.warmupSinceMs) > (EXTENDED_WARMUP_SEC * 1000)) ||
      (status === 'ok' && latest && (nowSec - latest.ts) > EXTENDED_WARMUP_SEC);
    if (isExtendedWarmup) {
      floorMs = 300000;
    }

    var candidate = Math.max(nowMs + floorMs, snapshot.nextAllowedFetchMs || 0);
    return Math.floor(Math.min(nowMs + 3600000, candidate));
  }

  _buildValueProperty(value) {
    if (value <= LOW_SENTINEL_MAX) {
      return {
        shortText: { text: 'LOW' },
        longText: { text: 'LOW (<40 mg/dL)' }
      };
    }
    if (value >= HIGH_SENTINEL_MIN) {
      return {
        shortText: { text: 'HIGH' },
        longText: { text: 'HIGH (>400 mg/dL)' }
      };
    }
    return {
      numericValue: {
        value: value,
        unit: 'mg/dL',
        min: 40,
        max: 400
      },
      shortText: { text: String(value) },
      longText: { text: String(value) + ' mg/dL' }
    };
  }

  _buildTrendProperty(trendCode) {
    var idx = (typeof trendCode === 'number' && trendCode >= 0 && trendCode <= 7)
      ? Math.floor(trendCode)
      : 0;
    var entry = TREND_TABLE[idx];
    return {
      numericValue: {
        value: idx,
        min: 0,
        max: 7
      },
      shortText: { text: entry.arrow },
      longText: { text: entry.name }
    };
  }

  _buildDeltaProperty(latest, prev) {
    if (!latest || !prev) {
      return null;
    }
    if (latest.value <= LOW_SENTINEL_MAX || latest.value >= HIGH_SENTINEL_MIN) {
      return null;
    }
    if (prev.value <= LOW_SENTINEL_MAX || prev.value >= HIGH_SENTINEL_MIN) {
      return null;
    }
    var gap = latest.ts - prev.ts;
    if (gap < DELTA_MIN_GAP_SEC || gap > DELTA_MAX_GAP_SEC) {
      return null;
    }
    var diff = latest.value - prev.value;
    var signed = (diff >= 0 ? '+' : '') + String(diff);
    return {
      numericValue: {
        value: diff,
        unit: 'mg/dL'
      },
      shortText: { text: signed },
      longText: { text: signed + ' mg/dL' }
    };
  }

  toEnvelope(snapshot, requestedProps, nowMs) {
    var effNowMs = (typeof nowMs === 'number' && isFinite(nowMs)) ? Math.floor(nowMs) : Date.now();
    var nowSec = Math.floor(effNowMs / 1000);
    var status = snapshot.status || 'setup';
    var allowScalarsAndTime = status === 'ok';
    var allowHistory = status === 'ok' || status === 'network_error';
    var readings = (allowHistory && Array.isArray(snapshot.readings)) ? snapshot.readings : [];
    var latest = readings.length > 0 ? readings[0] : null;
    var prev = readings.length > 1 ? readings[1] : null;

    var hasPropFilter = Array.isArray(requestedProps);
    function wantsProp(propName) {
      return !hasPropFilter || requestedProps.indexOf(propName) !== -1;
    }

    var statusTpl = resolveStatusTemplate(snapshot, nowSec);
    var apiIsUnchecked = snapshot.apiCompatible === null ||
      snapshot.apiCompatible === undefined ||
      (snapshot.apiCompatible !== false && snapshot.apiCheckedAtMs === 0);
    var apiLong = apiIsUnchecked
      ? ('Dexcom Share ' + this._apiVersionShort + ' (unchecked)')
      : (snapshot.apiCompatible
        ? ('Dexcom Share ' + this._apiVersionShort + ' (compatible)')
        : ('Dexcom Share ' + this._apiVersionShort + ' (API drift)'));

    var properties = {
      name: { shortText: { text: PLUGIN_DISPLAY_NAME } },
      provider: { shortText: { text: PROVIDER_ID } },
      status: {
        shortText: { text: statusTpl.shortText },
        longText: { text: statusTpl.longText }
      },
      api_version: {
        shortText: { text: this._apiVersionShort },
        longText: { text: apiLong }
      }
    };

    if (latest) {
      if (allowScalarsAndTime) {
        var ageSec = nowSec - latest.ts;
        var isLiveScalar = ageSec < LIVE_SCALAR_MAX_AGE_SEC && latest.ts <= (nowSec + MAX_FUTURE_DRIFT_SEC);

        if (isLiveScalar) {
          if (wantsProp('value')) {
            properties.value = this._buildValueProperty(latest.value);
          }
          if (wantsProp('trend')) {
            properties.trend = this._buildTrendProperty(latest.trend);
          }
          if (wantsProp('delta')) {
            var deltaProp = this._buildDeltaProperty(latest, prev);
            if (deltaProp) {
              properties.delta = deltaProp;
            }
          }
        }

        if (wantsProp('time')) {
          properties.time = {
            timestamp: { value: Math.floor(latest.ts) },
            shortText: { text: formatShortTime(latest.ts) }
          };
        }
      }

      var wantsHistory = hasPropFilter && requestedProps.indexOf('history') !== -1;
      if (allowHistory && wantsHistory && this._buildSeries) {
        var seriesPayload = this._buildSeries(readings, MAX_BINS, nowSec);
        if (seriesPayload) {
          properties.history = seriesPayload;
        }
      }
    }

    var epoch = (typeof snapshot.accountEpoch === 'number' && isFinite(snapshot.accountEpoch) && snapshot.accountEpoch > 0)
      ? Math.floor(snapshot.accountEpoch)
      : 0;

    return {
      validUntilMs: this._computeValidUntilMs(snapshot, effNowMs, nowSec),
      instances: [
        {
          instanceId: INSTANCE_ID + '-' + epoch,
          properties: properties
        }
      ]
    };
  }

  toConfigState(snapshot, nowMs) {
    var effNowMs = (typeof nowMs === 'number' && isFinite(nowMs)) ? Math.floor(nowMs) : Date.now();
    var nowSec = Math.floor(effNowMs / 1000);
    var status = snapshot.status || 'setup';
    var allowScalarsAndTime = status === 'ok';
    var allowHistory = status === 'ok' || status === 'network_error';
    var readings = (allowHistory && Array.isArray(snapshot.readings)) ? snapshot.readings : [];
    var latest = readings.length > 0 ? readings[0] : null;
    var prev = readings.length > 1 ? readings[1] : null;
    var statusTpl = resolveStatusTemplate(snapshot, nowSec);
    var apiCheckedAtMs = (typeof snapshot.apiCheckedAtMs === 'number' && isFinite(snapshot.apiCheckedAtMs) && snapshot.apiCheckedAtMs > 0)
      ? Math.floor(snapshot.apiCheckedAtMs)
      : 0;
    var apiIsUnchecked = snapshot.apiCompatible === null ||
      (snapshot.apiCompatible !== false && snapshot.apiCheckedAtMs === 0);
    var cfgApiCompatible;
    var apiLong;
    if (apiIsUnchecked) {
      cfgApiCompatible = null;
      apiLong = '';
    } else if (snapshot.apiCompatible) {
      cfgApiCompatible = true;
      apiLong = 'Dexcom service is compatible.';
    } else {
      cfgApiCompatible = false;
      apiLong = 'Dexcom may have changed their service. Check for a plugin update.';
    }

    var isLive = Boolean(
      allowScalarsAndTime &&
      latest &&
      (nowSec - latest.ts) < LIVE_SCALAR_MAX_AGE_SEC &&
      latest.ts <= (nowSec + MAX_FUTURE_DRIFT_SEC)
    );

    var value = null;
    var valueText = null;
    var trendArrow = null;
    var deltaText = null;

    if (isLive) {
      value = latest.value;
      if (latest.value <= LOW_SENTINEL_MAX) {
        valueText = 'LOW';
      } else if (latest.value >= HIGH_SENTINEL_MIN) {
        valueText = 'HIGH';
      } else {
        valueText = String(latest.value) + ' mg/dL';
      }
      var trendIdx = (typeof latest.trend === 'number' && latest.trend >= 0 && latest.trend <= 7)
        ? Math.floor(latest.trend)
        : 0;
      trendArrow = TREND_TABLE[trendIdx].arrow;
      var deltaProp = this._buildDeltaProperty(latest, prev);
      if (deltaProp) {
        deltaText = deltaProp.longText.text;
      }
    }

    var historyCount = 0;
    if (allowHistory && latest && this._buildSeries) {
      var series = this._buildSeries(readings, MAX_BINS, nowSec);
      if (series && series.series && series.series.numericValue && Array.isArray(series.series.numericValue.values)) {
        var vals = series.series.numericValue.values;
        for (var i = 0; i < vals.length; i++) {
          if (vals[i] !== null) {
            historyCount += 1;
          }
        }
      }
    }

    var loginCooldownSec = (snapshot.lockoutUntilMs && snapshot.lockoutUntilMs > effNowMs)
      ? Math.ceil((snapshot.lockoutUntilMs - effNowMs) / 1000)
      : 0;
    var vaultAuthLocked = Boolean(snapshot.authLocked);

    return {
      configured: Boolean(snapshot.configured),
      region: snapshot.region || 'us',
      usernameMasked: snapshot.configured ? (snapshot.usernameMasked || '') : '',
      status: statusTpl.shortText,
      statusCode: statusTpl.code,
      statusTone: statusTpl.tone,
      statusLong: statusTpl.longText,
      value: value,
      valueText: valueText,
      trendArrow: trendArrow,
      deltaText: deltaText,
      readingTs: (allowScalarsAndTime && latest) ? Math.floor(latest.ts) : null,
      historyCount: historyCount,
      historyMax: MAX_BINS,
      apiVersion: this._apiVersionShort,
      apiCompatible: cfgApiCompatible,
      apiStatusLong: apiLong,
      apiCheckedAtMs: apiCheckedAtMs,
      vaultAuthLocked: vaultAuthLocked,
      loginCooldownSec: loginCooldownSec,
      authLocked: Boolean(vaultAuthLocked || loginCooldownSec > 0),
      lockoutRemainingSec: loginCooldownSec
    };
  }
}

GlucoseSourcePresenter.STATUS_TEMPLATES = STATUS_TEMPLATES;
GlucoseSourcePresenter.TREND_TABLE = TREND_TABLE;

module.exports = {
  GlucoseSourcePresenter: GlucoseSourcePresenter,
  STATUS_TEMPLATES: STATUS_TEMPLATES,
  TREND_TABLE: TREND_TABLE
};
