'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const pkg = require('../package.json');
const {
  DexcomApiContract,
  APPLICATION_ID,
  APPLICATION_ID_JP,
  REGION_APPLICATION_IDS,
  getApplicationId,
  isHtmlResponse
} = require('../src/plugin/dexcom_api_contract');
const { DexcomShareClient } = require('../src/plugin/dexcom_share_client');
const { DexcomAuthFlow } = require('../src/plugin/dexcom_auth_flow');
const { CredentialVault } = require('../src/plugin/credential_vault');
const { SyncTelemetryStore } = require('../src/plugin/sync_telemetry_store');
const { GlucoseRingCache } = require('../src/plugin/glucose_ring_cache');
const { GlucoseSyncService } = require('../src/plugin/glucose_sync_service');
const { GlucoseSourcePresenter } = require('../src/plugin/glucose_source_presenter');
const { PluginConfigController } = require('../src/plugin/plugin_config_controller');
const { ReachabilityGuard } = require('../src/plugin/reachability_guard');
const { SecretRedactor } = require('../src/plugin/secret_redactor');
const checkDexcomApi = require('../scripts/check_dexcom_api');

function createMemoryStorage() {
  const map = new Map();
  return {
    getItem(k) {
      return map.has(k) ? map.get(k) : null;
    },
    setItem(k, v) {
      map.set(k, String(v));
    },
    removeItem(k) {
      map.delete(k);
    },
    _map: map
  };
}

function createMemorySecureStorage(opts) {
  opts = opts || {};
  const map = new Map();
  return {
    failWrites: Boolean(opts.failWrites),
    getItem(k) {
      return Promise.resolve(map.has(k) ? map.get(k) : null);
    },
    setItem(k, v) {
      if (this.failWrites) {
        return Promise.reject(new Error('Keystore locked'));
      }
      map.set(k, String(v));
      return Promise.resolve();
    },
    _map: map
  };
}

function createHarness(opts) {
  opts = opts || {};
  let nowMs = opts.nowMs || Date.parse('2026-06-15T15:00:00Z');
  const clock = {
    now: () => nowMs,
    advance: (ms) => { nowMs += ms; }
  };
  const storage = opts.storage || createMemoryStorage();
  const secure = opts.secureStorage || createMemorySecureStorage();
  const contract = new DexcomApiContract();
  const httpCalls = [];
  const http = opts.http || {
    postJson(url, host, body) {
      httpCalls.push({ url, host, body });
      if (typeof opts.onHttp === 'function') {
        return Promise.resolve(opts.onHttp({ url, host, body, calls: httpCalls }));
      }
      return Promise.resolve({
        status: 200,
        headers: { 'content-type': 'application/json' },
        bodyText: '[]'
      });
    }
  };
  const permState = Object.assign({
    'Internet/share2.dexcom.com': 'granted',
    'Internet/shareous1.dexcom.com': 'granted',
    'Internet/share.dexcom.jp': 'granted'
  }, opts.permissions || {});
  const permissionsPort = {
    query(name) {
      return Promise.resolve(permState[name] || 'granted');
    }
  };
  const reach = new ReachabilityGuard({ contract, permissionsPort });
  const vault = new CredentialVault({ secureStorage: secure, contract });
  const telemetry = new SyncTelemetryStore({ storage });
  const client = new DexcomShareClient({ contract, http });
  const authFlow = new DexcomAuthFlow({ client, clock });
  const cache = new GlucoseRingCache({ storage });
  const sync = new GlucoseSyncService({
    vault,
    telemetry,
    authFlow,
    client,
    cache,
    reach,
    clock,
    contract
  });
  const presenter = new GlucoseSourcePresenter({ apiVersionShort: contract.displayVersion });
  const refreshCalls = [];
  const host = {
    refreshSources(keys) {
      refreshCalls.push(keys);
    }
  };
  const controller = new PluginConfigController({
    sync,
    presenter,
    reach,
    host,
    contract,
    clock
  });

  function sendConfig(msg) {
    return new Promise((resolve) => {
      controller.handleMessage(msg, resolve);
    });
  }

  return {
    clock,
    storage,
    secure,
    contract,
    http,
    httpCalls,
    permState,
    reach,
    vault,
    telemetry,
    client,
    authFlow,
    cache,
    sync,
    presenter,
    refreshCalls,
    controller,
    sendConfig
  };
}

