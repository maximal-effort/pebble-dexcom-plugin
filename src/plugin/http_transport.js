'use strict';

var SecretRedactor = require('./secret_redactor').SecretRedactor;

var MAX_RESPONSE_BYTES = 262144;
var VALID_HOST_REGEX = /^[a-z0-9.-]+$/i;

function resolveGlobalFetch() {
  try {
    return typeof fetch === 'function' ? fetch : null;
  } catch (e) {
    return null;
  }
}

class HttpTransport {
  constructor(opts) {
    opts = opts || {};
    this._fetch = opts.fetchFn || resolveGlobalFetch();
    this._redactor = opts.redactor || new SecretRedactor();
  }

  _validateHostAndUrl(url, expectedHost) {
    if (typeof expectedHost !== 'string' ||
        expectedHost.length === 0 ||
        !VALID_HOST_REGEX.test(expectedHost) ||
        expectedHost.indexOf('..') !== -1 ||
        expectedHost.charAt(0) === '.' ||
        expectedHost.charAt(expectedHost.length - 1) === '.') {
      throw new Error('Invalid expected HTTPS host');
    }
    var expectedPrefix = 'https://' + expectedHost + '/';
    if (typeof url !== 'string' ||
        url.indexOf(expectedPrefix) !== 0 ||
        /[\s\x00-\x1f\x7f]/.test(url)) {
      throw new Error('Request URL rejected: must match expected HTTPS host');
    }
    return expectedPrefix;
  }

  postJson(url, expectedHost, body, options) {
    options = options || {};
    var self = this;
    var secrets = options.secrets || null;
    var expectedPrefix;

    try {
      expectedPrefix = this._validateHostAndUrl(url, expectedHost);
    } catch (validationErr) {
      return Promise.reject(this._redactor.scrubError(validationErr, secrets));
    }

    if (typeof this._fetch !== 'function') {
      return Promise.reject(this._redactor.scrubError(new Error('HTTP fetch is unavailable'), secrets));
    }

    var serializedBody = '';
    var hasBody = false;
    if (body !== undefined && body !== null && body !== '') {
      serializedBody = (typeof body === 'string') ? body : JSON.stringify(body);
      hasBody = serializedBody.length > 0;
    }

    var headers = {
      'Accept': 'application/json'
    };
    if (hasBody) {
      headers['Content-Type'] = 'application/json';
    }
    if (options.headers) {
      Object.assign(headers, options.headers);
    }

    var init = {
      method: 'POST',
      headers: headers,
      redirect: 'error'
    };
    if (hasBody) {
      init.body = serializedBody;
    }

    // Never touch setTimeout/clearTimeout/AbortController: libpebble3 Android LOCKDOWN_JS
    // installs throwing getters for them and enforces request timeouts natively in FetchJs.kt.
    return Promise.resolve().then(function () {
      return self._fetch(url, init);
    }).then(function (response) {
      if (!response || typeof response.status !== 'number') {
        throw new Error('Malformed HTTP response');
      }
      if (response.status >= 300 && response.status < 400) {
        var redirErr = new Error('HTTP redirect rejected');
        redirErr.isRedirect = true;
        redirErr.code = 'http_redirect';
        redirErr.status = response.status;
        throw redirErr;
      }
      if (typeof response.url === 'string' && response.url.length > 0) {
        if (response.url.indexOf(expectedPrefix) !== 0) {
          var originErr = new Error('HTTP response origin mismatch');
          originErr.isRedirect = true;
          originErr.code = 'http_redirect';
          throw originErr;
        }
      }
      return Promise.resolve(response.text()).then(function (bodyText) {
        var text = typeof bodyText === 'string' ? bodyText : String(bodyText || '');
        if (text.length > MAX_RESPONSE_BYTES) {
          var sizeErr = new Error('HTTP response exceeded maximum size');
          sizeErr.code = 'response_too_large';
          throw sizeErr;
        }
        return {
          status: response.status,
          headers: response.headers || null,
          bodyText: text
        };
      });
    }).catch(function (err) {
      var scrubbed = self._redactor.scrubError(err, secrets);
      if (!scrubbed.isRedirect) {
        var msg = String(scrubbed.message || '');
        var rawCauseMsg = (err && err.cause && err.cause.message) ? String(err.cause.message) : '';
        var causeMsg = rawCauseMsg ? self._redactor.scrubText(rawCauseMsg, secrets) : '';
        if (/redirect/i.test(msg) || /redirect/i.test(causeMsg)) {
          scrubbed.isRedirect = true;
          scrubbed.code = 'http_redirect';
        }
      }
      throw scrubbed;
    });
  }
}

HttpTransport.MAX_RESPONSE_BYTES = MAX_RESPONSE_BYTES;

module.exports = {
  HttpTransport: HttpTransport,
  MAX_RESPONSE_BYTES: MAX_RESPONSE_BYTES
};
