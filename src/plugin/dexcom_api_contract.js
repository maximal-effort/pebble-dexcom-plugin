'use strict';

var CONTRACT_VERSION = 'share-v2.0';
var DISPLAY_VERSION = 'v2.0';
var APPLICATION_ID = 'd89443d2-327c-4a6f-89e5-496bbb0317db';
var APPLICATION_ID_JP = 'd8665ade-9673-4e27-9ff6-92db4ce13d13';
var ZERO_UUID = '00000000-0000-0000-0000-000000000000';
var PROBE_SESSION_ID = '11111111-1111-1111-1111-111111111111';
var UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
var MIN_VALID_TS = 1577836800;
var MAX_FUTURE_DRIFT_SEC = 300;
var MIN_BG_VALUE = 39;
var MAX_BG_VALUE = 1000;

var REGION_HOSTS = Object.freeze({
  us: 'share2.dexcom.com',
  ous: 'shareous1.dexcom.com',
  jp: 'share.dexcom.jp'
});

var REGION_APPLICATION_IDS = Object.freeze({
  us: APPLICATION_ID,
  ous: APPLICATION_ID,
  jp: APPLICATION_ID_JP
});

var AUTH_FAULT_CODES = Object.freeze({
  accountpasswordinvalid: true,
  sso_authenticatepasswordinvalid: true,
  invalidpassword: true,
  accountnotfound: true,
  sso_authenticateaccountnotfound: true,
  sso_authenticatemaxattemptsexceeded: true,
  sso_authenticatemaxattemptsexceeed: true,
  invalidusername: true
});

var PASSWORD_ONLY_FAULT_CODES = Object.freeze({
  accountpasswordinvalid: true,
  sso_authenticatepasswordinvalid: true,
  sso_authenticatemaxattemptsexceeded: true,
  sso_authenticatemaxattemptsexceeed: true,
  invalidpassword: true
});

var LOCKOUT_FAULT_CODES = Object.freeze({
  sso_authenticatemaxattemptsexceeded: true,
  sso_authenticatemaxattemptsexceeed: true
});

var ACCOUNT_STALE_FAULT_CODES = Object.freeze({
  accountnotfound: true,
  sso_authenticateaccountnotfound: true
});

var SESSION_FAULT_CODES = Object.freeze({
  sessionidnotfound: true,
  sessionnotvalid: true,
  invalidargument: true
});

var PROBE_ACCEPTED_CODES = Object.freeze({
  sessionidnotfound: true,
  sessionnotvalid: true,
  invalidargument: true
});

var AUTH_PROBE_ACCEPTED_CODES = Object.freeze({
  accountnotfound: true,
  sso_authenticateaccountnotfound: true,
  accountpasswordinvalid: true,
  sso_authenticatepasswordinvalid: true,
  invalidpassword: true,
  invalidusername: true,
  sso_authenticatemaxattemptsexceeded: true,
  sso_authenticatemaxattemptsexceeed: true
});

var TRANSIENT_WCF_FAULT_CODES = Object.freeze({
  internalservererror: true,
  databaseerror: true,
  serviceunavailable: true,
  notcomputable: true,
  servererror: true,
  timeout: true,
  operationtimedout: true,
  sso_internalerror: true,
  sso_serviceunavailable: true
});

var APP_ID_FAULT_CODES = Object.freeze({
  applicationidnotfound: true,
  invalidapplicationid: true,
  applicationidinvalid: true
});

function isTransientHttpStatus(status) {
  return status === 0 ||
    status === 408 ||
    status === 429 ||
    status === 502 ||
    status === 503 ||
    status === 504 ||
    (status >= 520 && status <= 530);
}

function isDriftHttpStatus(status) {
  return status === 404 ||
    status === 405 ||
    status === 406 ||
    status === 410 ||
    status === 415 ||
    status === 422 ||
    status === 501;
}

function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function isValidRegion(region) {
  return typeof region === 'string' && hasOwn(REGION_HOSTS, region);
}