describe('Pebble Dexcom Plugin v1.0.1 regressions (items 12-23)', () => {
  it('bumps package.json version to 1.0.1', () => {
    assert.equal(pkg.version, '1.0.1');
  });

  it('Item 12: maps Japan applicationId distinctly and passes region through client and CLI canary', async () => {
    const contract = new DexcomApiContract();
    assert.equal(APPLICATION_ID, 'd89443d2-327c-4a6f-89e5-496bbb0317db');
    assert.equal(APPLICATION_ID_JP, 'd8665ade-9673-4e27-9ff6-92db4ce13d13');
    assert.equal(REGION_APPLICATION_IDS.us, APPLICATION_ID);
    assert.equal(REGION_APPLICATION_IDS.ous, APPLICATION_ID);
    assert.equal(REGION_APPLICATION_IDS.jp, APPLICATION_ID_JP);
    assert.equal(getApplicationId('us'), APPLICATION_ID);
    assert.equal(getApplicationId('ous'), APPLICATION_ID);
    assert.equal(getApplicationId('jp'), APPLICATION_ID_JP);
    assert.equal(contract.getApplicationId('jp'), APPLICATION_ID_JP);
    assert.equal(contract.getAuthProbePayload('jp').applicationId, APPLICATION_ID_JP);
    assert.equal(contract.getAuthProbePayload('us').applicationId, APPLICATION_ID);
    assert.equal(contract.getAuthProbePayload('ous').applicationId, APPLICATION_ID);

    const calls = [];
    const client = new DexcomShareClient({
      contract,
      http: {
        postJson(url, host, body) {
          calls.push({ url, host, body });
          if (url.includes('ReadPublisherLatestGlucoseValues')) {
            return Promise.resolve({
              status: 500,
              headers: { 'content-type': 'application/json' },
              bodyText: JSON.stringify({ Code: 'SessionIdNotFound', Message: 'Session not found' })
            });
          }
          return Promise.resolve({
            status: 200,
            headers: { 'content-type': 'application/json' },
            bodyText: JSON.stringify('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa')
          });
        }
      }
    });

    await client.authenticateAccount('jp', 'user', 'pass');
    await client.loginByAccountId('jp', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'pass');
    await client.probeEndpointContract('jp');

    assert.equal(calls[0].body.applicationId, APPLICATION_ID_JP);
    assert.equal(calls[1].body.applicationId, APPLICATION_ID_JP);
    assert.equal(calls[3].body.applicationId, APPLICATION_ID_JP);

    // Verify scripts/check_dexcom_api.js passes region into getAuthProbePayload
    const origFetch = globalThis.fetch;
    const origStdoutWrite = process.stdout.write;
    const fetchBodies = [];
    globalThis.fetch = async (url, init) => {
      if (init && init.body) {
        fetchBodies.push(JSON.parse(init.body));
      }
      if (String(url).includes('ReadPublisherLatestGlucoseValues')) {
        return {
          status: 500,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify({ Code: 'SessionIdNotFound', Message: 'bad session' })
        };
      }
      return {
        status: 500,
        headers: new Headers({ 'content-type': 'application/json' }),
        text: async () => JSON.stringify({ Code: 'AccountPasswordInvalid', Message: 'bad pw' })
      };
    };
    process.stdout.write = () => true;
    try {
      const exitCode = await checkDexcomApi.runCheck('jp');
      assert.equal(exitCode, 0);
      assert.equal(fetchBodies.length, 1);
      assert.equal(fetchBodies[0].applicationId, APPLICATION_ID_JP);
    } finally {
      globalThis.fetch = origFetch;
      process.stdout.write = origStdoutWrite;
    }
  });

  it('Item 13: emits accountEpoch-scoped instanceId in GlucoseSourcePresenter.toEnvelope()', () => {
    const presenter = new GlucoseSourcePresenter({ apiVersionShort: 'v2.0' });
    const nowMs = Date.parse('2026-06-15T15:00:00Z');
    const env0 = presenter.toEnvelope({ status: 'setup', configured: false, apiCompatible: true }, null, nowMs);
    assert.equal(env0.instances[0].instanceId, 'primary-0');

    const env2 = presenter.toEnvelope({ status: 'ok', configured: true, accountEpoch: 2, apiCompatible: true, readings: [] }, null, nowMs);
    assert.equal(env2.instances[0].instanceId, 'primary-2');
  });

  it('Item 14: disconnect() keeps initialized:false until clearVault resolves and retries on next boot/call', async () => {
    const h = createHarness({
      onHttp({ url }) {
        if (url.includes('AuthenticatePublisherAccount')) {
          return { status: 200, headers: { 'content-type': 'application/json' }, bodyText: '"11111111-2222-3333-4444-555555555555"' };
        }
        if (url.includes('LoginPublisherAccountById')) {
          return { status: 200, headers: { 'content-type': 'application/json' }, bodyText: '"66666666-7777-8888-9999-aaaaaaaaaaaa"' };
        }
        return { status: 200, headers: { 'content-type': 'application/json' }, bodyText: '[]' };
      }
    });

    const connReply = await h.sendConfig({ type: 'connect', region: 'us', username: 'alice', password: 'secret' });
    assert.equal(connReply.ok, true);
    assert.equal(h.telemetry.load(h.clock.now()).accountEpoch, 1);

    // Simulate Keystore rejecting clearVault during disconnect
    h.secure.failWrites = true;
    const discFailReply = await h.sendConfig({ type: 'disconnect' });
    assert.equal(discFailReply.ok, false);
    assert.equal(discFailReply.code, 'disconnect_pending');
    assert.equal(discFailReply.state, null);

    // Telemetry must have bumped epoch and initialized:false while vault still has epoch 1
    const pendingTel = h.telemetry.load(h.clock.now());
    assert.equal(pendingTel.initialized, false);
    assert.equal(pendingTel.configured, false);
    assert.equal(pendingTel.accountEpoch, 2);
    const oldVault = await h.vault.readVault();
    assert.equal(oldVault.accountEpoch, 1);
    assert.equal(oldVault.username, 'alice');

    // Now Keystore recovers; next status call retries clearVault, flips initialized:true, and notifies sources
    h.secure.failWrites = false;
    const beforeNotifyCount = h.refreshCalls.length;
    const statusReply = await h.sendConfig({ type: 'status' });
    assert.equal(statusReply.ok, true);
    assert.equal(statusReply.state.configured, false);
    assert.equal(h.telemetry.load(h.clock.now()).initialized, true);
    assert.equal(h.refreshCalls.length, beforeNotifyCount + 1);

    const clearedVault = await h.vault.readVault();
    assert.equal(clearedVault.accountEpoch, 2);
    assert.equal(clearedVault.username, '');
    assert.equal(clearedVault.password, '');
  });

  it('Item 15: resets backfillCoveredSinceTs across >6.5h gaps and heals internal >10m gaps / manual refresh', async () => {
    const storage = createMemoryStorage();
    const cache = new GlucoseRingCache({ storage });
    const t0 = 1780000000;

    // Initial full 365m fetch at t0
    const s1 = cache.mergeReadings(1, [{ ts: t0 - 60, value: 120, trend: 4 }], t0, 365, t0);
    assert.equal(s1.backfillCoveredUntilTs, t0);
    assert.equal(cache.needsBackfill(s1, t0), false);

    // Jump 7 hours ahead (>6.5h retention so previous readings expire -> prevLatestTs === 0)
    const t7h = t0 + 7 * 3600;
    const s2 = cache.mergeReadings(1, [{ ts: t7h - 60, value: 115, trend: 4 }], t7h, 20, t7h);
    assert.equal(s2.backfillCoveredSinceTs, t7h - 20 * 60);
    assert.equal(s2.backfillCoveredUntilTs, t7h);
    assert.equal(cache.needsBackfill(s2, t7h), true);

    // Unverified internal >10m gap created by a delta merge triggers 365m / 72 planFetch once,
    // then stops looping once verified by a 365m backfill (e.g. genuine sensor warmup gap).
    const tGap = t7h + 3600;
    const tPrior = tGap - 1740;
    cache.mergeReadings(1, [{ ts: tGap - 1800, value: 105, trend: 4 }], tPrior, 365, tPrior);
    const s3 = cache.mergeReadings(1, [{ ts: tGap - 60, value: 110, trend: 4 }], tGap, 30, tGap);
    assert.equal(cache.needsBackfill(s3, tGap), false);
    assert.equal(cache.hasInternalGaps(s3, tGap), true);
    const gapPlan = cache.planFetch(s3, tGap, true);
    assert.deepEqual(gapPlan, { minutes: 365, maxCount: 72, isBackfill: true });

    const sHealed = cache.mergeReadings(
      1,
      [
        { ts: tGap - 60, value: 110, trend: 4 },
        { ts: tGap - 1800, value: 105, trend: 4 }
      ],
      tGap,
      365,
      tGap
    );
    assert.equal(sHealed.fullBackfillUntilTs, tGap);
    assert.equal(cache.hasInternalGaps(sHealed, tGap), false);
    assert.deepEqual(cache.planFetch(sHealed, tGap, true), { minutes: 20, maxCount: 3, isBackfill: false });

    // Subsequent normal delta fetch keeps older verified gap quiet (no perpetual backfill loop)
    const tNext = tGap + 300;
    const sNext = cache.mergeReadings(1, [{ ts: tNext - 60, value: 112, trend: 4 }], tNext, 20, tNext);
    assert.equal(cache.hasInternalGaps(sNext, tNext), false);
    assert.deepEqual(cache.planFetch(sNext, tNext, true), { minutes: 20, maxCount: 3, isBackfill: false });

    // Even without gaps, manual forceFullHistory (fromConfig: true) fetches 365m / 72
    const sNoGap = cache.mergeReadings(
      2,
      [
        { ts: tGap - 60, value: 110, trend: 4 },
        { ts: tGap - 360, value: 112, trend: 4 }
      ],
      tGap,
      365,
      tGap
    );
    assert.equal(cache.hasInternalGaps(sNoGap, tGap), false);
    assert.deepEqual(cache.planFetch(sNoGap, tGap, true), { minutes: 20, maxCount: 3, isBackfill: false });
    assert.deepEqual(cache.planFetch(sNoGap, tGap, true, { forceFullHistory: true }), { minutes: 365, maxCount: 72, isBackfill: true });
  });

  it('Item 16: classifies InvalidArgument on auth/login_by_id without applicationId as auth_error', () => {
    const contract = new DexcomApiContract();
    const authFault = contract.classifyFault(
      500,
      { 'content-type': 'application/json' },
      JSON.stringify({ Code: 'InvalidArgument', Message: 'Invalid username format' }),
      'auth'
    );
    assert.equal(authFault.kind, 'auth_error');
    assert.equal(authFault.isAuthFailure, true);
    assert.equal(authFault.isApiIncompatible, false);

    const loginByIdFault = contract.classifyFault(
      500,
      { 'content-type': 'application/json' },
      JSON.stringify({ Code: 'InvalidArgument', Message: 'Invalid password' }),
      'login_by_id'
    );
    assert.equal(loginByIdFault.kind, 'auth_error');
    assert.equal(loginByIdFault.isAuthFailure, true);
    assert.equal(loginByIdFault.isApiIncompatible, false);

    // InvalidArgument mentioning applicationId MUST remain api_incompatible
    const appIdFault = contract.classifyFault(
      500,
      { 'content-type': 'application/json' },
      JSON.stringify({ Code: 'InvalidArgument', Message: 'Invalid applicationId' }),
      'auth'
    );
    assert.equal(appIdFault.kind, 'api_incompatible');
    assert.equal(appIdFault.isApiIncompatible, true);
  });

  it('Item 17: read-only status does not mutate telemetry on permission transition and notifies sources; manual refresh always notifies', async () => {
    const h = createHarness({
      onHttp({ url }) {
        if (url.includes('AuthenticatePublisherAccount')) {
          return { status: 200, headers: { 'content-type': 'application/json' }, bodyText: '"11111111-2222-3333-4444-555555555555"' };
        }
        if (url.includes('LoginPublisherAccountById')) {
          return { status: 200, headers: { 'content-type': 'application/json' }, bodyText: '"66666666-7777-8888-9999-aaaaaaaaaaaa"' };
        }
        const wt = '/Date(' + (h.clock.now() - 60000) + ')/';
        return {
          status: 200,
          headers: { 'content-type': 'application/json' },
          bodyText: JSON.stringify([{ WT: wt, Value: 118, Trend: 'Flat' }])
        };
      }
    });

    await h.sendConfig({ type: 'connect', region: 'us', username: 'alice', password: 'secret' });
    assert.equal(h.telemetry.load(h.clock.now()).lastErrorKind, '');

    // Revoke permission; status (allowNetwork: false) must NOT mutate stored telemetry, and must notify sources
    h.permState['Internet/share2.dexcom.com'] = 'denied';
    const beforeCalls = h.refreshCalls.length;
    const statusDenied = await h.sendConfig({ type: 'status' });
    assert.equal(statusDenied.state.statusCode, 'permission_denied');
    assert.equal(h.telemetry.load(h.clock.now()).lastErrorKind, '');
    assert.equal(h.refreshCalls.length, beforeCalls + 1);

    // Re-grant permission and manually refresh with unchanged reading -> still notifies sources
    h.permState['Internet/share2.dexcom.com'] = 'granted';
    h.clock.advance(10000);
    const beforeRefreshNotify = h.refreshCalls.length;
    const refreshReply = await h.sendConfig({ type: 'refresh' });
    assert.equal(refreshReply.ok, true);
    assert.equal(h.refreshCalls.length, beforeRefreshNotify + 1);
  });

  it('Item 18: exposes apiCheckedAtMs, emits apiCompatible:null when unchecked, and forwards probe_cooldown code', async () => {
    const h = createHarness({
      onHttp({ url }) {
        if (url.includes('ReadPublisherLatestGlucoseValues')) {
          return { status: 404, headers: { 'content-type': 'text/plain' }, bodyText: 'Not found' };
        }
        return { status: 404, headers: { 'content-type': 'text/plain' }, bodyText: 'Not found' };
      }
    });

    const initial = await h.sendConfig({ type: 'status' });
    assert.equal(initial.state.apiCheckedAtMs, 0);
    assert.equal(initial.state.apiCompatible, null);
    assert.equal(initial.state.apiStatusLong, '');

    const nowMs = h.clock.now();
    const envNull = h.presenter.toEnvelope({ status: 'setup', configured: false, apiCompatible: null, apiCheckedAtMs: 0 }, null, nowMs);
    assert.equal(envNull.instances[0].properties.api_version.longText.text, 'Dexcom Share v2.0 (unchecked)');
    const envUncheckedZero = h.presenter.toEnvelope({ status: 'setup', configured: false, apiCompatible: true, apiCheckedAtMs: 0 }, null, nowMs);
    assert.equal(envUncheckedZero.instances[0].properties.api_version.longText.text, 'Dexcom Share v2.0 (unchecked)');
    const envCompatible = h.presenter.toEnvelope({ status: 'ok', configured: true, apiCompatible: true, apiCheckedAtMs: nowMs, readings: [] }, null, nowMs);
    assert.equal(envCompatible.instances[0].properties.api_version.longText.text, 'Dexcom Share v2.0 (compatible)');
    const envDrift = h.presenter.toEnvelope({ status: 'api_incompatible', configured: true, apiCompatible: false, apiCheckedAtMs: nowMs, readings: [] }, null, nowMs);
    assert.equal(envDrift.instances[0].properties.api_version.longText.text, 'Dexcom Share v2.0 (API drift)');

    const driftProbe = await h.sendConfig({ type: 'check_api_health', region: 'us' });
    assert.equal(driftProbe.ok, true);
    assert.equal(driftProbe.probe.compatible, false);

    // Immediate second check hits probe_cooldown and returns code: 'probe_cooldown'
    const cooldownProbe = await h.sendConfig({ type: 'check_api_health', region: 'us' });
    assert.equal(cooldownProbe.ok, false);
    assert.equal(cooldownProbe.code, 'probe_cooldown');
  });

  it('Item 19: reach for a different region does not inherit active region blocked banner', async () => {
    const h = createHarness({
      permissions: {
        'Internet/share2.dexcom.com': 'denied',
        'Internet/shareous1.dexcom.com': 'granted'
      },
      onHttp({ url }) {
        if (url.includes('AuthenticatePublisherAccount')) {
          return { status: 200, headers: { 'content-type': 'application/json' }, bodyText: '"11111111-2222-3333-4444-555555555555"' };
        }
        if (url.includes('LoginPublisherAccountById')) {
          return { status: 200, headers: { 'content-type': 'application/json' }, bodyText: '"66666666-7777-8888-9999-aaaaaaaaaaaa"' };
        }
        return { status: 200, headers: { 'content-type': 'application/json' }, bodyText: '[]' };
      }
    });

    // Put active region 'us' into blocked state
    h.permState['Internet/share2.dexcom.com'] = 'granted';
    await h.sendConfig({ type: 'connect', region: 'us', username: 'alice', password: 'secret' });
    h.permState['Internet/share2.dexcom.com'] = 'denied';

    const usReach = await h.sendConfig({ type: 'reach', region: 'us' });
    assert.equal(usReach.blocked.host, 'share2.dexcom.com');

    const ousReach = await h.sendConfig({ type: 'reach', region: 'ous' });
    assert.equal(ousReach.blocked, null);
  });

  it('Item 21: exempts non-WCF HTTP 401/403 in probes and detects XHTML / <?xml / <script / <meta captive portals', () => {
    const contract = new DexcomApiContract();

    for (const status of [401, 403]) {
      const readProbe = contract.validateProbeResponse(status, { 'content-type': 'text/plain' }, 'Unauthorized');
      assert.equal(readProbe.isTransient, true);
      assert.equal(readProbe.isApiIncompatible, false);
      assert.equal(readProbe.compatible, null);

      const authProbe = contract.validateAuthProbeResponse(status, { 'content-type': 'text/plain' }, 'Forbidden');
      assert.equal(authProbe.isTransient, true);
      assert.equal(authProbe.isApiIncompatible, false);
      assert.equal(authProbe.compatible, null);
    }

    assert.equal(isHtmlResponse({ 'content-type': 'application/xhtml+xml; charset=utf-8' }, 'body'), true);
    assert.equal(isHtmlResponse({}, '<?xml version="1.0"?><html/>'), true);
    assert.equal(isHtmlResponse({}, '<script>location.href="/login"</script>'), true);
    assert.equal(isHtmlResponse({}, '<meta http-equiv="refresh" content="0;url=/portal">'), true);
  });

  it('Item 22: avoids false no_data when initial connect read fails or after checkApiHealth clears drift on empty cache', async () => {
    let failReads = true;
    let probeShouldPass = false;
    const h = createHarness({
      onHttp({ url, body }) {
        if (url.includes('AuthenticatePublisherAccount')) {
          return { status: 200, headers: { 'content-type': 'application/json' }, bodyText: '"11111111-2222-3333-4444-555555555555"' };
        }
        if (url.includes('LoginPublisherAccountById')) {
          if (body && body.accountId === DexcomApiContract.PROBE_SESSION_ID) {
            if (probeShouldPass) {
              return { status: 500, headers: { 'content-type': 'application/json' }, bodyText: JSON.stringify({ Code: 'AccountPasswordInvalid' }) };
            }
            return { status: 404, headers: { 'content-type': 'text/plain' }, bodyText: 'Not found' };
          }
          return { status: 200, headers: { 'content-type': 'application/json' }, bodyText: '"66666666-7777-8888-9999-aaaaaaaaaaaa"' };
        }
        if (url.includes(DexcomApiContract.PROBE_SESSION_ID)) {
          if (probeShouldPass) {
            return { status: 500, headers: { 'content-type': 'application/json' }, bodyText: JSON.stringify({ Code: 'SessionIdNotFound' }) };
          }
          return { status: 404, headers: { 'content-type': 'text/plain' }, bodyText: 'Not found' };
        }
        if (failReads) {
          return { status: 503, headers: { 'content-type': 'text/plain' }, bodyText: 'Service unavailable' };
        }
        return { status: 200, headers: { 'content-type': 'application/json' }, bodyText: '[]' };
      }
    });

    // Connect succeeds while best-effort initial reading fetch fails -> must report network_error, NOT no_data
    const conn = await h.sendConfig({ type: 'connect', region: 'us', username: 'alice', password: 'secret' });
    assert.equal(conn.ok, true);
    assert.equal(conn.state.statusCode, 'network_error');

    // Trigger confirmed drift via health probe, then recover via health probe with empty cache
    const drift = await h.sendConfig({ type: 'check_api_health' });
    assert.equal(drift.state.statusCode, 'api_incompatible');

    probeShouldPass = true;
    h.clock.advance(20000);
    const recovered = await h.sendConfig({ type: 'check_api_health' });
    assert.equal(recovered.ok, true);
    assert.equal(recovered.state.apiCompatible, true);
    assert.equal(recovered.state.statusCode, 'network_error');
  });

  it('Item 23: short credentials do not corrupt static formatSyncMessage UI strings while raw errors remain redacted', async () => {
    const h = createHarness({
      onHttp() {
        return {
          status: 500,
          headers: { 'content-type': 'application/json' },
          bodyText: JSON.stringify({ Code: 'AccountPasswordInvalid', Message: 'Bad credentials' })
        };
      }
    });

    // Short 1-char username "a" and password "e" must NOT turn static auth_failed message into [REDACTED] soup
    const reply = await h.sendConfig({ type: 'connect', region: 'us', username: 'a', password: 'e' });
    assert.equal(reply.ok, false);
    assert.equal(reply.error, 'Invalid Dexcom Share username, password, or region.');

    // Raw error redaction still scrubs credentials on transport/log errors
    const redactor = new SecretRedactor();
    const scrubbed = redactor.scrubError(new Error('Failed for alice / mySecretPass!'), {
      username: 'alice',
      password: 'mySecretPass!'
    });
    assert.equal(scrubbed.message.includes('alice'), false);
    assert.equal(scrubbed.message.includes('mySecretPass!'), false);
  });

  it('Item 23: src/config.html contains zero em-dashes or en-dashes', () => {
    const html = fs.readFileSync(path.join(__dirname, '..', 'src', 'config.html'), 'utf8');
    assert.equal(/[\u2013\u2014]/.test(html), false);
  });
});
