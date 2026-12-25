'use strict';

var UUID_PATTERN = /[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}/gi;
var SESSION_QUERY_PATTERN = /(sessionId=)[^&\s"'`]+/gi;
var SESSION_QUERY_ENCODED_PATTERN = /(sessionId%3D)(?:%(?!26|20|22|27)[0-9a-f]{2}|[^&\s"'`%])+/gi;
var JSON_AUTH_KEY_PATTERN = /"(password|accountName|username|accountId|sessionId)"\s*:\s*"(?:\\.|[^"\\])*(?:"|$)/gi;
var JSON_AUTH_KEY_ESCAPED_PATTERN = /\\"(password|accountName|username|accountId|sessionId)\\"\s*:\s*\\"(?:\\\\(?:\\\\|\\"|[^"\\])|[^"\\])*(?:\\"|"|\\?$)/gi;

function resolveGlobalConsole() {
  try {
    return typeof console !== 'undefined' ? console : null;
  } catch (e) {
    return null;
  }
}

function collectSecretVariants(secrets) {
  var rawList = [];
  if (typeof secrets === 'string') {
    rawList.push(secrets);
  } else if (Array.isArray(secrets)) {
    for (var i = 0; i < secrets.length; i++) {
      if (typeof secrets[i] === 'string' && secrets[i].length > 0) {
        rawList.push(secrets[i]);
      }
    }
  } else if (secrets && typeof secrets === 'object') {
    var keys = ['username', 'password', 'accountName', 'accountId', 'sessionId'];
    for (var k = 0; k < keys.length; k++) {
      var val = secrets[keys[k]];
      if (typeof val === 'string' && val.length > 0) {
        rawList.push(val);
      }
    }
  }

  var seen = Object.create(null);
  var variants = [];
  function addVariant(v) {
    if (typeof v !== 'string' || v.length === 0) {
      return;
    }
    if (!seen[v]) {
      seen[v] = true;
      variants.push(v);
    }
  }

  for (var j = 0; j < rawList.length; j++) {
    var s = rawList[j];
    addVariant(s);
    try {
      var encoded = encodeURIComponent(s);
      addVariant(encoded);
      if (encoded.indexOf('%20') !== -1) {
        addVariant(encoded.split('%20').join('+'));
      }
    } catch (e) {
      // Ignore malformed surrogate sequences
    }
    try {
      var jsonEscaped = JSON.stringify(s);
      if (jsonEscaped && jsonEscaped.length >= 2) {
        addVariant(jsonEscaped.slice(1, -1));
      }
    } catch (e2) {
      // Ignore stringify errors
    }
  }

  variants.sort(function (a, b) {
    return b.length - a.length;
  });
  return variants;
}

class SecretRedactor {
  scrubText(text, secrets) {
    if (text === null || text === undefined) {
      return '';
    }
    var out = String(text);
    if (out.length === 0) {
      return out;
    }

    var variants = collectSecretVariants(secrets);
    for (var i = 0; i < variants.length; i++) {
      var token = variants[i];
      if (out.indexOf(token) !== -1) {
        out = out.split(token).join('[REDACTED]');
      }
    }

    out = out.replace(JSON_AUTH_KEY_PATTERN, '"$1":"[REDACTED]"');
    out = out.replace(JSON_AUTH_KEY_ESCAPED_PATTERN, '\\"$1\\":\\"[REDACTED]\\"');
    out = out.replace(SESSION_QUERY_PATTERN, '$1[REDACTED]');
    out = out.replace(SESSION_QUERY_ENCODED_PATTERN, '$1[REDACTED]');
    out = out.replace(UUID_PATTERN, '[REDACTED_UUID]');
    return out;
  }

  scrubError(err, secrets) {
    var rawMsg = (err && typeof err === 'object' && err.message !== undefined)
      ? String(err.message)
      : String(err || 'Error');
    var scrubbed = new Error(this.scrubText(rawMsg, secrets));
    if (err && typeof err === 'object') {
      if (typeof err.name === 'string' && err.name.length > 0) {
        scrubbed.name = err.name;
      }
      if (err.isRedirect) {
        scrubbed.isRedirect = true;
      }
      if (typeof err.code === 'string') {
        scrubbed.code = this.scrubText(err.code, secrets);
      }
      if (typeof err.status === 'number') {
        scrubbed.status = err.status;
      }
      if (typeof err.stack === 'string') {
        scrubbed.stack = this.scrubText(err.stack, secrets);
      }
    }
    return scrubbed;
  }
}

class RedactingLogger {
  constructor(consoleLike, redactor) {
    this._console = consoleLike || resolveGlobalConsole();
    this._redactor = redactor || new SecretRedactor();
  }

  _formatArg(arg) {
    if (arg instanceof Error || (arg && typeof arg === 'object' && typeof arg.message === 'string')) {
      return this._redactor.scrubError(arg).message;
    }
    if (typeof arg === 'string') {
      return this._redactor.scrubText(arg);
    }
    if (arg && typeof arg === 'object') {
      try {
        return this._redactor.scrubText(JSON.stringify(arg));
      } catch (e) {
        return this._redactor.scrubText(String(arg));
      }
    }
    return this._redactor.scrubText(String(arg));
  }

  _emit(level, args) {
    if (!this._console) {
      return;
    }
    var fn = typeof this._console[level] === 'function'
      ? this._console[level]
      : (typeof this._console.log === 'function' ? this._console.log : null);
    if (!fn) {
      return;
    }
    var parts = [];
    for (var i = 0; i < args.length; i++) {
      parts.push(this._formatArg(args[i]));
    }
    fn.call(this._console, parts.join(' '));
  }

  debug() { this._emit('debug', arguments); }
  info() { this._emit('info', arguments); }
  log() { this._emit('log', arguments); }
  warn() { this._emit('warn', arguments); }
  error() { this._emit('error', arguments); }
}

function maskUsername(user) {
  if (typeof user !== 'string') {
    return '';
  }
  var trimmed = user.replace(/^\s+|\s+$/g, '');
  if (trimmed.length === 0) {
    return '';
  }
  var atIdx = trimmed.indexOf('@');
  if (atIdx > 0 && atIdx < trimmed.length - 1) {
    var local = trimmed.slice(0, atIdx);
    var domain = trimmed.slice(atIdx + 1);
    var maskedLocal = local.charAt(0) + '***';
    var dotIdx = domain.lastIndexOf('.');
    var maskedDomain;
    if (dotIdx > 0 && dotIdx < domain.length - 1) {
      maskedDomain = domain.charAt(0) + '***' + domain.slice(dotIdx);
    } else {
      maskedDomain = domain.charAt(0) + '***';
    }
    return maskedLocal + '@' + maskedDomain;
  }
  if (trimmed.length === 1) {
    return '*';
  }
  if (trimmed.length <= 4) {
    return trimmed.charAt(0) + '***';
  }
  return trimmed.slice(0, 2) + '***' + trimmed.slice(-2);
}

module.exports = {
  SecretRedactor: SecretRedactor,
  RedactingLogger: RedactingLogger,
  maskUsername: maskUsername
};
