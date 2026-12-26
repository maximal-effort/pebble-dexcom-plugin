'use strict';

class DexcomShareClient {
  constructor(opts) {
    opts = opts || {};
    this._contract = opts.contract;
    this._http = opts.http;
  }

  authenticateAccount(region, username, password) {
    var self = this;
    var url = this._contract.getAuthenticateUrl(region);
    var host = this._contract.getHost(region);
    var appId = typeof this._contract.getApplicationId === 'function'
      ? this._contract.getApplicationId(region)
      : this._contract.applicationId;
    var payload = {
      accountName: username,
      password: password,
      applicationId: appId
    };
    var secrets = { username: username, password: password };
    return this._http.postJson(url, host, payload, {
      secrets: secrets
    }).then(function (res) {
      var validated = self._contract.validateAuthResponse(res.status, res.headers, res.bodyText, 'auth');
      return {
        ok: validated.ok,
        accountId: validated.uuid || '',
        compatible: validated.compatible,
        isAuthFailure: validated.isAuthFailure,
        fault: validated.fault
      };
    });
  }

  loginByAccountId(region, accountId, password) {
    var self = this;
    var url = this._contract.getLoginByIdUrl(region);
    var host = this._contract.getHost(region);
    var appId = typeof this._contract.getApplicationId === 'function'
      ? this._contract.getApplicationId(region)
      : this._contract.applicationId;
    var payload = {
      accountId: accountId,
      password: password,
      applicationId: appId
    };
    var secrets = { accountId: accountId, password: password };
    return this._http.postJson(url, host, payload, {
      secrets: secrets
    }).then(function (res) {
      var validated = self._contract.validateAuthResponse(res.status, res.headers, res.bodyText, 'login_by_id');
      return {
        ok: validated.ok,
        sessionId: validated.uuid || '',
        compatible: validated.compatible,
        isAuthFailure: validated.isAuthFailure,
        fault: validated.fault
      };
    });
  }

  readLatestGlucose(region, sessionId, minutes, maxCount, nowSec, extraSecrets) {
    var self = this;
    var url = this._contract.getReadLatestUrl(region, sessionId, minutes, maxCount);
    var host = this._contract.getHost(region);
    var secrets = Object.assign({}, extraSecrets || {}, { sessionId: sessionId });
    return this._http.postJson(url, host, null, {
      secrets: secrets
    }).then(function (res) {
      var validated = self._contract.validateReadingsResponse(res.status, res.headers, res.bodyText, nowSec);
      return {
        ok: validated.ok,
        readings: validated.readings,
        isEmpty: validated.isEmpty,
        compatible: validated.compatible,
        fault: validated.fault
      };
    });
  }

  probeEndpointContract(region) {
    var self = this;
    var readUrl = this._contract.getProbeUrl(region);
    var host = this._contract.getHost(region);
    return this._http.postJson(readUrl, host, null).then(function (res) {
      var readProbe = self._contract.validateProbeResponse(res.status, res.headers, res.bodyText);
      if (readProbe.compatible !== true) {
        return Object.assign({ endpoint: 'read' }, readProbe);
      }
      var authUrl = self._contract.getLoginByIdUrl(region);
      var authPayload = self._contract.getAuthProbePayload(region);
      return self._http.postJson(authUrl, host, authPayload).then(function (authRes) {
        var authProbe = self._contract.validateAuthProbeResponse(authRes.status, authRes.headers, authRes.bodyText);
        return Object.assign({ endpoint: 'auth' }, authProbe);
      });
    });
  }
}

module.exports = {
  DexcomShareClient: DexcomShareClient
};