function normalizeRegion(region) {
  return isValidRegion(region) ? region : 'us';
}

function getApplicationId(region) {
  return REGION_APPLICATION_IDS[normalizeRegion(region)];
}

function getHeaderValue(headers, name) {
  if (!headers) {
    return '';
  }
  var target = String(name).toLowerCase();
  if (typeof headers.get === 'function') {
    var v = headers.get(target);
    if ((v === null || v === undefined || String(v).length === 0) && target === 'content-type') {
      v = headers.get('Content-Type');
      if (v === null || v === undefined || String(v).length === 0) {
        v = headers.get(name);
      }
    }
    return v === null || v === undefined ? '' : String(v);
  }
  var keys = Object.keys(headers);
  for (var i = 0; i < keys.length; i++) {
    if (keys[i].toLowerCase() === target) {
      var val = headers[keys[i]];
      return val === null || val === undefined ? '' : String(val);
    }
  }
  return '';
}

function isHtmlResponse(headers, bodyText) {
  var contentType = getHeaderValue(headers, 'content-type').toLowerCase();
  if (contentType.indexOf('text/html') !== -1 || contentType.indexOf('application/xhtml+xml') !== -1) {
    return true;
  }
  if (typeof bodyText === 'string') {
    if (/^\s*(?:<!doctype\s+html\b|<\?xml\b|<html\b|<head\b|<body\b|<title\b|<meta\b|<script\b|<h[1-6]\b|<div\b|<p\b|<center\b|<!--)/i.test(bodyText)) {
      return true;
    }
  }
  return false;
}

function hasExplicitContentType(headers) {
  return getHeaderValue(headers, 'content-type').replace(/^\s+|\s+$/g, '').length > 0;
}

function isJsonContentType(headers) {
  var contentType = getHeaderValue(headers, 'content-type').toLowerCase();
  return contentType.indexOf('application/json') !== -1 || contentType.indexOf('+json') !== -1;
}

function parseWcfFault(bodyText) {
  if (typeof bodyText !== 'string' || bodyText.length === 0) {
    return null;
  }
  try {
    var parsed = JSON.parse(bodyText);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      var rawCode = typeof parsed.Code === 'string'
        ? parsed.Code
        : (typeof parsed.code === 'string' ? parsed.code : '');
      if (rawCode.length > 0) {
        var code = rawCode.replace(/^\s+|\s+$/g, '');
        var rawMsg = typeof parsed.Message === 'string'
          ? parsed.Message
          : (typeof parsed.message === 'string' ? parsed.message : '');
        return {
          code: code,
          codeLower: code.toLowerCase(),
          message: rawMsg
        };
      }
    }
  } catch (e) {
    return null;
  }
  return null;
}

function parseDexcomTrend(trend) {
  if (typeof trend === 'number') {
    if (isFinite(trend) && Math.floor(trend) === trend && trend >= 1 && trend <= 7) {
      return trend;
    }
    return 0;
  }
  if (typeof trend !== 'string') {
    return 0;
  }
  var normalized = trend.replace(/^\s+|\s+$/g, '');
  if (/^\d+$/.test(normalized)) {
    var num = parseInt(normalized, 10);
    return (num >= 1 && num <= 7) ? num : 0;
  }
  switch (normalized.toLowerCase()) {
    case 'doubleup': return 1;
    case 'singleup': return 2;
    case 'fortyfiveup': return 3;
    case 'flat': return 4;
    case 'fortyfivedown': return 5;
    case 'singledown': return 6;
    case 'doubledown': return 7;
    default: return 0;
  }
}

function parseDexcomTimestamp(wt) {
  if (typeof wt !== 'string') {
    return 0;
  }
  var match = wt.match(/\/?Date\((\d+)(?:[+-]\d+)?\)\/?/);
  if (!match) {
    return 0;
  }
  var ms = parseInt(match[1], 10);
  if (!isFinite(ms) || ms <= 0) {
    return 0;
  }
  return Math.floor(ms / 1000);
}

