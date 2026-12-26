'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const harness = require('./harness');
const { validateSourceEnvelope } = require('./shape_validator');

const ALL_PROPS = ['name', 'provider', 'status', 'value', 'trend', 'delta', 'time', 'history', 'api_version'];

async function connectDefault(h, overrides) {
    const msg = Object.assign({
        type: 'connect',
        region: h.dexcom.region,
        username: h.dexcom.username,
        password: h.dexcom.password
    }, overrides || {});
    const res = await h.config(msg);
    assert.equal(res.ok, true, 'expected connect() ok: ' + JSON.stringify(res));
    return res;
}

describe('Pebble Dexcom Plugin — Security, Concurrency & Transport Hardening', () => {
    it('ZERO_UUID no-fallback double-auth fix and immutable authLock', async () => {
        const h = harness.create();
        const t0 = h.clock.nowSec();
        h.dexcom.seedReadings([{ ts: t0 - 30, value: 115, trend: 4 }]);
        await connectDefault(h);

        // Advance so cache is due, invalidate session, and return ZERO_UUID on LoginPublisherAccountById
        h.clock.advance(320_000);
        h.dexcom.invalidateSession();
        h.dexcom.enqueue('LoginPublisherAccountById', {
            status: 200,
            headers: { 'content-type': 'application/json; charset=utf-8' },
            body: JSON.stringify(harness.ZERO_UUID)
        });
        h.dexcom.resetCalls();

        const res = await h.source('health', 'glucose', { properties: ALL_PROPS });
        const inst = validateSourceEnvelope(res.data, { nowMs: h.clock.now(), requestedProps: ALL_PROPS });
        assert.equal(inst.properties.status.shortText.text, 'auth');
        assert.equal(
            h.dexcom.calls('AuthenticatePublisherAccount').length,
            0,
            'ZERO_UUID on LoginPublisherAccountById MUST NOT fall back to AuthenticatePublisherAccount'
        );

        // Immutable authLock: subsequent source() and action('refresh') make 0 HTTP calls and 0 Keystore IPCs
        h.clock.advance(400_000);
        h.dexcom.resetCalls();
        h.resetMetrics();

        const lockedSrc = await h.source('health', 'glucose', { properties: ALL_PROPS });
        assert.equal(lockedSrc.data.instances[0].properties.status.shortText.text, 'auth');
        assert.equal(h.dexcom.calls().length, 0, 'authLock must prevent all HTTP calls in source()');
        assert.equal(h.metrics.secureReadCount, 0, 'authLock fast path must do 0 Keystore IPCs');

        const lockedAct = await h.action('refresh', {});
        assert.ok(lockedAct.ok);
        assert.deepEqual(lockedAct.ok.refreshed, []);
        assert.equal(h.dexcom.calls().length, 0, 'authLock must prevent all HTTP calls in action(refresh)');
    });

    it('falls back to AuthenticatePublisherAccount ONLY on account_stale (AccountNotFound)', async () => {
        const h = harness.create();
        const t0 = h.clock.nowSec();
        h.dexcom.seedReadings([{ ts: t0 - 30, value: 115, trend: 4 }]);
        await connectDefault(h);

        h.clock.advance(320_000);
        h.dexcom.invalidateSession();
        h.dexcom.addReading(h.clock.nowSec() - 10, 128, 3);
        h.dexcom.enqueue('LoginPublisherAccountById', {
            status: 500,
            body: { Code: 'AccountNotFound', Message: 'Account ID stale' }
        });
        h.dexcom.resetCalls();

        const res = await h.source('health', 'glucose', { properties: ALL_PROPS });
        const inst = validateSourceEnvelope(res.data, { nowMs: h.clock.now(), requestedProps: ALL_PROPS, isFreshOk: true });
        assert.equal(inst.properties.status.shortText.text, 'ok');
        assert.equal(inst.properties.value.numericValue.value, 128);
        assert.equal(h.dexcom.calls('AuthenticatePublisherAccount').length, 1, 'account_stale should re-authenticate once');
    });

    it('SSO_AuthenticateMaxAttemptsExceeded enforces 5-minute (300s) lockout cooldown', async () => {
        const h = harness.create();
        h.dexcom.enqueue('AuthenticatePublisherAccount', {
            status: 500,
            body: { Code: 'SSO_AuthenticateMaxAttemptsExceeded', Message: 'Max attempts exceeded' }
        });

        const fail1 = await h.config({
            type: 'connect',
            region: 'us',
            username: h.dexcom.username,
            password: 'WrongPassword123'
        });
        assert.equal(fail1.ok, false);
        assert.ok(fail1.state.lockoutRemainingSec >= 295, 'must set ~300s lockout cooldown');

        // Retry 60s later -> blocked locally with 0 HTTP calls
        h.clock.advance(60_000);
        h.dexcom.resetCalls();
        const fail2 = await h.config({
            type: 'connect',
            region: 'us',
            username: h.dexcom.username,
            password: h.dexcom.password
        });
        assert.equal(fail2.ok, false);
        assert.equal(h.dexcom.calls().length, 0, 'active lockout cooldown must make 0 HTTP calls');
        assert.ok(fail2.state.lockoutRemainingSec >= 230);

        // Advance past 300s -> allowed again
        h.clock.advance(250_000);
        h.dexcom.seedReadings([{ ts: h.clock.nowSec() - 30, value: 105, trend: 4 }]);
        const okRes = await connectDefault(h);
        assert.equal(okRes.state.configured, true);
        assert.equal(okRes.state.lockoutRemainingSec, 0);
    });

    it('verify-before-commit leaves existing credentials & cache intact when connect() fails', async () => {
        const h = harness.create();
        const t0 = h.clock.nowSec();
        h.dexcom.seedReadings([{ ts: t0 - 30, value: 118, trend: 4 }]);
        await connectDefault(h);

        const vaultBefore = h.getSecureJson('dexcom_vault_v1');
        const ringBefore = h.getLocalJson('dexcom_ring_v1');

        const badConnect = await h.config({
            type: 'connect',
            region: 'us',
            username: 'alice@example.com',
            password: 'CompletelyWrongPassword!'
        });
        assert.equal(badConnect.ok, false);

        const vaultAfter = h.getSecureJson('dexcom_vault_v1');
        const ringAfter = h.getLocalJson('dexcom_ring_v1');
        assert.deepEqual(vaultAfter, vaultBefore, 'failed connect() must NOT mutate secureStorage vault');
        assert.deepEqual(ringAfter, ringBefore, 'failed connect() must NOT wipe existing GlucoseRingCache');
    });

    it('kill-safe disconnect() wipes localStorage synchronously BEFORE clearVault resolves', async () => {
        const h = harness.create();
        const t0 = h.clock.nowSec();
        h.dexcom.seedReadings([{ ts: t0 - 30, value: 118, trend: 4 }]);
        await connectDefault(h);

        assert.ok(h.getLocalJson('dexcom_ring_v1').readings.length > 0);

        const vaultGate = harness.createDeferred();
        let localRingAtSecureStart = 'UNSET';
        let localTelemetryAtSecureStart = 'UNSET';

        const intercept = (key, _val, apply) => {
            if (key === 'dexcom_vault_v1') {
                localRingAtSecureStart = h.getLocalJson('dexcom_ring_v1');
                localTelemetryAtSecureStart = h.getLocalJson('dexcom_telemetry_v1');
                return vaultGate.promise.then(() => {
                    if (apply) apply();
                });
            }
            if (apply) apply();
            return undefined;
        };
        h.secureHooks.onSet = intercept;
        h.secureHooks.onRemove = (key, apply) => intercept(key, null, apply);

        const disconnectPromise = h.config({ type: 'disconnect' });
        await h.clock.flushMicrotasks();

        // Even BEFORE secureStorage IPC completes, localStorage PHI must already be wiped!
        assert.equal(
            localRingAtSecureStart === null || (Array.isArray(localRingAtSecureStart.readings) && localRingAtSecureStart.readings.length === 0),
            true,
            'GlucoseRingCache must be wiped synchronously before clearVault resolves'
        );
        assert.equal(
            localTelemetryAtSecureStart === null || localTelemetryAtSecureStart.configured === false,
            true,
            'SyncTelemetryStore must mark unconfigured synchronously before clearVault resolves'
        );

        vaultGate.resolve();
        const res = await disconnectPromise;
        assert.equal(res.ok, true);
        assert.equal(res.state.configured, false);
    });

    it('concurrent _config_session disconnect/connect vs cold-start source() respects accountEpoch CAS', async () => {
        const h = harness.create();
        const t0 = h.clock.nowSec();
        h.dexcom.seedReadings([{ ts: t0 - 30, value: 110, trend: 4 }]);
        await connectDefault(h);

        const epoch1 = h.getSecureJson('dexcom_vault_v1').accountEpoch;

        // Advance so cold-start source() will hit the network for Account A
        h.clock.advance(320_000);
        const pausedFetch = harness.createDeferred();
        h.dexcom.enqueue('ReadPublisherLatestGlucoseValues', () => pausedFetch.promise);

        // Start cold-start source() (suspended mid-fetch for Account A)
        const staleSourcePromise = h.source('health', 'glucose', { properties: ALL_PROPS });
        await h.clock.flushMicrotasks();

        // Concurrently open _config_session and connect Account B (advancing accountEpoch)
        const cfgSession = h.openConfigSession();
        const bobAccountId = '22222222-3333-4444-8555-666666666666';
        const bobSessionId = 'cccccccc-dddd-4eee-8fff-111111111111';
        h.dexcom.setCredentials('bob@example.com', 'BobSecret!42', 'us', {
            accountId: bobAccountId,
            sessionId: bobSessionId
        });
        h.dexcom.seedReadings([{ ts: h.clock.nowSec() - 15, value: 155, trend: 3 }]);

        const bobConnect = await cfgSession.send({
            type: 'connect',
            region: 'us',
            username: 'bob@example.com',
            password: 'BobSecret!42'
        });
        assert.equal(bobConnect.ok, true);

        const epoch2 = h.getSecureJson('dexcom_vault_v1').accountEpoch;
        assert.ok(epoch2 > epoch1, 'connecting new account must increment accountEpoch');

        // Now release Account A's stale HTTP response with value 91
        pausedFetch.resolve({
            status: 200,
            body: [{
                WT: 'Date(' + ((h.clock.nowSec() - 10) * 1000) + ')',
                Value: 91,
                Trend: 'Flat'
            }]
        });
        await staleSourcePromise;
        cfgSession.close();

        // Account B's vault and ring cache must NOT be polluted by Account A's late response!
        const finalVault = h.getSecureJson('dexcom_vault_v1');
        assert.equal(finalVault.username, 'bob@example.com');
        assert.equal(finalVault.accountEpoch, epoch2);
        const finalRing = h.getLocalJson('dexcom_ring_v1');
        assert.equal(finalRing.accountEpoch, epoch2);
        assert.equal(finalRing.readings[0].value, 155, 'Account A reading (91) must NOT overwrite Account B reading (155)');
        assert.equal(finalRing.readings.some((r) => r.value === 91), false);
    });

    it('SecretRedactor scrubs ?sessionId=<uuid>, UUIDs, and credentials from fetch() errors and logs', async () => {
        const h = harness.create();
        const t0 = h.clock.nowSec();
        h.dexcom.seedReadings([{ ts: t0 - 30, value: 118, trend: 4 }]);
        await connectDefault(h);

        const leakedSession = h.dexcom.sessionId;
        const leakedUser = h.dexcom.username;
        const leakedPass = h.dexcom.password;

        h.clock.advance(320_000);
        h.dexcom.enqueue('ReadPublisherLatestGlucoseValues', {
            error: new TypeError(
                'Failed to fetch https://share2.dexcom.com/ShareWebServices/Services/Publisher/ReadPublisherLatestGlucoseValues?sessionId=' +
                leakedSession +
                '&minutes=20&maxCount=3 for ' + leakedUser + ' password=' + leakedPass
            )
        });

        const srcRes = await h.source('health', 'glucose', { properties: ALL_PROPS });
        assert.equal(srcRes.data.instances[0].properties.status.shortText.text, 'net');

        const allLogs = h.logs.join('\n') + '\n' + JSON.stringify(srcRes);
        assert.equal(allLogs.includes(leakedSession), false, 'sessionId UUID must NEVER leak in logs or responses');
        assert.equal(allLogs.includes(leakedUser), false, 'username must NEVER leak in logs or responses');
        assert.equal(allLogs.includes(leakedPass), false, 'password must NEVER leak in logs or responses');

        // Also verify SecretRedactor on connect() failure with password in thrown error
        h.dexcom.enqueue('AuthenticatePublisherAccount', {
            error: new Error('Network fail {"accountName":"' + leakedUser + '","password":"' + leakedPass + '"} ' + harness.DEFAULT_ACCOUNT_ID)
        });
        const cfgFail = await h.config({
            type: 'connect',
            region: 'us',
            username: leakedUser,
            password: leakedPass
        });
        assert.equal(cfgFail.ok, false);
        const cfgDump = JSON.stringify(cfgFail) + '\n' + h.logs.join('\n');
        assert.equal(cfgDump.includes(leakedPass), false, 'password must NEVER leak in config error');
        assert.equal(cfgDump.includes(harness.DEFAULT_ACCOUNT_ID), false, 'UUID must NEVER leak in config error');
    });

    it('rejects HTTP 30x redirects, passes redirect:error, tolerates empty/undefined response.url, and rejects mismatched response.url', async () => {
        const h = harness.create();
        const t0 = h.clock.nowSec();
        h.dexcom.seedReadings([{ ts: t0 - 30, value: 118, trend: 4 }]);
        await connectDefault(h);

        // Verify redirect: 'error' was passed on every fetch call
        for (const req of h.dexcom.calls()) {
            assert.equal(req.init.redirect, 'error', 'every fetch must pass redirect: "error"');
        }

        // HTTP 302 redirect -> rejected as network error
        h.clock.advance(320_000);
        h.dexcom.enqueue('ReadPublisherLatestGlucoseValues', { redirect: 'https://evil.example.com/steal', status: 302 });
        const redirRes = await h.source('health', 'glucose', { properties: ALL_PROPS });
        assert.equal(redirRes.data.instances[0].properties.status.shortText.text, 'net');

        // response.url === undefined -> tolerated!
        h.clock.advance(120_000);
        h.dexcom.responseUrlMode = 'undefined';
        h.dexcom.addReading(h.clock.nowSec() - 10, 121, 4);
        const undefRes = await h.source('health', 'glucose', { properties: ALL_PROPS });
        assert.equal(undefRes.data.instances[0].properties.status.shortText.text, 'ok');
        assert.equal(undefRes.data.instances[0].properties.value.numericValue.value, 121);

        // response.url === '' -> tolerated!
        h.clock.advance(320_000);
        h.dexcom.responseUrlMode = 'empty';
        h.dexcom.addReading(h.clock.nowSec() - 10, 126, 4);
        const emptyRes = await h.source('health', 'glucose', { properties: ALL_PROPS });
        assert.equal(emptyRes.data.instances[0].properties.status.shortText.text, 'ok');
        assert.equal(emptyRes.data.instances[0].properties.value.numericValue.value, 126);

        // response.url mismatch -> REJECTED!
        h.clock.advance(320_000);
        h.dexcom.responseUrlMode = 'mismatch';
        h.dexcom.addReading(h.clock.nowSec() - 10, 199, 4);
        const mismatchRes = await h.source('health', 'glucose', { properties: ALL_PROPS });
        assert.equal(mismatchRes.data.instances[0].properties.status.shortText.text, 'net');
        assert.notEqual(
            mismatchRes.data.instances[0].properties.value && mismatchRes.data.instances[0].properties.value.numericValue.value,
            199,
            'mismatched response.url payload must be rejected'
        );
    });

    it('multi-region ReachabilityGuard: allows prompt, blocks denied, safe when Pebble.permissions === undefined', async () => {
        // Case 1: OUS region with 'prompt' MUST be allowed to reach fetch() (triggers Pebble permission prompt)
        const h = harness.create();
        h.dexcom.setCredentials('ous-user@example.com', 'OusPass!123', 'ous');
        h.dexcom.seedReadings([{ ts: h.clock.nowSec() - 30, value: 114, trend: 4 }]);
        h.setPermission('Internet/share2.dexcom.com', 'denied'); // US denied shouldn't block OUS!
        h.setPermission('Internet/shareous1.dexcom.com', 'prompt');

        const ousConnect = await connectDefault(h, { region: 'ous' });
        assert.equal(ousConnect.ok, true, 'OUS region with "prompt" permission must be allowed to reach fetch()');
        assert.equal(ousConnect.blocked, null);
        assert.ok(h.dexcom.calls('shareous1.dexcom.com').length >= 1);
        assert.equal(h.dexcom.calls('share2.dexcom.com').length, 0);

        // Case 2: Active region 'denied' -> pre-blocked with 0 HTTP calls and status='denied'
        h.setPermission('Internet/shareous1.dexcom.com', 'denied');
        h.clock.advance(320_000);
        h.dexcom.resetCalls();
        h.resetMetrics();

        const deniedSrc = await h.source('health', 'glucose', { properties: ALL_PROPS });
        const instDenied = validateSourceEnvelope(deniedSrc.data, { nowMs: h.clock.now(), requestedProps: ALL_PROPS });
        assert.equal(instDenied.properties.status.shortText.text, 'denied');
        assert.equal(h.dexcom.calls().length, 0, 'denied permission must pre-block with 0 HTTP calls');
        assert.equal(h.metrics.secureReadCount, 0, 'denied permission must perform 0 Keystore IPCs');

        const reachDenied = await h.config({ type: 'reach', region: 'ous' });
        assert.equal(reachDenied.ok, true);
        assert.deepEqual(reachDenied.blocked, { host: 'shareous1.dexcom.com', sure: true });

        // Case 3: pypkjs mode (Pebble.permissions === undefined) works cleanly AND handles NotAllowedError
        const h2 = harness.create({ permissionsApi: false });
        h2.dexcom.seedReadings([{ ts: h2.clock.nowSec() - 30, value: 119, trend: 4 }]);
        const okNoPerms = await connectDefault(h2);
        assert.equal(okNoPerms.ok, true);

        h2.clock.advance(320_000);
        h2.dexcom.notAllowedHosts.add('share2.dexcom.com');
        const blockedRes = await h2.source('health', 'glucose', { properties: ALL_PROPS });
        assert.equal(blockedRes.data.instances[0].properties.status.shortText.text, 'denied');
    });

    it('PluginConfigController validates inputs (>256 chars, unknown types, invalid region) and enforces 15s check_api_health cooldown', async () => {
        const h = harness.create();

        // Unknown message type
        const badType = await h.config({ type: 'delete_everything' });
        assert.equal(badType.ok, false);

        // Oversized username (> 256 chars)
        const longUser = await h.config({
            type: 'connect',
            region: 'us',
            username: 'a'.repeat(257),
            password: 'validPassword'
        });
        assert.equal(longUser.ok, false);
        assert.equal(h.dexcom.calls().length, 0);

        // Oversized password (> 256 chars)
        const longPass = await h.config({
            type: 'connect',
            region: 'us',
            username: 'alice@example.com',
            password: 'p'.repeat(257)
        });
        assert.equal(longPass.ok, false);
        assert.equal(h.dexcom.calls().length, 0);

        // Invalid region / prototype pollution key
        const badRegion = await h.config({
            type: 'connect',
            region: '__proto__',
            username: 'alice@example.com',
            password: 'validPassword'
        });
        assert.equal(badRegion.ok, false);
        assert.equal(h.dexcom.calls().length, 0);

        // check_api_health 15s cooldown
        const probe1 = await h.config({ type: 'check_api_health', region: 'us' });
        assert.equal(probe1.ok, true);
        assert.equal(h.dexcom.calls('ReadPublisherLatestGlucoseValues').length, 1);

        h.clock.advance(5_000);
        h.dexcom.resetCalls();
        const probe2 = await h.config({ type: 'check_api_health', region: 'us' });
        assert.equal(h.dexcom.calls().length, 0, 'check_api_health within 15s cooldown must make 0 HTTP calls');
        assert.equal(probe2.ok, false);

        h.clock.advance(11_000); // total 16s
        const probe3 = await h.config({ type: 'check_api_health', region: 'us' });
        assert.equal(probe3.ok, true);
        assert.equal(h.dexcom.calls('ReadPublisherLatestGlucoseValues').length, 1);

        // Verify Pebble.refreshSources(['health/glucose']) called on connect/disconnect
        h.refreshed.length = 0;
        h.dexcom.seedReadings([{ ts: h.clock.nowSec() - 20, value: 110, trend: 4 }]);
        await connectDefault(h);
        assert.ok(
            h.refreshed.some((keys) => Array.isArray(keys) && keys.includes('health/glucose')),
            'connect must call Pebble.refreshSources(["health/glucose"])'
        );
    });

    it('disconnect() racing Pebble.permissions.query leaks 0 PHI and never resurrects configured telemetry', async () => {
        for (const resolvedPerm of ['granted', 'denied']) {
            const h = harness.create();
            h.dexcom.seedReadings([{ ts: h.clock.nowSec() - 30, value: 124, trend: 4 }]);
            await connectDefault(h);

            const permGate = harness.createDeferred();
            let hooked = false;
            h.permissionHooks.onQuery = () => {
                if (!hooked) {
                    hooked = true;
                    return permGate.promise;
                }
                return 'granted';
            };

            // Start cold-start source() which suspends on Pebble.permissions.query
            h.dexcom.resetCalls();
            const racingSource = h.source('health', 'glucose', { properties: ALL_PROPS });
            await h.clock.flushMicrotasks();

            // Concurrently disconnect() in _config_session while checkActiveRegion is suspended
            const cfg = h.openConfigSession();
            const discRes = await cfg.send({ type: 'disconnect' });
            assert.equal(discRes.ok, true);
            cfg.close();

            // Release the suspended permission query
            permGate.resolve(resolvedPerm);
            const srcRes = await racingSource;
            const inst = validateSourceEnvelope(srcRes.data, { nowMs: h.clock.now(), requestedProps: ALL_PROPS });
            assert.equal(inst.properties.status.shortText.text, 'setup', `post-disconnect source (${resolvedPerm}) must return setup`);
            assert.equal(inst.properties.value, undefined, 'must emit 0 PHI after disconnect');
            assert.equal(inst.properties.time, undefined, 'must emit 0 PHI time after disconnect');
            assert.equal(inst.properties.history, undefined, 'must emit 0 PHI history after disconnect');
            assert.equal(h.dexcom.calls().length, 0, 'must make 0 HTTP calls after disconnect');

            const finalTel = h.getLocalJson('dexcom_telemetry_v1');
            assert.equal(finalTel.configured, false, `telemetry must remain configured:false (${resolvedPerm}), never resurrected`);
        }
    });

    it('mid-IPC killed disconnect() prevents concurrent source() from sending disconnected credentials over HTTPS', async () => {
        const h = harness.create();
        h.dexcom.seedReadings([{ ts: h.clock.nowSec() - 30, value: 118, trend: 4 }]);
        await connectDefault(h);

        // Advance so cache is due for network fetch
        h.clock.advance(320_000);

        // Pause source() inside readVault() (simulating racing readVault before clearVault commits)
        const readVaultGate = harness.createDeferred();
        let pausedRead = false;
        h.secureHooks.onGet = (key, val) => {
            if (key === 'dexcom_vault_v1' && !pausedRead) {
                pausedRead = true;
                return readVaultGate.promise.then(() => val);
            }
            return val;
        };

        // Also hang clearVault so secureStorage still holds old epoch=1 record (simulating killed _config_session mid-IPC)
        const neverResolveClear = harness.createDeferred();
        h.secureHooks.onSet = (key) => {
            if (key === 'dexcom_vault_v1') {
                return neverResolveClear.promise;
            }
            return undefined;
        };
        h.secureHooks.onRemove = (key) => {
            if (key === 'dexcom_vault_v1') {
                return neverResolveClear.promise;
            }
            return undefined;
        };

        h.dexcom.resetCalls();
        const racingSource = h.source('health', 'glucose', { properties: ALL_PROPS });
        await h.clock.flushMicrotasks();

        // Start disconnect() — synchronously wipes localStorage and bumps accountEpoch, then hangs on clearVault
        const cfg = h.openConfigSession();
        cfg.send({ type: 'disconnect' }).catch(() => {});
        await h.clock.flushMicrotasks();

        // Release stale readVault() with the still-unwiped epoch=1 vault record
        readVaultGate.resolve();
        const srcRes = await racingSource;
        const inst = validateSourceEnvelope(srcRes.data, { nowMs: h.clock.now(), requestedProps: ALL_PROPS });
        assert.equal(inst.properties.status.shortText.text, 'setup');
        assert.equal(inst.properties.value, undefined);
        assert.equal(h.dexcom.calls().length, 0, 'MUST NOT send disconnected credentials over HTTPS after localStorage wipe');
        cfg.close();
    });

    it('CoreApp FetchJs.kt parity: timerless runtime, missing response.headers, bodyless POST omits Content-Type', async () => {
        const h = harness.create(); // timerless by default (setTimeout/clearTimeout undefined)
        h.dexcom.omitResponseHeaders = true;
        const t0 = h.clock.nowSec();
        h.dexcom.seedReadings([{ ts: t0 - 30, value: 121, trend: 4 }]);

        // Probe works without logging in, without timers, without response.headers, and without Content-Type
        const probeRes = await h.config({ type: 'check_api_health', region: 'us' });
        assert.equal(probeRes.ok, true, 'probe must succeed in CoreApp parity mode: ' + JSON.stringify(probeRes));
        assert.equal(probeRes.probe.compatible, true);
        assert.equal(probeRes.state.apiCompatible, null);

        const probeReq = h.dexcom.calls('ReadPublisherLatestGlucoseValues')[0];
        assert.equal(probeReq.query.sessionId, harness.PROBE_SESSION_ID);
        assert.equal(probeReq.rawBody, undefined);
        assert.equal(probeReq.headers['content-type'], undefined);

        // Full connect() works in CoreApp parity mode
        h.dexcom.resetCalls();
        const connRes = await connectDefault(h);
        assert.equal(connRes.state.configured, true);

        const authReq = h.dexcom.calls('AuthenticatePublisherAccount')[0];
        assert.equal(authReq.headers['content-type'], 'application/json');
        assert.equal(typeof authReq.rawBody, 'string');

        const loginReq = h.dexcom.calls('LoginPublisherAccountById')[0];
        assert.equal(loginReq.headers['content-type'], 'application/json');
        assert.equal(typeof loginReq.rawBody, 'string');

        const readReq = h.dexcom.calls('ReadPublisherLatestGlucoseValues')[0];
        assert.equal(readReq.rawBody, undefined);
        assert.equal(readReq.headers['content-type'], undefined);

        // Source read after cache expires succeeds with missing response.headers and timerless runtime
        h.clock.advance(320_000);
        h.dexcom.addReading(h.clock.nowSec() - 15, 129, 3);
        const srcRes = await h.source('health', 'glucose', { properties: ALL_PROPS });
        const inst = validateSourceEnvelope(srcRes.data, { nowMs: h.clock.now(), requestedProps: ALL_PROPS, isFreshOk: true });
        assert.equal(inst.properties.status.shortText.text, 'ok');
        assert.equal(inst.properties.value.numericValue.value, 129);
    });

    it('commitVaultIfEpoch prevents stale source() token write from overwriting disconnected vault', async () => {
        const { CredentialVault } = require('../src/plugin/credential_vault');
        const { DexcomApiContract } = require('../src/plugin/dexcom_api_contract');
        const store = new Map();
        const contract = new DexcomApiContract();
        const vault = new CredentialVault({
            contract,
            secureStorage: {
                getItem: async (k) => (store.has(k) ? store.get(k) : null),
                setItem: async (k, v) => { store.set(k, v); }
            }
        });

        await vault.clearVault(2);
        const res = await vault.commitVaultIfEpoch({
            version: 1,
            accountEpoch: 1,
            region: 'us',
            username: 'alice@example.com',
            password: 'OldPassword!',
            accountId: harness.DEFAULT_ACCOUNT_ID,
            sessionId: harness.DEFAULT_SESSION_ID,
            authLock: false
        }, 1);
        assert.equal(res.committed, false, 'stale epoch write must be aborted');
        const after = JSON.parse(store.get('dexcom_vault_v1'));
        assert.equal(after.accountEpoch, 2);
        assert.equal(after.username, '');
    });

    it('_ensureInitialized() enforces strict monotonic accountEpoch even when initialized === false', async () => {
        const h = harness.create();
        h.dexcom.seedReadings([{ ts: h.clock.nowSec() - 30, value: 118, trend: 4 }]);
        await connectDefault(h); // vault epoch = 1

        // Simulate killed disconnect/connect: telemetry initialized:false, accountEpoch:2, vault still epoch:1
        const tel = h.getLocalJson('dexcom_telemetry_v1');
        tel.initialized = false;
        tel.configured = false;
        tel.accountEpoch = 2;
        h.localStorageRaw.set('dexcom_telemetry_v1', JSON.stringify(tel));

        h.dexcom.resetCalls();
        const srcRes = await h.source('health', 'glucose', { properties: ALL_PROPS });
        const inst = validateSourceEnvelope(srcRes.data, { nowMs: h.clock.now(), requestedProps: ALL_PROPS });
        assert.equal(inst.properties.status.shortText.text, 'setup', 'must NOT resurrect epoch 1 credentials');
        assert.equal(h.dexcom.calls().length, 0, 'must make 0 HTTP calls');
        assert.equal(h.getSecureJson('dexcom_vault_v1').accountEpoch, 2, 'vault must be wiped forward to epoch 2');
        assert.equal(h.getSecureJson('dexcom_vault_v1').username, '');
    });

    it('strips PHI on auth_error/permission_denied/api_incompatible/no_data and honors explicit requestedProps filtering', async () => {
        const h = harness.create();
        const t0 = h.clock.nowSec();
        h.dexcom.seedReadings([{ ts: t0 - 30, value: 118, trend: 4 }]);
        await connectDefault(h);

        // Explicit properties: ['status'] omits PHI scalars, time, and history
        const statusOnly = await h.source('health', 'glucose', { properties: ['status'] });
        const pOnly = statusOnly.data.instances[0].properties;
        assert.equal(pOnly.status.shortText.text, 'ok');
        assert.equal(pOnly.value, undefined);
        assert.equal(pOnly.trend, undefined);
        assert.equal(pOnly.delta, undefined);
        assert.equal(pOnly.time, undefined);
        assert.equal(pOnly.history, undefined);

        // permission_denied emits zero PHI
        h.setPermission('Internet/share2.dexcom.com', 'denied');
        const deniedRes = await h.source('health', 'glucose', { properties: ALL_PROPS });
        const pDenied = deniedRes.data.instances[0].properties;
        assert.equal(pDenied.status.shortText.text, 'denied');
        assert.equal(pDenied.value, undefined);
        assert.equal(pDenied.time, undefined);
        assert.equal(pDenied.history, undefined);
        h.setPermission('Internet/share2.dexcom.com', 'granted');

        // auth_error emits zero PHI
        h.clock.advance(320_000);
        h.dexcom.invalidateSession();
        h.dexcom.enqueue('LoginPublisherAccountById', { status: 200, body: JSON.stringify(harness.ZERO_UUID) });
        const authRes = await h.source('health', 'glucose', { properties: ALL_PROPS });
        const pAuth = authRes.data.instances[0].properties;
        assert.equal(pAuth.status.shortText.text, 'auth');
        assert.equal(pAuth.value, undefined);
        assert.equal(pAuth.time, undefined);
        assert.equal(pAuth.history, undefined);
    });

    it('disconnect() preserves lockout, probe, and refresh rate-limit timestamps', async () => {
        const h = harness.create();
        h.dexcom.enqueue('AuthenticatePublisherAccount', {
            status: 500,
            body: { Code: 'SSO_AuthenticateMaxAttemptsExceeded', Message: 'Max attempts exceeded' }
        });
        await h.config({
            type: 'connect',
            region: 'us',
            username: h.dexcom.username,
            password: 'WrongPassword!'
        });
        await h.config({ type: 'check_api_health', region: 'us' });

        const beforeDisc = h.getLocalJson('dexcom_telemetry_v1');
        assert.ok(beforeDisc.lockoutUntilMs > h.clock.now());
        assert.ok(beforeDisc.lastHealthProbeMs > 0);

        await h.config({ type: 'disconnect' });
        const afterDisc = h.getLocalJson('dexcom_telemetry_v1');
        assert.equal(afterDisc.lockoutUntilMs, beforeDisc.lockoutUntilMs, 'disconnect must preserve lockoutUntilMs');
        assert.equal(afterDisc.lastHealthProbeMs, beforeDisc.lastHealthProbeMs, 'disconnect must preserve lastHealthProbeMs');
    });

    it('rejects unexpected keys on status/disconnect/refresh and returns static message on unexpected error', async () => {
        const h = harness.create();
        assert.equal((await h.config({ type: 'status', extra: 1 })).ok, false);
        assert.equal((await h.config({ type: 'disconnect', extra: 1 })).ok, false);
        assert.equal((await h.config({ type: 'refresh', extra: 1 })).ok, false);

        const engine = h.spawnEngine();
        const runtime = engine.require('index').createPluginRuntime({
            pebble: engine.Pebble,
            localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
            secureStorage: null,
            fetch: h.dexcom.fetch,
            clock: h.clock
        });
        runtime.sync.disconnect = () => Promise.reject(new Error('internal secret path /tmp/boom'));
        let reply = null;
        await runtime.handleConfig({ type: 'disconnect' }, (r) => { reply = r; });
        assert.equal(reply.ok, false);
        assert.equal(reply.code, 'disconnect_pending');
        assert.equal(reply.error, 'Could not clear saved credentials yet. Tap Disconnect again to retry.');

        runtime.sync.refresh = () => Promise.reject(new Error('internal secret path /tmp/boom'));
        let refreshErrReply = null;
        await runtime.handleConfig({ type: 'refresh' }, (r) => { refreshErrReply = r; });
        assert.equal(refreshErrReply.ok, false);
        assert.equal(refreshErrReply.error, 'Unexpected error. Please try again.');
    });
});