function makeFault(overrides) {
  return Object.assign({
    kind: 'network_error',
    code: '',
    isAuthFailure: false,
    isPasswordOnly: false,
    isAccountStale: false,
    isSessionFault: false,
    isLockout: false,
    isApiIncompatible: false,
    isTransient: false
  }, overrides || {});
}

class DexcomApiContract {
  constructor() {
    this.contractVersion = CONTRACT_VERSION;
    this.displayVersion = DISPLAY_VERSION;
    this.applicationId = APPLICATION_ID;
    this.REGION_APPLICATION_IDS = REGION_APPLICATION_IDS;
    this.ZERO_UUID = ZERO_UUID;
    this.PROBE_SESSION_ID = PROBE_SESSION_ID;
    this.REGION_HOSTS = REGION_HOSTS;
  }

  isValidRegion(region) {
    return isValidRegion(region);
  }

  normalizeRegion(region) {
    return normalizeRegion(region);
  }

  getApplicationId(region) {
    return getApplicationId(region);
  }

  getHost(region) {
    if (!this.isValidRegion(region)) {
      throw new Error('Unsupported Dexcom region');
    }
    return REGION_HOSTS[region];
  }

  getBaseUrl(region) {
    return 'https://' + this.getHost(region) + '/ShareWebServices/Services';
  }

  getAuthenticateUrl(region) {
    return this.getBaseUrl(region) + '/General/AuthenticatePublisherAccount';
  }

  getLoginByIdUrl(region) {
    return this.getBaseUrl(region) + '/General/LoginPublisherAccountById';
  }

  getReadLatestUrl(region, sessionId, minutes, maxCount) {
    var safeMinutes = Math.max(1, Math.min(1440, Math.floor(Number(minutes) || 20)));
    var safeMaxCount = Math.max(1, Math.min(288, Math.floor(Number(maxCount) || 3)));
    return this.getBaseUrl(region) +
      '/Publisher/ReadPublisherLatestGlucoseValues?sessionId=' +
      encodeURIComponent(String(sessionId || '')) +
      '&minutes=' + safeMinutes +
      '&maxCount=' + safeMaxCount;
  }

  getProbeUrl(region) {
    return this.getReadLatestUrl(region, PROBE_SESSION_ID, 5, 1);
  }

  getAuthProbePayload(region) {
    return {
      accountId: PROBE_SESSION_ID,
      password: 'x',
      applicationId: this.getApplicationId(region)
    };
  }

  classifyFault(status, headers, bodyText, context) {
    if (isHtmlResponse(headers, bodyText)) {
      return makeFault({
        kind: 'network_error',
        code: 'html_response',
        isTransient: true
      });
    }

    if (isTransientHttpStatus(status)) {
      return makeFault({
        kind: 'network_error',
        code: 'http_' + status,
        isTransient: true
      });
    }

    if (status >= 200 && status < 300 && status !== 200) {
      return makeFault({
        kind: 'api_incompatible',
        code: 'http_' + status,
        isApiIncompatible: true
      });
    }

    if (isDriftHttpStatus(status)) {
      return makeFault({
        kind: 'api_incompatible',
        code: 'http_' + status,
        isApiIncompatible: true
      });
    }

    var fault = parseWcfFault(bodyText);
    if (fault) {
      var codeLower = fault.codeLower;
      var msgLower = fault.message.toLowerCase();

      if (hasOwn(APP_ID_FAULT_CODES, codeLower) ||
          codeLower.indexOf('applicationid') !== -1 ||
          (context !== 'read' && msgLower.indexOf('applicationid') !== -1)) {
        return makeFault({
          kind: 'api_incompatible',
          code: codeLower || 'application_id_rejected',
          isApiIncompatible: true
        });
      }

      if (hasOwn(ACCOUNT_STALE_FAULT_CODES, codeLower)) {
        return makeFault({
          kind: 'account_stale',
          code: codeLower,
          isAuthFailure: true,
          isAccountStale: true
        });
      }

      if (hasOwn(PASSWORD_ONLY_FAULT_CODES, codeLower)) {
        return makeFault({
          kind: 'auth_error',
          code: codeLower,
          isAuthFailure: true,
          isPasswordOnly: true,
          isLockout: hasOwn(LOCKOUT_FAULT_CODES, codeLower)
        });
      }

      if (hasOwn(AUTH_FAULT_CODES, codeLower)) {
        return makeFault({
          kind: 'auth_error',
          code: codeLower,
          isAuthFailure: true
        });
      }

      if (hasOwn(SESSION_FAULT_CODES, codeLower)) {
        if (context === 'read') {
          return makeFault({
            kind: 'session_error',
            code: codeLower,
            isSessionFault: true
          });
        }
        if (codeLower === 'invalidargument' && (context === 'auth' || context === 'login_by_id')) {
          return makeFault({
            kind: 'auth_error',
            code: codeLower,
            isAuthFailure: true
          });
        }
        return makeFault({
          kind: 'api_incompatible',
          code: codeLower,
          isApiIncompatible: true
        });
      }

      if (status === 400) {
        return makeFault({
          kind: 'api_incompatible',
          code: codeLower || 'http_400',
          isApiIncompatible: true
        });
      }

      // Other WCF 500 errors (e.g., NotComputable, InternalServerError) are transient server errors
      return makeFault({
        kind: 'network_error',
        code: codeLower || ('http_' + status),
        isTransient: true
      });
    }

    if (status === 400) {
      return makeFault({
        kind: 'api_incompatible',
        code: 'http_400',
        isApiIncompatible: true
      });
    }

    if (status === 401 || status === 403) {
      if (context === 'read') {
        return makeFault({
          kind: 'session_error',
          code: 'http_' + status,
          isSessionFault: true
        });
      }
      // Non-WCF 401/403 on auth endpoints can be a WAF/VPN/proxy block, not invalid credentials.
      return makeFault({
        kind: 'network_error',
        code: 'http_' + status,
        isAuthFailure: false,
        isTransient: true
      });
    }

    return makeFault({
      kind: 'network_error',
      code: 'http_' + status,
      isTransient: true
    });
  }

  validateAuthResponse(status, headers, bodyText, context) {
    if (status !== 200) {
      var fault = this.classifyFault(status, headers, bodyText, context || 'auth');
      return {
        ok: false,
        compatible: !fault.isApiIncompatible,
        uuid: null,
        isAuthFailure: fault.isAuthFailure,
        fault: fault
      };
    }

    if (isHtmlResponse(headers, bodyText)) {
      return {
        ok: false,
        compatible: true,
        uuid: null,
        isAuthFailure: false,
        fault: makeFault({ kind: 'network_error', code: 'html_response', isTransient: true })
      };
    }

    var parsed;
    try {
      parsed = JSON.parse(String(bodyText || ''));
    } catch (e) {
      var hasNonEmptyBody = String(bodyText || '').replace(/^\s+|\s+$/g, '').length > 0;
      if (isJsonContentType(headers) || (!hasExplicitContentType(headers) && hasNonEmptyBody)) {
        return {
          ok: false,
          compatible: false,
          uuid: null,
          isAuthFailure: false,
          fault: makeFault({ kind: 'api_incompatible', code: 'invalid_auth_json', isApiIncompatible: true })
        };
      }
      return {
        ok: false,
        compatible: true,
        uuid: null,
        isAuthFailure: false,
        fault: makeFault({ kind: 'network_error', code: 'non_json_response', isTransient: true })
      };
    }

    if (typeof parsed !== 'string') {
      return {
        ok: false,
        compatible: false,
        uuid: null,
        isAuthFailure: false,
        fault: makeFault({ kind: 'api_incompatible', code: 'unexpected_auth_shape', isApiIncompatible: true })
      };
    }

    var uuid = parsed.replace(/^\s+|\s+$/g, '');
    if (!UUID_REGEX.test(uuid)) {
      return {
        ok: false,
        compatible: false,
        uuid: null,
        isAuthFailure: false,
        fault: makeFault({ kind: 'api_incompatible', code: 'invalid_uuid_format', isApiIncompatible: true })
      };
    }

    if (uuid === ZERO_UUID) {
      return {
        ok: false,
        compatible: true,
        uuid: null,
        isAuthFailure: true,
        fault: makeFault({
          kind: 'auth_error',
          code: 'zero_uuid',
          isAuthFailure: true,
          isPasswordOnly: true
        })
      };
    }

    return {
      ok: true,
      compatible: true,
      uuid: uuid,
      isAuthFailure: false,
      fault: null
    };
  }

  validateReadingsResponse(status, headers, bodyText, nowSec) {
    var effectiveNowSec = (typeof nowSec === 'number' && isFinite(nowSec) && nowSec > 0)
      ? Math.floor(nowSec)
      : Math.floor(Date.now() / 1000);

    if (status !== 200) {
      var fault = this.classifyFault(status, headers, bodyText, 'read');
      return {
        ok: false,
        compatible: !fault.isApiIncompatible,
        readings: [],
        isEmpty: false,
        fault: fault
      };
    }

    if (isHtmlResponse(headers, bodyText)) {
      return {
        ok: false,
        compatible: true,
        readings: [],
        isEmpty: false,
        fault: makeFault({ kind: 'network_error', code: 'html_response', isTransient: true })
      };
    }

    var parsed;
    try {
      parsed = JSON.parse(String(bodyText || ''));
    } catch (e) {
      var hasNonEmptyBody = String(bodyText || '').replace(/^\s+|\s+$/g, '').length > 0;
      if (isJsonContentType(headers) || (!hasExplicitContentType(headers) && hasNonEmptyBody)) {
        return {
          ok: false,
          compatible: false,
          readings: [],
          isEmpty: false,
          fault: makeFault({ kind: 'api_incompatible', code: 'invalid_readings_json', isApiIncompatible: true })
        };
      }
      return {
        ok: false,
        compatible: true,
        readings: [],
        isEmpty: false,
        fault: makeFault({ kind: 'network_error', code: 'non_json_response', isTransient: true })
      };
    }

    if (!Array.isArray(parsed)) {
      return {
        ok: false,
        compatible: false,
        readings: [],
        isEmpty: false,
        fault: makeFault({ kind: 'api_incompatible', code: 'non_array_readings', isApiIncompatible: true })
      };
    }

    if (parsed.length === 0) {
      return {
        ok: true,
        compatible: true,
        readings: [],
        isEmpty: true,
        fault: null
      };
    }

    var maxTs = effectiveNowSec + MAX_FUTURE_DRIFT_SEC;
    var byTs = Object.create(null);
    var valid = [];
    var schemaValidCount = 0;

    var unitKeys = ['Unit', 'unit', 'Units', 'units'];
    for (var i = 0; i < parsed.length; i++) {
      var entry = parsed[i];
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        continue;
      }
      // Fail entire batch immediately if ANY entry declares a non-mg/dL unit or fractional Value
      // so hyperglycemic mmol/L batches like [21.4, 21.0, 20.6] can never cherry-pick 21 as LOW.
      for (var u = 0; u < unitKeys.length; u++) {
        var uk = unitKeys[u];
        if (hasOwn(entry, uk) && entry[uk] !== undefined && entry[uk] !== null) {
          if (typeof entry[uk] !== 'string' || entry[uk].replace(/^\s+|\s+$/g, '').toLowerCase() !== 'mg/dl') {
            return {
              ok: false,
              compatible: false,
              readings: [],
              isEmpty: false,
              fault: makeFault({ kind: 'api_incompatible', code: 'no_valid_readings', isApiIncompatible: true })
            };
          }
        }
      }
      var rawVal = entry.Value;
      var rawNum;
      if (typeof rawVal === 'number') {
        if (!isFinite(rawVal)) {
          continue;
        }
        if (Math.floor(rawVal) !== rawVal) {
          return {
            ok: false,
            compatible: false,
            readings: [],
            isEmpty: false,
            fault: makeFault({ kind: 'api_incompatible', code: 'no_valid_readings', isApiIncompatible: true })
          };
        }
        rawNum = rawVal;
      } else if (typeof rawVal === 'string') {
        if (/^\s*\d+\.\d+\s*$/.test(rawVal)) {
          return {
            ok: false,
            compatible: false,
            readings: [],
            isEmpty: false,
            fault: makeFault({ kind: 'api_incompatible', code: 'no_valid_readings', isApiIncompatible: true })
          };
        }
        if (!/^\s*\d+\s*$/.test(rawVal)) {
          continue;
        }
        rawNum = Number(rawVal);
      } else {
        continue;
      }
      if (!isFinite(rawNum)) {
        continue;
      }
      var ts = parseDexcomTimestamp(entry.WT);
      if (ts <= 0) {
        continue;
      }
      if (!hasOwn(entry, 'Trend')) {
        continue;
      }
      var rounded = Math.round(rawNum);
      if (rounded < MIN_BG_VALUE || rounded > MAX_BG_VALUE) {
        continue;
      }
      if (ts < MIN_VALID_TS) {
        continue;
      }
      schemaValidCount += 1;
      if (ts > maxTs) {
        continue;
      }
      var trend = parseDexcomTrend(entry.Trend);
      var key = String(ts);
      if (!byTs[key]) {
        byTs[key] = true;
        valid.push({ ts: ts, value: rounded, trend: trend });
      }
    }

    if (valid.length === 0) {
      if (schemaValidCount > 0) {
        return {
          ok: false,
          compatible: true,
          readings: [],
          isEmpty: false,
          fault: makeFault({ kind: 'network_error', code: 'timestamp_out_of_range', isTransient: true })
        };
      }
      return {
        ok: false,
        compatible: false,
        readings: [],
        isEmpty: false,
        fault: makeFault({ kind: 'api_incompatible', code: 'no_valid_readings', isApiIncompatible: true })
      };
    }

    valid.sort(function (a, b) {
      return b.ts - a.ts;
    });

    return {
      ok: true,
      compatible: true,
      readings: valid,
      isEmpty: false,
      fault: null
    };
  }

  validateProbeResponse(status, headers, bodyText) {
    if (isHtmlResponse(headers, bodyText)) {
      return {
        ok: false,
        compatible: null,
        code: 'html_response',
        status: status,
        detailCode: 'network_error',
        isTransient: true,
        isApiIncompatible: false
      };
    }

    if (isTransientHttpStatus(status)) {
      return {
        ok: false,
        compatible: null,
        code: 'http_' + status,
        status: status,
        detailCode: 'network_error',
        isTransient: true,
        isApiIncompatible: false
      };
    }

    if (isDriftHttpStatus(status) || (status >= 200 && status < 300)) {
      return {
        ok: false,
        compatible: false,
        code: 'http_' + status,
        status: status,
        detailCode: 'contract_drift',
        isTransient: false,
        isApiIncompatible: true
      };
    }

    var fault = parseWcfFault(bodyText);
    var contentTypeOk = hasExplicitContentType(headers) ? isJsonContentType(headers) : true;
    if (!fault && (status === 401 || status === 403)) {
      return {
        ok: false,
        compatible: null,
        code: 'http_' + status,
        status: status,
        detailCode: 'network_error',
        isTransient: true,
        isApiIncompatible: false
      };
    }
    if (fault && (hasOwn(APP_ID_FAULT_CODES, fault.codeLower) || fault.codeLower.indexOf('applicationid') !== -1)) {
      return {
        ok: false,
        compatible: false,
        code: fault.codeLower,
        status: status,
        detailCode: 'contract_drift',
        isTransient: false,
        isApiIncompatible: true
      };
    }

    if (contentTypeOk && fault && hasOwn(PROBE_ACCEPTED_CODES, fault.codeLower)) {
      return {
        ok: true,
        compatible: true,
        code: fault.codeLower,
        status: status,
        detailCode: 'compatible',
        isTransient: false,
        isApiIncompatible: false
      };
    }

    if (status >= 500 && (!fault || hasOwn(TRANSIENT_WCF_FAULT_CODES, fault.codeLower))) {
      return {
        ok: false,
        compatible: null,
        code: fault ? fault.codeLower : ('http_' + status),
        status: status,
        detailCode: 'network_error',
        isTransient: true,
        isApiIncompatible: false
      };
    }

    return {
      ok: false,
      compatible: false,
      code: fault ? fault.codeLower : ('http_' + status),
      status: status,
      detailCode: 'contract_drift',
      isTransient: false,
      isApiIncompatible: true
    };
  }

  validateAuthProbeResponse(status, headers, bodyText) {
    if (isHtmlResponse(headers, bodyText)) {
      return {
        ok: false,
        compatible: null,
        code: 'html_response',
        status: status,
        detailCode: 'network_error',
        isTransient: true,
        isApiIncompatible: false
      };
    }

    if (isTransientHttpStatus(status)) {
      return {
        ok: false,
        compatible: null,
        code: 'http_' + status,
        status: status,
        detailCode: 'network_error',
        isTransient: true,
        isApiIncompatible: false
      };
    }

    if (isDriftHttpStatus(status) || (status >= 200 && status < 300 && status !== 200)) {
      return {
        ok: false,
        compatible: false,
        code: 'http_' + status,
        status: status,
        detailCode: 'contract_drift',
        isTransient: false,
        isApiIncompatible: true
      };
    }

    var contentTypeOk = hasExplicitContentType(headers) ? isJsonContentType(headers) : true;
    if (status === 200) {
      if (contentTypeOk) {
        try {
          var parsed = JSON.parse(String(bodyText || ''));
          if (typeof parsed === 'string' && parsed.replace(/^\s+|\s+$/g, '') === ZERO_UUID) {
            return {
              ok: true,
              compatible: true,
              code: 'zero_uuid',
              status: status,
              detailCode: 'compatible',
              isTransient: false,
              isApiIncompatible: false
            };
          }
        } catch (e) {
          // fall through to contract drift
        }
      }
      return {
        ok: false,
        compatible: false,
        code: 'http_200',
        status: status,
        detailCode: 'contract_drift',
        isTransient: false,
        isApiIncompatible: true
      };
    }

    var fault = parseWcfFault(bodyText);
    if (!fault && (status === 401 || status === 403)) {
      return {
        ok: false,
        compatible: null,
        code: 'http_' + status,
        status: status,
        detailCode: 'network_error',
        isTransient: true,
        isApiIncompatible: false
      };
    }
    if (fault && (hasOwn(APP_ID_FAULT_CODES, fault.codeLower) || fault.codeLower.indexOf('applicationid') !== -1 || fault.message.toLowerCase().indexOf('applicationid') !== -1)) {
      return {
        ok: false,
        compatible: false,
        code: fault.codeLower || 'application_id_rejected',
        status: status,
        detailCode: 'contract_drift',
        isTransient: false,
        isApiIncompatible: true
      };
    }

    if (contentTypeOk && fault && hasOwn(AUTH_PROBE_ACCEPTED_CODES, fault.codeLower)) {
      return {
        ok: true,
        compatible: true,
        code: fault.codeLower,
        status: status,
        detailCode: 'compatible',
        isTransient: false,
        isApiIncompatible: false
      };
    }

    if (status >= 500 && (!fault || hasOwn(TRANSIENT_WCF_FAULT_CODES, fault.codeLower))) {
      return {
        ok: false,
        compatible: null,
        code: fault ? fault.codeLower : ('http_' + status),
        status: status,
        detailCode: 'network_error',
        isTransient: true,
        isApiIncompatible: false
      };
    }

    return {
      ok: false,
      compatible: false,
      code: fault ? fault.codeLower : ('http_' + status),
      status: status,
      detailCode: 'contract_drift',
      isTransient: false,
      isApiIncompatible: true
    };
  }
}

DexcomApiContract.CONTRACT_VERSION = CONTRACT_VERSION;
DexcomApiContract.DISPLAY_VERSION = DISPLAY_VERSION;
DexcomApiContract.APPLICATION_ID = APPLICATION_ID;
DexcomApiContract.APPLICATION_ID_JP = APPLICATION_ID_JP;
DexcomApiContract.REGION_APPLICATION_IDS = REGION_APPLICATION_IDS;
DexcomApiContract.ZERO_UUID = ZERO_UUID;
DexcomApiContract.PROBE_SESSION_ID = PROBE_SESSION_ID;
DexcomApiContract.REGION_HOSTS = REGION_HOSTS;
DexcomApiContract.MIN_VALID_TS = MIN_VALID_TS;
DexcomApiContract.MAX_FUTURE_DRIFT_SEC = MAX_FUTURE_DRIFT_SEC;
DexcomApiContract.MIN_BG_VALUE = MIN_BG_VALUE;
DexcomApiContract.MAX_BG_VALUE = MAX_BG_VALUE;
DexcomApiContract.PROBE_ACCEPTED_CODES = PROBE_ACCEPTED_CODES;
DexcomApiContract.AUTH_PROBE_ACCEPTED_CODES = AUTH_PROBE_ACCEPTED_CODES;
DexcomApiContract.TRANSIENT_WCF_FAULT_CODES = TRANSIENT_WCF_FAULT_CODES;
DexcomApiContract.isValidRegion = isValidRegion;
DexcomApiContract.normalizeRegion = normalizeRegion;
DexcomApiContract.getApplicationId = getApplicationId;
DexcomApiContract.isHtmlResponse = isHtmlResponse;
DexcomApiContract.isJsonContentType = isJsonContentType;
DexcomApiContract.parseWcfFault = parseWcfFault;
DexcomApiContract.parseDexcomTrend = parseDexcomTrend;
DexcomApiContract.parseDexcomTimestamp = parseDexcomTimestamp;

module.exports = {
  DexcomApiContract: DexcomApiContract,
  CONTRACT_VERSION: CONTRACT_VERSION,
  DISPLAY_VERSION: DISPLAY_VERSION,
  APPLICATION_ID: APPLICATION_ID,
  APPLICATION_ID_JP: APPLICATION_ID_JP,
  REGION_APPLICATION_IDS: REGION_APPLICATION_IDS,
  ZERO_UUID: ZERO_UUID,
  PROBE_SESSION_ID: PROBE_SESSION_ID,
  REGION_HOSTS: REGION_HOSTS,
  MIN_VALID_TS: MIN_VALID_TS,
  MAX_FUTURE_DRIFT_SEC: MAX_FUTURE_DRIFT_SEC,
  MIN_BG_VALUE: MIN_BG_VALUE,
  MAX_BG_VALUE: MAX_BG_VALUE,
  PROBE_ACCEPTED_CODES: PROBE_ACCEPTED_CODES,
  AUTH_PROBE_ACCEPTED_CODES: AUTH_PROBE_ACCEPTED_CODES,
  TRANSIENT_WCF_FAULT_CODES: TRANSIENT_WCF_FAULT_CODES,
  isValidRegion: isValidRegion,
  normalizeRegion: normalizeRegion,
  getApplicationId: getApplicationId,
  isHtmlResponse: isHtmlResponse,
  isJsonContentType: isJsonContentType,
  parseWcfFault: parseWcfFault,
  parseDexcomTrend: parseDexcomTrend,
  parseDexcomTimestamp: parseDexcomTimestamp
};
