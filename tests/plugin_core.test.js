'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const harness = require('./harness');
const { validateManifest, validateSourceEnvelope } = require('./shape_validator');

const ROOT = path.join(__dirname, '..');

const ALL_PROPS = ['name', 'provider', 'status', 'value', 'trend', 'delta', 'time', 'history', 'api_version'];

async function connectDefault(h) {
    const res = await h.config({
        type: 'connect',
        region: 'us',
        username: h.dexcom.username,
        password: h.dexcom.password
    });
    assert.equal(res.ok, true, 'expected default connect() to succeed: ' + JSON.stringify(res));
    return res;
}

describe('Pebble Dexcom Plugin — Core Engine & Contract', () => {
    it('package.json satisfies strict libpebble3 manifest schema', () => {
        validateManifest();
    });

    it('unconfigured setup state emits no PHI and uses 0 Keystore IPCs after initial hydration', async () => {
        const h = harness.create();
        const res1 = await h.source('health', 'glucose', { properties: ALL_PROPS });
        assert.ok(res1.data, 'expected source data');
        const inst1 = validateSourceEnvelope(res1.data, { nowMs: h.clock.now(), requestedProps: ALL_PROPS });
        assert.equal(inst1.properties.status.shortText.text, 'setup');
        assert.equal(inst1.properties.value, undefined);
        assert.equal(inst1.properties.trend, undefined);
        assert.equal(inst1.properties.delta, undefined);
        assert.equal(inst1.properties.time, undefined);
        assert.equal(inst1.properties.history, undefined);
        assert.equal(res1.data.validUntilMs, h.clock.now() + 300000);
        assert.equal(h.dexcom.calls().length, 0);

        // Second call must hit zero-Keystore-IPC fast path
        h.resetMetrics();
        const res2 = await h.source('health', 'glucose', { properties: ALL_PROPS });
        validateSourceEnvelope(res2.data, { nowMs: h.clock.now(), requestedProps: ALL_PROPS });
        assert.equal(h.metrics.secureReadCount, 0, 'setup state must perform 0 Keystore IPCs');
        assert.equal(h.metrics.localWriteCount, 0, 'unchanged setup state must perform 0 localStorage writes');
        assert.equal(h.dexcom.calls().length, 0);
    });

    it('fresh sync, lazy history gating, and validUntilMs clamping', async () => {
        const h = harness.create();
        const nowSec = h.clock.nowSec();
        h.dexcom.seedReadings([
            { ts: nowSec - 60, value: 118, trend: 4 },
            { ts: nowSec - 360, value: 114, trend: 4 },
            { ts: nowSec - 660, value: 110, trend: 3 }
        ]);
        await connectDefault(h);

        // Request WITHOUT history (e.g., Pebble Index 01 / simple complication)
        h.resetMetrics();
        h.dexcom.resetCalls();
        const noHist = await h.source('health', 'glucose');
        const instNoHist = validateSourceEnvelope(noHist.data, {
            nowMs: h.clock.now(),
            requestedProps: undefined,
            isFreshOk: true
        });
        assert.equal(instNoHist.properties.status.shortText.text, 'ok');
        assert.equal(instNoHist.properties.value.numericValue.value, 118);
        assert.equal(instNoHist.properties.value.shortText.text, '118');
        assert.equal(instNoHist.properties.delta.numericValue.value, 4);
        assert.equal(instNoHist.properties.time.timestamp.value, nowSec - 60);
        assert.equal(instNoHist.properties.history, undefined, 'history must be omitted when not requested');
        assert.equal(h.metrics.secureReadCount, 0, 'fresh cache hit must perform 0 Keystore IPCs');
        assert.equal(h.dexcom.calls().length, 0, 'fresh cache hit must make 0 HTTP calls');

        // Request WITH history
        h.resetMetrics();
        const withHist = await h.source('health', 'glucose', { properties: ALL_PROPS });
        const instWithHist = validateSourceEnvelope(withHist.data, {
            nowMs: h.clock.now(),
            requestedProps: ALL_PROPS,
            isFreshOk: true
        });
        assert.ok(instWithHist.properties.history, 'history must be present when requested');
        const series = instWithHist.properties.history.series;
        assert.equal(series.stepSec, 300);
        assert.equal(series.numericValue.unit, 'mg/dL');
        assert.equal(series.numericValue.min, undefined);
        assert.equal(series.numericValue.max, undefined);
        assert.equal(series.numericValue.values[series.numericValue.values.length - 1], 118);
        assert.equal(h.metrics.secureReadCount, 0, 'fresh cache hit with history must still do 0 Keystore IPCs');
    });

    it('sensor-phase toSeries() aligns on sensor phase and shifts trailing nulls when stale', async () => {
        const h = harness.create();
        const nowSec = h.clock.nowSec();
        // Arbitrary sensor phase offset (-47s) with a 1-bin missing gap at -647s
        const latestTs = nowSec - 47;
        h.dexcom.seedReadings([
            { ts: latestTs, value: 130, trend: 4 },
            { ts: latestTs - 300, value: 125, trend: 4 },
            { ts: latestTs - 900, value: 120, trend: 4 }
        ]);
        await connectDefault(h);

        const res1 = await h.source('health', 'glucose', { properties: ALL_PROPS });
        const s1 = validateSourceEnvelope(res1.data, { nowMs: h.clock.now(), requestedProps: ALL_PROPS, isFreshOk: true })
            .properties.history.series;
        // Anchor is latestTs (displayShift = 0 because age = 47s < 360s)
        const expectedEnd1 = s1.start + (s1.numericValue.values.length - 1) * 300;
        assert.equal(expectedEnd1, latestTs, 'series anchor must align to latest reading sensor phase');
        assert.deepEqual(s1.numericValue.values.slice(-4), [120, null, 125, 130]);

        // Advance 700s (stale > 360s and >= 600s) with Dexcom returning empty (warmup / no new data)
        h.dexcom.seedReadings([]);
        h.clock.advance(700_000);
        const res2 = await h.source('health', 'glucose', { properties: ALL_PROPS });
        const inst2 = validateSourceEnvelope(res2.data, { nowMs: h.clock.now(), requestedProps: ALL_PROPS });
        const s2 = inst2.properties.history.series;
        // age = 747s -> displayShift = floor(747 / 300) = 2 trailing null bins
        const expectedEnd2 = s2.start + (s2.numericValue.values.length - 1) * 300;
        assert.equal(expectedEnd2, latestTs + 600, 'anchor must shift forward by displayShift * 300');
        assert.deepEqual(s2.numericValue.values.slice(-6), [120, null, 125, 130, null, null]);
    });

    it('LOW (39) and HIGH (401) omit value.numericValue and suppress delta; delta also suppressed on bad gaps', async () => {
        const h = harness.create();
        let nowSec = h.clock.nowSec();

        // Case 1: LOW (39)
        h.dexcom.seedReadings([
            { ts: nowSec - 30, value: 39, trend: 6 },
            { ts: nowSec - 330, value: 48, trend: 6 }
        ]);
        await connectDefault(h);
        const lowRes = await h.source('health', 'glucose', { properties: ALL_PROPS });
        const lowInst = validateSourceEnvelope(lowRes.data, { nowMs: h.clock.now(), requestedProps: ALL_PROPS, isFreshOk: true });
        assert.equal(lowInst.properties.value.shortText.text, 'LOW');
        assert.equal(lowInst.properties.value.numericValue, undefined, 'LOW must omit value.numericValue');
        assert.equal(lowInst.properties.delta, undefined, 'delta must be omitted when current reading is LOW');
        const lowSeries = lowInst.properties.history.series.numericValue.values;
        assert.equal(lowSeries[lowSeries.length - 1], 39, 'history series retains raw integer 39');

        // Case 2: HIGH (401)
        h.clock.advance(310_000);
        nowSec = h.clock.nowSec();
        h.dexcom.seedReadings([
            { ts: nowSec - 20, value: 401, trend: 2 },
            { ts: nowSec - 320, value: 390, trend: 2 }
        ]);
        const highRes = await h.source('health', 'glucose', { properties: ALL_PROPS });
        const highInst = validateSourceEnvelope(highRes.data, { nowMs: h.clock.now(), requestedProps: ALL_PROPS, isFreshOk: true });
        assert.equal(highInst.properties.value.shortText.text, 'HIGH');
        assert.equal(highInst.properties.value.numericValue, undefined, 'HIGH must omit value.numericValue');
        assert.equal(highInst.properties.delta, undefined, 'delta must be omitted when current reading is HIGH');
        const highSeries = highInst.properties.history.series.numericValue.values;
        assert.equal(highSeries[highSeries.length - 1], 401, 'history series retains raw integer 401');

        // Case 3: Normal reading whose previous reading is HIGH (401) -> delta suppressed
        h.clock.advance(310_000);
        nowSec = h.clock.nowSec();
        h.dexcom.seedReadings([
            { ts: nowSec - 20, value: 380, trend: 5 },
            { ts: nowSec - 320, value: 401, trend: 2 }
        ]);
        const prevHighRes = await h.source('health', 'glucose', { properties: ALL_PROPS });
        const prevHighInst = validateSourceEnvelope(prevHighRes.data, { nowMs: h.clock.now(), requestedProps: ALL_PROPS, isFreshOk: true });
        assert.equal(prevHighInst.properties.value.numericValue.value, 380);
        assert.equal(prevHighInst.properties.delta, undefined, 'delta must be omitted when previous reading is HIGH');

        // Case 4: Normal readings with 600s gap (> 450s) -> delta suppressed
        const h2 = harness.create();
        const t2 = h2.clock.nowSec();
        h2.dexcom.seedReadings([
            { ts: t2 - 20, value: 120, trend: 4 },
            { ts: t2 - 620, value: 112, trend: 4 }
        ]);
        await connectDefault(h2);
        const gapRes = await h2.source('health', 'glucose', { properties: ALL_PROPS });
        const gapInst = validateSourceEnvelope(gapRes.data, { nowMs: h2.clock.now(), requestedProps: ALL_PROPS, isFreshOk: true });
        assert.equal(gapInst.properties.value.numericValue.value, 120);
        assert.equal(gapInst.properties.delta, undefined, 'delta must be omitted when reading gap > 450s');
    });

    it('10-minute scalar freshness cap omits value/trend/delta at >= 600s while keeping time + history', async () => {
        const h = harness.create();
        const startSec = h.clock.nowSec();
        const readingTs = startSec - 60;
        h.dexcom.seedReadings([
            { ts: readingTs, value: 115, trend: 4 },
            { ts: readingTs - 300, value: 112, trend: 4 }
        ]);
        await connectDefault(h);

        // Advance to age = 599s -> scalars STILL emitted
        h.clock.advance(539_000);
        const at599 = await h.source('health', 'glucose', { properties: ALL_PROPS });
        const inst599 = validateSourceEnvelope(at599.data, { nowMs: h.clock.now(), requestedProps: ALL_PROPS });
        assert.equal(inst599.properties.value.numericValue.value, 115);
        assert.ok(inst599.properties.trend, 'trend must still be present at 599s');
        assert.ok(inst599.properties.delta, 'delta must still be present at 599s');

        // Advance 1s to age = 600s -> scalars OMITTED, time + history KEPT
        h.clock.advance(1_000);
        const at600 = await h.source('health', 'glucose', { properties: ALL_PROPS });
        const inst600 = validateSourceEnvelope(at600.data, { nowMs: h.clock.now(), requestedProps: ALL_PROPS });
        assert.equal(inst600.properties.status.shortText.text, 'ok');
        assert.equal(inst600.properties.value, undefined, 'value must be omitted at >= 600s');
        assert.equal(inst600.properties.trend, undefined, 'trend must be omitted at >= 600s');
        assert.equal(inst600.properties.delta, undefined, 'delta must be omitted at >= 600s');
        assert.equal(inst600.properties.time.timestamp.value, readingTs, 'time must be preserved at >= 600s');
        assert.ok(inst600.properties.history, 'history must be preserved at >= 600s');
    });

    it('warmup 200 [] keeps status=ok while <6h readings remain and emits nodata only when 0 remain', async () => {
        const h = harness.create();
        const startSec = h.clock.nowSec();
        const readingTs = startSec - 120;
        h.dexcom.seedReadings([{ ts: readingTs, value: 122, trend: 4 }]);
        await connectDefault(h);

        // Sensor enters warmup: Dexcom returns 200 []
        h.dexcom.seedReadings([]);
        h.clock.advance(1000_000); // +1000s (~18m old, still < 6h)
        const warmupRes = await h.source('health', 'glucose', { properties: ALL_PROPS });
        const warmupInst = validateSourceEnvelope(warmupRes.data, { nowMs: h.clock.now(), requestedProps: ALL_PROPS });
        assert.equal(warmupInst.properties.status.shortText.text, 'ok', 'warmup with <6h readings must keep status=ok');
        assert.equal(warmupInst.properties.value, undefined);
        assert.equal(warmupInst.properties.time.timestamp.value, readingTs);
        assert.ok(warmupInst.properties.history);
        assert.ok(warmupRes.data.validUntilMs >= h.clock.now() + 300000, 'extended warmup > 900s should have >= 300s validUntilMs');

        // Advance past 6.5h so 0 readings remain in cache window
        h.clock.advance(24_000_000);
        const emptyRes = await h.source('health', 'glucose', { properties: ALL_PROPS });
        const emptyInst = validateSourceEnvelope(emptyRes.data, { nowMs: h.clock.now(), requestedProps: ALL_PROPS });
        assert.equal(emptyInst.properties.status.shortText.text, 'nodata', '0 readings remaining must emit status=nodata');
        assert.equal(emptyInst.properties.value, undefined);
        assert.equal(emptyInst.properties.time, undefined);
        assert.equal(emptyInst.properties.history, undefined);
    });

    it('backfillCoveredSinceTs poisoning guard, 15s backfill bypass, and new-sensor contiguous union', async () => {
        const h = harness.create();
        const startSec = h.clock.nowSec();
        const olderReading = { ts: startSec - 7200, value: 105, trend: 4 };
        const recentReading = { ts: startSec - 60, value: 118, trend: 4 };

        // Simulate connect() when initial 6h read timed out or returned empty, leaving only non-history state
        h.dexcom.seedReadings([recentReading, olderReading]);
        await connectDefault(h);

        // Corrupt/poison ring cache as if only a 20m non-history fetch had happened
        const ring = h.getLocalJson('dexcom_ring_v1');
        ring.backfillCoveredSinceTs = startSec - 1200; // only 20m covered!
        ring.readings = [{ ts: recentReading.ts, value: 118, trend: 4 }];
        h.localStorageRaw.set('dexcom_ring_v1', JSON.stringify(ring));

        // Ensure lastFetchAttemptMs was just 2 seconds ago (inside 15s dedup floor)
        h.clock.advance(2_000);
        h.dexcom.resetCalls();

        // A history-requesting subscriber arrives 2s later -> MUST bypass 15s dedup floor once and backfill 365m!
        const backfillRes = await h.source('health', 'glucose', { properties: ALL_PROPS });
        validateSourceEnvelope(backfillRes.data, { nowMs: h.clock.now(), requestedProps: ALL_PROPS, isFreshOk: true });
        const readCalls = h.dexcom.calls('ReadPublisherLatestGlucoseValues');
        assert.equal(readCalls.length, 1, 'must bypass 15s floor once for missing 6h backfill');
        assert.equal(Number(readCalls[0].query.minutes), 365);
        assert.equal(Number(readCalls[0].query.maxCount), 72);

        // New-sensor contiguous union: suppose a brand-new sensor only had readings from 10m ago
        const h2 = harness.create();
        const t2 = h2.clock.nowSec();
        h2.dexcom.seedReadings([
            { ts: t2 - 60, value: 110, trend: 4 },
            { ts: t2 - 360, value: 108, trend: 4 }
        ]);
        await connectDefault(h2); // initial 365m backfill covers [t2 - 21900, t2]

        // Advance 320s, add 1 new reading, request with history -> should do routine minutes=20, NOT 365!
        h2.clock.advance(320_000);
        h2.dexcom.addReading(h2.clock.nowSec() - 40, 112, 4);
        h2.dexcom.resetCalls();
        await h2.source('health', 'glucose', { properties: ALL_PROPS });
        const deltaCalls1 = h2.dexcom.calls('ReadPublisherLatestGlucoseValues');
        assert.equal(deltaCalls1.length, 1);
        assert.equal(Number(deltaCalls1[0].query.minutes), 20, 'new sensor must NOT narrow backfillCoveredSinceTs');
        assert.equal(Number(deltaCalls1[0].query.maxCount), 3);

        // Advance another 320s -> contiguous union MUST still avoid re-fetching 365m
        h2.clock.advance(320_000);
        h2.dexcom.addReading(h2.clock.nowSec() - 40, 114, 4);
        h2.dexcom.resetCalls();
        await h2.source('health', 'glucose', { properties: ALL_PROPS });
        const deltaCalls2 = h2.dexcom.calls('ReadPublisherLatestGlucoseValues');
        assert.equal(deltaCalls2.length, 1);
        assert.equal(Number(deltaCalls2[0].query.minutes), 20);
        assert.equal(Number(deltaCalls2[0].query.maxCount), 3);
    });

    it('proportional planFetch scales minutes and maxCount for routine, medium, and cold gaps', async () => {
        const h = harness.create();
        const t0 = h.clock.nowSec();
        h.dexcom.seedReadings([{ ts: t0 - 30, value: 100, trend: 4 }]);
        await connectDefault(h);

        // Routine gap <= 540s (e.g. 330s) -> minutes=20, maxCount=3
        h.clock.advance(330_000);
        h.dexcom.addReading(h.clock.nowSec() - 30, 102, 4);
        h.dexcom.resetCalls();
        await h.source('health', 'glucose', { properties: ALL_PROPS });
        let calls = h.dexcom.calls('ReadPublisherLatestGlucoseValues');
        assert.equal(calls.length, 1);
        assert.equal(Number(calls[0].query.minutes), 20);
        assert.equal(Number(calls[0].query.maxCount), 3);

        // Medium gap = 3630s (60.5m) -> minutes = ceil(3630/60) + 10 = 71, maxCount = ceil(3630/300) + 2 = 15
        h.clock.advance(3600_000);
        h.dexcom.addReading(h.clock.nowSec() - 30, 108, 4);
        h.dexcom.resetCalls();
        await h.source('health', 'glucose', { properties: ALL_PROPS });
        calls = h.dexcom.calls('ReadPublisherLatestGlucoseValues');
        assert.equal(calls.length, 1);
        assert.equal(Number(calls[0].query.minutes), 71);
        assert.equal(Number(calls[0].query.maxCount), 15);

        // Cold gap > 21300s (7h) -> minutes=365, maxCount=72
        h.clock.advance(25_200_000);
        h.dexcom.addReading(h.clock.nowSec() - 30, 115, 4);
        h.dexcom.resetCalls();
        await h.source('health', 'glucose', { properties: ALL_PROPS });
        calls = h.dexcom.calls('ReadPublisherLatestGlucoseValues');
        assert.equal(calls.length, 1);
        assert.equal(Number(calls[0].query.minutes), 365);
        assert.equal(Number(calls[0].query.maxCount), 72);
    });

    it('refresh action enforces 60s floor, returns refreshed: [] when unchanged, and rejects unknown actions/args', async () => {
        const h = harness.create();
        const t0 = h.clock.nowSec();
        h.dexcom.seedReadings([{ ts: t0 - 30, value: 110, trend: 4 }]);
        await connectDefault(h);

        // Reject unknown action
        const badAct = await h.action('check_api_health', {});
        assert.ok(badAct.error, 'check_api_health must NOT be exposed as a public action');

        // Reject unexpected args
        const badArgs = await h.action('refresh', { force: true });
        assert.ok(badArgs.error, 'refresh must reject unexpected arguments');

        // Advance 70s, no new reading on server -> refreshed: []
        h.clock.advance(70_000);
        h.dexcom.resetCalls();
        const unchanged = await h.action('refresh', {});
        assert.ok(unchanged.ok, 'expected refresh ok');
        assert.deepEqual(unchanged.ok.refreshed, [], 'unchanged data must return refreshed: []');
        assert.equal(h.dexcom.calls('ReadPublisherLatestGlucoseValues').length, 1);

        // Call again 30s later (< 60s floor) -> 0 HTTP calls, refreshed: []
        h.clock.advance(30_000);
        h.dexcom.addReading(h.clock.nowSec() - 10, 125, 3);
        h.dexcom.resetCalls();
        const throttled = await h.action('refresh', {});
        assert.ok(throttled.ok);
        assert.deepEqual(throttled.ok.refreshed, []);
        assert.equal(h.dexcom.calls().length, 0, 'refresh within 60s floor must make 0 HTTP calls');

        // Call after another 35s (>= 60s since last action refresh) -> fetches new reading, refreshed: ['health/glucose']
        h.clock.advance(35_000);
        h.dexcom.resetCalls();
        const updated = await h.action('refresh', {});
        assert.ok(updated.ok);
        assert.deepEqual(updated.ok.refreshed, ['health/glucose']);
        assert.equal(h.dexcom.calls('ReadPublisherLatestGlucoseValues').length, 1);
    });

    it('zero-Keystore-IPC fast path: 0 IPCs on cache hit/backoff/denied, 1 IPC on HTTP fetch, and localStorage re-hydration', async () => {
        const h = harness.create();
        const t0 = h.clock.nowSec();
        h.dexcom.seedReadings([{ ts: t0 - 30, value: 112, trend: 4 }]);
        await connectDefault(h);

        // Cache hit -> 0 Keystore IPCs
        h.resetMetrics();
        await h.source('health', 'glucose', { properties: ALL_PROPS });
        assert.equal(h.metrics.secureReadCount, 0);

        // Due for HTTP fetch -> exactly 1 Keystore IPC
        h.clock.advance(320_000);
        h.dexcom.addReading(h.clock.nowSec() - 20, 116, 4);
        h.resetMetrics();
        await h.source('health', 'glucose', { properties: ALL_PROPS });
        assert.equal(h.metrics.secureReadCount, 1, 'HTTP fetch should read single atomic vault key once');

        // Simulate outage -> enters backoff -> subsequent call during backoff does 0 Keystore IPCs
        h.clock.advance(320_000);
        h.dexcom.enqueue('ReadPublisherLatestGlucoseValues', { status: 503, body: 'Service Unavailable' });
        await h.source('health', 'glucose', { properties: ALL_PROPS });

        h.clock.advance(20_000); // still inside 60s backoff
        h.resetMetrics();
        h.dexcom.resetCalls();
        const duringBackoff = await h.source('health', 'glucose', { properties: ALL_PROPS });
        assert.equal(duringBackoff.data.instances[0].properties.status.shortText.text, 'net');
        assert.equal(h.metrics.secureReadCount, 0, 'backoff fast path must perform 0 Keystore IPCs');
        assert.equal(h.dexcom.calls().length, 0);

        // Wipe localStorage while secureStorage still holds vault -> re-hydrates cleanly
        h.localStorageRaw.clear();
        h.clock.advance(120_000);
        h.dexcom.addReading(h.clock.nowSec() - 10, 120, 4);
        h.resetMetrics();
        const rehydrated = await h.source('health', 'glucose', { properties: ALL_PROPS });
        assert.equal(rehydrated.data.instances[0].properties.value.numericValue.value, 120);
        assert.ok(h.metrics.secureReadCount >= 1);

        // Next call immediately after rehydration -> back to 0 Keystore IPCs
        h.resetMetrics();
        await h.source('health', 'glucose', { properties: ALL_PROPS });
        assert.equal(h.metrics.secureReadCount, 0);
    });

    it('exponential outage backoff steps 60s -> 120s -> 240s -> 480s -> 900s and resets on recovery', async () => {
        const h = harness.create();
        const t0 = h.clock.nowSec();
        h.dexcom.seedReadings([{ ts: t0 - 30, value: 118, trend: 4 }]);
        await connectDefault(h);

        const expectedSteps = [60, 120, 240, 480, 900, 900];
        h.clock.advance(320_000); // make cache due for refresh

        for (const stepSec of expectedSteps) {
            h.dexcom.enqueue('ReadPublisherLatestGlucoseValues', { status: 503, body: 'Down' });
            const res = await h.source('health', 'glucose', { properties: ALL_PROPS });
            validateSourceEnvelope(res.data, { nowMs: h.clock.now(), requestedProps: ALL_PROPS });
            assert.equal(res.data.instances[0].properties.status.shortText.text, 'net');
            assert.equal(res.data.validUntilMs, h.clock.now() + stepSec * 1000, `expected ${stepSec}s backoff`);
            h.clock.advance(stepSec * 1000 + 1000);
        }

        // Recovery resets failStreak
        h.dexcom.addReading(h.clock.nowSec() - 20, 124, 4);
        const rec = await h.source('health', 'glucose', { properties: ALL_PROPS });
        validateSourceEnvelope(rec.data, { nowMs: h.clock.now(), requestedProps: ALL_PROPS, isFreshOk: true });
        assert.equal(rec.data.instances[0].properties.status.shortText.text, 'ok');
    });

    it('runtime drift classification: HTML/502/503/429/timeout != api_err; >=2 contract failures -> api_err + 1h backoff + auto-clear', async () => {
        const h = harness.create();
        const t0 = h.clock.nowSec();
        h.dexcom.seedReadings([{ ts: t0 - 30, value: 118, trend: 4 }]);
        await connectDefault(h);

        // Non-drift failures: HTML captive portal, 502, 429, timeout -> all stay 'net', never 'api_err'
        const transientCases = [
            { html: '<html><body>Captive Portal Login</body></html>', status: 200 },
            { status: 502, body: 'Bad Gateway' },
            { status: 429, body: 'Too Many Requests' }
        ];
        h.clock.advance(320_000);
        for (const c of transientCases) {
            h.dexcom.enqueue('ReadPublisherLatestGlucoseValues', c);
            const res = await h.source('health', 'glucose', { properties: ALL_PROPS });
            const inst = validateSourceEnvelope(res.data, { nowMs: h.clock.now(), requestedProps: ALL_PROPS });
            assert.equal(inst.properties.status.shortText.text, 'net');
            assert.ok(inst.properties.history, 'transient/HTML error must NEVER wipe 6h cache');
            h.clock.advance(950_000);
        }

        // Timeout case (native FetchJs.kt timeout rejection) -> 'net', not 'api_err'
        h.dexcom.enqueue('ReadPublisherLatestGlucoseValues', { timeout: true });
        const timeoutRes = await h.source('health', 'glucose', { properties: ALL_PROPS });
        assert.equal(timeoutRes.data.instances[0].properties.status.shortText.text, 'net');

        // Genuine contract failure #1 (200 non-array JSON) -> still NOT api_err (requires >= 2 consecutive)
        h.clock.advance(950_000);
        h.dexcom.enqueue('ReadPublisherLatestGlucoseValues', { status: 200, body: { unexpected: 'schema' } });
        const drift1 = await h.source('health', 'glucose', { properties: ALL_PROPS });
        const instDrift1 = validateSourceEnvelope(drift1.data, { nowMs: h.clock.now(), requestedProps: ALL_PROPS });
        assert.notEqual(instDrift1.properties.status.shortText.text, 'api_err', 'single contract failure must not trip api_err');

        // Genuine contract failure #2 (404 Not Found) -> NOW trips api_err with 1h (3600s) backoff!
        h.clock.advance(950_000);
        h.dexcom.enqueue('ReadPublisherLatestGlucoseValues', { status: 404, body: { message: 'Endpoint removed' } });
        const drift2 = await h.source('health', 'glucose', { properties: ALL_PROPS });
        const instDrift2 = validateSourceEnvelope(drift2.data, { nowMs: h.clock.now(), requestedProps: ALL_PROPS });
        assert.equal(instDrift2.properties.status.shortText.text, 'api_err');
        assert.equal(drift2.data.validUntilMs, h.clock.now() + 3600_000, 'api_err must set 1-hour backoff');

        // After 1h backoff, valid response auto-clears api_err!
        h.clock.advance(3601_000);
        h.dexcom.addReading(h.clock.nowSec() - 20, 132, 'UnknownWeirdTrend');
        const recovered = await h.source('health', 'glucose', { properties: ALL_PROPS });
        const instRec = validateSourceEnvelope(recovered.data, { nowMs: h.clock.now(), requestedProps: ALL_PROPS, isFreshOk: true });
        assert.equal(instRec.properties.status.shortText.text, 'ok', 'valid response must auto-clear api_err');
        assert.equal(instRec.properties.value.numericValue.value, 132);
        assert.equal(instRec.properties.trend.numericValue.value, 0, 'unknown Trend must map to 0 (?) while keeping valid Value');
        assert.equal(instRec.properties.trend.shortText.text, '?');
    });

    it('non-zero WCF probe accepts SessionIdNotFound, SessionNotValid, and InvalidArgument (case-insensitive) including missing response.headers', async () => {
        const h = harness.create();
        const acceptedCodes = ['SessionIdNotFound', 'SessionNotValid', 'invalidargument'];

        for (const code of acceptedCodes) {
            h.dexcom.enqueue('ReadPublisherLatestGlucoseValues', {
                status: 500,
                headers: { 'content-type': 'application/json; charset=utf-8' },
                body: { Code: code, Message: 'Expected WCF fault' }
            });
            const res = await h.config({ type: 'check_api_health', region: 'us' });
            assert.equal(res.ok, true, `probe should succeed for ${code}: ${JSON.stringify(res)}`);
            assert.equal(res.probe.compatible, true, `${code} must be treated as compatible`);
            assert.equal(res.state.apiCompatible, null, 'unconfigured active state remains unchecked');
            const probeReq = h.dexcom.calls('ReadPublisherLatestGlucoseValues').slice(-1)[0];
            assert.equal(probeReq.query.sessionId, harness.PROBE_SESSION_ID, 'probe must use PROBE_SESSION_ID');
            assert.equal(probeReq.rawBody, undefined, 'bodyless probe must omit body');
            assert.equal(probeReq.headers['content-type'], undefined, 'bodyless probe must omit Content-Type');
            h.clock.advance(16_000); // clear 15s probe cooldown
        }

        // CoreApp FetchJs.kt omits response.headers completely -> probe must still succeed!
        h.dexcom.omitResponseHeaders = true;
        const noHeadersProbe = await h.config({ type: 'check_api_health', region: 'us' });
        assert.equal(noHeadersProbe.ok, true, 'probe should succeed when response.headers is undefined');
        assert.equal(noHeadersProbe.probe.compatible, true);
        assert.equal(noHeadersProbe.state.apiCompatible, null);
        h.dexcom.omitResponseHeaders = false;
        h.clock.advance(16_000);

        // Non-JSON / HTML probe response -> not compatible / error
        h.dexcom.enqueue('ReadPublisherLatestGlucoseValues', {
            status: 200,
            html: '<html>Maintenance</html>'
        });
        const badProbe = await h.config({ type: 'check_api_health', region: 'us' });
        assert.ok(badProbe.state, 'reply should still include state');
        assert.equal(badProbe.ok === false || (badProbe.probe && badProbe.probe.compatible === false), true);
    });

    it('public refresh action retries through transient network_error backoff while honoring api_incompatible 1h backoff', async () => {
        const h = harness.create();
        const t0 = h.clock.nowSec();
        h.dexcom.seedReadings([{ ts: t0 - 30, value: 112, trend: 4 }]);
        await connectDefault(h);

        // Trigger transient 503 network_error -> enters 60s backoff
        h.clock.advance(320_000);
        h.dexcom.enqueue('ReadPublisherLatestGlucoseValues', { status: 503, body: 'Down' });
        const netFail = await h.source('health', 'glucose', { properties: ALL_PROPS });
        assert.equal(netFail.data.instances[0].properties.status.shortText.text, 'net');

        // 5s later (still inside 60s network_error backoff), signal returns and user triggers public refresh
        h.clock.advance(5_000);
        h.dexcom.addReading(h.clock.nowSec() - 10, 126, 3);
        h.dexcom.resetCalls();
        const recovered = await h.action('refresh', {});
        assert.ok(recovered.ok, 'public refresh should succeed on recovery');
        assert.deepEqual(recovered.ok.refreshed, ['health/glucose']);
        assert.equal(h.dexcom.calls('ReadPublisherLatestGlucoseValues').length, 1, 'public refresh must retry through transient network_error backoff');

        // Now trigger confirmed api_incompatible (2 consecutive 404s -> 1h backoff)
        h.clock.advance(320_000);
        h.dexcom.enqueue('ReadPublisherLatestGlucoseValues', { status: 404, body: { message: 'Removed' } });
        await h.source('health', 'glucose', { properties: ALL_PROPS });
        h.clock.advance(120_000);
        h.dexcom.enqueue('ReadPublisherLatestGlucoseValues', { status: 404, body: { message: 'Removed' } });
        const apiErr = await h.source('health', 'glucose', { properties: ALL_PROPS });
        assert.equal(apiErr.data.instances[0].properties.status.shortText.text, 'api_err');

        // 70s later (> 60s action floor, still inside 1h api_incompatible backoff) -> public refresh must NOT call HTTP
        h.clock.advance(70_000);
        h.dexcom.resetCalls();
        const blockedByApiErr = await h.action('refresh', {});
        assert.ok(blockedByApiErr.ok);
        assert.deepEqual(blockedByApiErr.ok.refreshed, []);
        assert.equal(h.dexcom.calls().length, 0, 'public refresh must honor 1h api_incompatible backoff');
    });

    it('Settings refresh returns ok:false on error states and always calls refreshSources on success', async () => {
        const h = harness.create();
        const t0 = h.clock.nowSec();
        h.dexcom.seedReadings([{ ts: t0 - 30, value: 118, trend: 4 }]);
        await connectDefault(h);

        // Unchanged readings -> ok: true, AND refreshSources(['health/glucose']) still fires on manual config refresh (Item 17)
        h.refreshed.length = 0;
        const unchanged = await h.config({ type: 'refresh' });
        assert.equal(unchanged.ok, true);
        assert.ok(
            h.refreshed.some((keys) => Array.isArray(keys) && keys.includes('health/glucose')),
            'Settings refresh must fire refreshSources on successful manual refresh even when readings are unchanged'
        );

        // New reading -> ok: true AND refreshSources(['health/glucose']) called
        h.clock.advance(310_000);
        h.dexcom.addReading(h.clock.nowSec() - 10, 130, 3);
        h.refreshed.length = 0;
        const changed = await h.config({ type: 'refresh' });
        assert.equal(changed.ok, true);
        assert.ok(
            h.refreshed.some((keys) => Array.isArray(keys) && keys.includes('health/glucose')),
            'Settings refresh must fire refreshSources when readings change'
        );

        // Offline / 503 error -> ok: false with error message (not green success!)
        h.clock.advance(6_000); // clear 5s config refresh cooldown
        h.dexcom.enqueue('ReadPublisherLatestGlucoseValues', { status: 503, body: 'Service Unavailable' });
        const failed = await h.config({ type: 'refresh' });
        assert.equal(failed.ok, false, 'Settings refresh must return ok:false on network_error');
        assert.equal(typeof failed.error, 'string');
        assert.ok(failed.error.length > 0);
        assert.equal(failed.state.status, 'net');

        // Rapid Settings refresh within 5s cooldown -> ok:false, 0 HTTP calls
        h.dexcom.resetCalls();
        const rapid = await h.config({ type: 'refresh' });
        assert.equal(rapid.ok, false, 'Settings refresh within 5s cooldown must be throttled');
        assert.equal(h.dexcom.calls().length, 0, 'throttled Settings refresh must make 0 HTTP calls');
    });

    it('lazy planFetch keeps non-history consumers on 20m/3 reads even on cold cache or long gap', async () => {
        const h = harness.create();
        const t0 = h.clock.nowSec();
        h.dexcom.seedReadings([
            { ts: t0 - 30, value: 118, trend: 4 },
            { ts: t0 - 3600, value: 105, trend: 4 }
        ]);
        await connectDefault(h);

        // Simulate empty ring cache (cold start) and >7h gap while requesting ONLY scalar props
        const ring = h.getLocalJson('dexcom_ring_v1');
        ring.readings = [];
        ring.backfillCoveredSinceTs = 0;
        h.localStorageRaw.set('dexcom_ring_v1', JSON.stringify(ring));
        h.clock.advance(320_000);
        h.dexcom.addReading(h.clock.nowSec() - 20, 122, 4);
        h.dexcom.resetCalls();

        await h.source('health', 'glucose', { properties: ['status', 'value', 'trend', 'time'] });
        const calls = h.dexcom.calls('ReadPublisherLatestGlucoseValues');
        assert.equal(calls.length, 1);
        assert.equal(Number(calls[0].query.minutes), 20);
        assert.equal(Number(calls[0].query.maxCount), 3);
    });

    it('serialized concurrent getSnapshot() issues only 1 Keystore read and 1 HTTP fetch', async () => {
        const h = harness.create();
        const t0 = h.clock.nowSec();
        h.dexcom.seedReadings([{ ts: t0 - 30, value: 112, trend: 4 }]);
        await connectDefault(h);

        h.clock.advance(320_000);
        const engine = h.spawnEngine();
        const paused = harness.createDeferred();
        h.dexcom.enqueue('ReadPublisherLatestGlucoseValues', () => paused.promise);
        h.dexcom.resetCalls();
        h.resetMetrics();

        const runtime = engine.require('index').createPluginRuntime({
            pebble: engine.Pebble,
            localStorage: {
                getItem: (k) => (h.localStorageRaw.has(k) ? h.localStorageRaw.get(k) : null),
                setItem: (k, v) => h.localStorageRaw.set(String(k), String(v)),
                removeItem: (k) => h.localStorageRaw.delete(String(k))
            },
            secureStorage: {
                getItem: (k) => {
                    h.metrics.secureReadCount++;
                    return Promise.resolve(h.secureStorageRaw.has(k) ? h.secureStorageRaw.get(k) : null);
                },
                setItem: (k, v) => {
                    h.metrics.secureWriteCount++;
                    h.secureStorageRaw.set(String(k), String(v));
                    return Promise.resolve();
                }
            },
            permissions: { query: () => Promise.resolve('granted') },
            fetch: h.dexcom.fetch,
            clock: h.clock
        });

        const p1 = runtime.sync.getSnapshot({ needsFullHistory: true, allowNetwork: true });
        const p2 = runtime.sync.getSnapshot({ needsFullHistory: true, allowNetwork: true });
        await h.clock.flushMicrotasks();
        paused.resolve({
            status: 200,
            body: [{ WT: 'Date(' + ((h.clock.nowSec() - 10) * 1000) + ')', Value: 129, Trend: 'Flat' }]
        });
        const [r1, r2] = await Promise.all([p1, p2]);
        assert.equal(r1.latestValue, 129);
        assert.equal(r2.latestValue, 129);
        assert.equal(h.dexcom.calls('ReadPublisherLatestGlucoseValues').length, 1, 'concurrent getSnapshot() must coalesce into 1 HTTP call');
        assert.equal(h.metrics.secureReadCount, 1, 'concurrent getSnapshot() must perform 1 Keystore read');
    });

    it('phone clock skew (>5m behind) yields transient net (not api_err), and strict entry.Value rejects booleans/arrays', () => {
        const { DexcomApiContract } = require(path.join(ROOT, 'src', 'plugin', 'dexcom_api_contract'));
        const contract = new DexcomApiContract();
        const nowSec = Math.floor(harness.DEFAULT_START_MS / 1000);

        // Valid reading 15 minutes ahead of skewed phone clock
        const skewedRes = contract.validateReadingsResponse(
            200,
            { 'content-type': 'application/json' },
            JSON.stringify([{ WT: 'Date(' + ((nowSec + 900) * 1000) + ')', Value: 115, Trend: 'Flat' }]),
            nowSec
        );
        assert.equal(skewedRes.ok, false);
        assert.equal(skewedRes.compatible, true, 'clock skew must remain API-compatible');
        assert.equal(skewedRes.fault.kind, 'network_error');
        assert.equal(skewedRes.fault.code, 'timestamp_out_of_range');

        // Boolean true and array [120] must NOT coerce to 1 or 120 mg/dL
        const coercedRes = contract.validateReadingsResponse(
            200,
            { 'content-type': 'application/json' },
            JSON.stringify([
                { WT: 'Date(' + ((nowSec - 60) * 1000) + ')', Value: true, Trend: 'Flat' },
                { WT: 'Date(' + ((nowSec - 360) * 1000) + ')', Value: [120], Trend: 'Flat' }
            ]),
            nowSec
        );
        assert.equal(coercedRes.ok, false);
        assert.equal(coercedRes.compatible, false);
        assert.equal(coercedRes.fault.code, 'no_valid_readings');
    });

    it('cross-region check_api_health and pre-commit connect() failure do not pollute active account telemetry', async () => {
        const h = harness.create();
        h.dexcom.seedReadings([{ ts: h.clock.nowSec() - 30, value: 118, trend: 4 }]);
        await connectDefault(h);

        const telBefore = h.getLocalJson('dexcom_telemetry_v1');

        // Probe OUS region returning 404 drift while US account is active
        h.dexcom.enqueue('shareous1.dexcom.com', { status: 404, body: 'Not found' });
        h.refreshed.length = 0;
        const ousProbe = await h.config({ type: 'check_api_health', region: 'ous' });
        assert.equal(ousProbe.ok, true);
        assert.equal(ousProbe.probe.compatible, false);
        assert.equal(h.refreshed.length, 0, 'other-region probe must not wake active consumers');
        const telAfterProbe = h.getLocalJson('dexcom_telemetry_v1');
        assert.equal(telAfterProbe.apiCompatible, true, 'other-region probe drift must not mark US account incompatible');
        assert.equal(telAfterProbe.nextAllowedFetchMs, telBefore.nextAllowedFetchMs);

        // Failed pre-commit connect() returning 404 drift must not pollute active US telemetry
        h.dexcom.enqueue('AuthenticatePublisherAccount', { status: 404, body: 'Removed' });
        const badConn = await h.config({
            type: 'connect',
            region: 'ous',
            username: 'other@example.com',
            password: 'OtherPassword!1'
        });
        assert.equal(badConn.ok, false);
        const telAfterConn = h.getLocalJson('dexcom_telemetry_v1');
        assert.equal(telAfterConn.apiCompatible, true, 'pre-commit connect drift must not pollute active telemetry');
        assert.equal(telAfterConn.driftConsecutiveFails, 0);
    });

    it('absent Pebble.permissions applies 5m backoff on NotAllowedError and heals vault authLock into telemetry', async () => {
        const h = harness.create({ permissionsApi: false });
        h.dexcom.seedReadings([{ ts: h.clock.nowSec() - 30, value: 119, trend: 4 }]);
        await connectDefault(h);

        h.clock.advance(320_000);
        h.dexcom.notAllowedHosts.add('share2.dexcom.com');
        const denied1 = await h.source('health', 'glucose', { properties: ALL_PROPS });
        assert.equal(denied1.data.instances[0].properties.status.shortText.text, 'denied');

        // Next call 30s later (even with allowNetwork:false status check) keeps 'denied' with 0 Keystore IPCs
        h.clock.advance(30_000);
        h.resetMetrics();
        const statusRes = await h.config({ type: 'status' });
        assert.equal(statusRes.state.status, 'denied');
        const denied2 = await h.source('health', 'glucose', { properties: ALL_PROPS });
        assert.equal(denied2.data.instances[0].properties.status.shortText.text, 'denied');
        assert.equal(h.metrics.secureReadCount, 0, 'absent-permissions denied backoff must perform 0 Keystore IPCs');

        // Simulate crash where vault has authLock:true while telemetry still has authLocked:false
        const h2 = harness.create();
        h2.dexcom.seedReadings([{ ts: h2.clock.nowSec() - 30, value: 119, trend: 4 }]);
        await connectDefault(h2);
        const vault = h2.getSecureJson('dexcom_vault_v1');
        vault.authLock = true;
        h2.secureStorageRaw.set('dexcom_vault_v1', JSON.stringify(vault));
        h2.clock.advance(320_000);

        const healed1 = await h2.source('health', 'glucose', { properties: ALL_PROPS });
        assert.equal(healed1.data.instances[0].properties.status.shortText.text, 'auth');
        assert.equal(h2.getLocalJson('dexcom_telemetry_v1').authLocked, true, 'vault authLock must heal into telemetry');
        h2.resetMetrics();
        const healed2 = await h2.source('health', 'glucose', { properties: ALL_PROPS });
        assert.equal(healed2.data.instances[0].properties.status.shortText.text, 'auth');
        assert.equal(h2.metrics.secureReadCount, 0, 'healed telemetry authLocked must avoid future Keystore IPCs');
    });

    it('persists newly minted reAuth sessionId even when the retried read fails with transient 503', async () => {
        const h = harness.create();
        h.dexcom.seedReadings([{ ts: h.clock.nowSec() - 30, value: 118, trend: 4 }]);
        await connectDefault(h);

        h.clock.advance(320_000);
        h.dexcom.invalidateSession();
        const freshSession = h.dexcom.issueNewSession('dddddddd-eeee-4fff-8000-222222222222');
        h.dexcom.enqueue('ReadPublisherLatestGlucoseValues', { status: 500, body: { Code: 'SessionNotValid' } });
        h.dexcom.enqueue('ReadPublisherLatestGlucoseValues', { status: 503, body: 'Service Unavailable' });

        const failRes = await h.source('health', 'glucose', { properties: ALL_PROPS });
        assert.equal(failRes.data.instances[0].properties.status.shortText.text, 'net');
        assert.equal(
            h.getSecureJson('dexcom_vault_v1').sessionId,
            freshSession,
            'newly minted sessionId must be persisted even when retried read returns 503'
        );
    });

    it('direct module unit tests: DexcomAuthFlow, CredentialVault, HttpTransport, SecretRedactor, buildGlucoseSeries', async () => {
        const { DexcomAuthFlow } = require(path.join(ROOT, 'src', 'plugin', 'dexcom_auth_flow'));
        const { CredentialVault } = require(path.join(ROOT, 'src', 'plugin', 'credential_vault'));
        const { DexcomApiContract } = require(path.join(ROOT, 'src', 'plugin', 'dexcom_api_contract'));
        const { HttpTransport, MAX_RESPONSE_BYTES } = require(path.join(ROOT, 'src', 'plugin', 'http_transport'));
        const { SecretRedactor, RedactingLogger } = require(path.join(ROOT, 'src', 'plugin', 'secret_redactor'));
        const { buildGlucoseSeries } = require(path.join(ROOT, 'src', 'plugin', 'glucose_ring_cache'));

        // DexcomAuthFlow budget_exceeded
        const flow = new DexcomAuthFlow({
            client: {
                authenticateAccount: async () => { throw new Error('should not call'); },
                loginByAccountId: async () => { throw new Error('should not call'); }
            },
            clock: { now: () => 1000 }
        });
        const overBudget = await flow.authenticateFresh('us', 'u', 'p', 50);
        assert.equal(overBudget.ok, false);
        assert.equal(overBudget.fault.code, 'budget_exceeded');

        // CredentialVault corrupt JSON reset & fail-closed without secureStorage
        const contract = new DexcomApiContract();
        const corruptVault = new CredentialVault({
            contract,
            secureStorage: { getItem: async () => '{bad json', setItem: async () => {} }
        });
        const recovered = await corruptVault.readVault();
        assert.equal(recovered.accountEpoch, 0);
        assert.equal(recovered.username, '');

        const missingVault = new CredentialVault({ contract, secureStorage: null });
        await assert.rejects(() => missingVault.commitVault({ username: 'a', password: 'b' }), /Secure storage unavailable/);
        await assert.rejects(() => missingVault.clearVault(1), /Secure storage unavailable/);

        // HttpTransport host validation & 256 KB response cap
        const http = new HttpTransport({
            fetchFn: async () => ({
                status: 200,
                headers: null,
                text: async () => 'x'.repeat(MAX_RESPONSE_BYTES + 1)
            })
        });
        await assert.rejects(
            () => http.postJson('https://bad?host/x', 'bad?host', null),
            /Invalid expected HTTPS host/
        );
        await assert.rejects(
            () => http.postJson('https://share2.dexcom.com/ok', 'share2.dexcom.com', null),
            (err) => err.code === 'response_too_large'
        );

        // SecretRedactor escaped/truncated JSON, %26-bounded encoded sessionId, cross-realm Error
        const redactor = new SecretRedactor();
        assert.equal(
            redactor.scrubText('{"password":"truncatedSecret').includes('truncatedSecret'),
            false
        );
        assert.equal(
            redactor.scrubText('{\\"password\\":\\"escapedSecret\\"}').includes('escapedSecret'),
            false
        );
        assert.equal(
            redactor.scrubText('url?sessionId%3Dabc%2D123%26minutes%3D5'),
            'url?sessionId%3D[REDACTED]%26minutes%3D5'
        );
        const logged = [];
        const logger = new RedactingLogger({ warn: (s) => logged.push(s) }, redactor);
        logger.warn({ message: 'cross-realm sessionId=secret-tok' });
        assert.equal(logged[0], 'cross-realm sessionId=[REDACTED]');

        // buildGlucoseSeries pure helper
        const nowSec = 1750000000;
        const series = buildGlucoseSeries([{ ts: nowSec - 30, value: 110, trend: 4 }], 3, nowSec);
        assert.deepEqual(series.series.numericValue.values, [null, null, 110]);
        assert.equal(buildGlucoseSeries([], 3, nowSec), null);
    });
});

describe('Build Tooling Parity & Offline API Canary', () => {
    it('wscript._bundle_plugin matches scripts/bundle_plugin.js byte-for-byte', () => {
        const { buildPluginBundle } = require(path.join(ROOT, 'scripts', 'bundle_plugin.js'));
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dexcom-bundle-parity-'));
        try {
            // Copy src/plugin into temp project
            const tmpSrc = path.join(tmpDir, 'src', 'plugin');
            fs.cpSync(path.join(ROOT, 'src', 'plugin'), tmpSrc, { recursive: true });

            const nodeOutPath = path.join(tmpDir, 'plugin-node.js');
            buildPluginBundle({ projectRoot: tmpDir, outputPath: nodeOutPath });
            const nodeBytes = fs.readFileSync(nodeOutPath);

            // Run Python wscript._bundle_plugin against tmpDir (writes tmpDir/plugin.js)
            const pySnippet = [
                'import importlib.machinery, importlib.util, sys',
                'wscript_path, project_root = sys.argv[1], sys.argv[2]',
                'loader = importlib.machinery.SourceFileLoader("wscript_mod", wscript_path)',
                'spec = importlib.util.spec_from_loader("wscript_mod", loader)',
                'mod = importlib.util.module_from_spec(spec)',
                'loader.exec_module(mod)',
                'mod._bundle_plugin(project_root)'
            ].join('\n');
            execFileSync('python3', ['-c', pySnippet, path.join(ROOT, 'wscript'), tmpDir], { encoding: 'utf8' });

            const pyBytes = fs.readFileSync(path.join(tmpDir, 'plugin.js'));
            assert.equal(Buffer.compare(nodeBytes, pyBytes), 0, 'wscript._bundle_plugin and scripts/bundle_plugin.js must produce identical bytes');
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    it('scripts/check_dexcom_api.js handles OK (0), drift/HTML/redirect WARN (2), DNS/timeout SKIP (0), and bad CLI args (1) offline', async () => {
        const scriptPath = path.join(ROOT, 'scripts', 'check_dexcom_api.js');
        const canary = require(scriptPath);

        // CLI argument parsing
        assert.deepEqual(canary.parseRegion([]), { region: 'us' });
        assert.deepEqual(canary.parseRegion(['--region', 'ous']), { region: 'ous' });
        assert.deepEqual(canary.parseRegion(['--region=jp']), { region: 'jp' });
        assert.equal(canary.parseRegion(['--help']).help, true);
        assert.ok(canary.parseRegion(['--region', 'mars']).error);
        assert.ok(canary.parseRegion(['--region']).error);
        assert.ok(canary.parseRegion(['--unknown']).error);

        // Bad CLI args exit code === 1
        let badExitCode = 0;
        try {
            execFileSync(process.execPath, [scriptPath, '--region', 'mars'], { stdio: 'pipe' });
        } catch (err) {
            badExitCode = err.status;
        }
        assert.equal(badExitCode, 1, 'bad CLI args must exit with code 1');

        // Mock global.fetch and capture stdout/stderr for zero-network runCheck verification
        const origFetch = global.fetch;
        const origOut = process.stdout.write;
        const origErr = process.stderr.write;

        async function runMocked(region, fetchImpl) {
            let stdout = '';
            let stderr = '';
            global.fetch = fetchImpl;
            process.stdout.write = (chunk) => { stdout += String(chunk); return true; };
            process.stderr.write = (chunk) => { stderr += String(chunk); return true; };
            try {
                const code = await canary.runCheck(region);
                return { code, stdout, stderr };
            } finally {
                global.fetch = origFetch;
                process.stdout.write = origOut;
                process.stderr.write = origErr;
            }
        }

        // [OK] exit 0 with expected WCF fault codes on BOTH read and auth endpoints
        const seenCalls = [];
        const okRes = await runMocked('us', async (url, init) => {
            seenCalls.push({ url, init });
            const isAuth = url.includes('LoginPublisherAccountById');
            return {
                status: 500,
                headers: { get: (k) => (k.toLowerCase() === 'content-type' ? 'application/json; charset=utf-8' : null) },
                json: async () => ({ Code: isAuth ? 'AccountNotFound' : 'SessionIdNotFound', Message: 'Expected WCF fault' })
            };
        });
        assert.equal(okRes.code, 0);
        assert.match(okRes.stdout, /\[OK\]/);
        assert.equal(seenCalls.length, 2, 'canary must probe both read and auth endpoints');
        assert.ok(seenCalls[0].url.startsWith('https://share2.dexcom.com/'));
        assert.ok(seenCalls[0].url.includes(canary.PROBE_SESSION_ID));
        assert.equal(seenCalls[0].init.redirect, 'error');
        assert.equal(seenCalls[0].init.body, undefined);
        assert.equal(seenCalls[0].init.headers['Content-Type'], undefined);
        assert.ok(seenCalls[1].url.includes('LoginPublisherAccountById'));
        assert.equal(seenCalls[1].init.headers['Content-Type'], 'application/json');
        assert.equal(JSON.parse(seenCalls[1].init.body).accountId, canary.PROBE_SESSION_ID);

        // H1: [SKIP] exit 0 on transient HTML, 502/503/504/429, and 500 InternalServerError
        const transientMocks = [
            { status: 200, ct: 'text/html', text: '<html><body>Maintenance</body></html>' },
            { status: 503, ct: 'text/html', text: '<h1>503 Service Unavailable</h1>' },
            { status: 502, ct: 'text/plain', text: 'Bad Gateway' },
            { status: 429, ct: 'application/json', text: '{"message":"rate limited"}' },
            { status: 500, ct: 'application/json', text: '{"Code":"InternalServerError"}' }
        ];
        for (const m of transientMocks) {
            const skipRes = await runMocked('ous', async () => ({
                status: m.status,
                headers: { get: (k) => (k.toLowerCase() === 'content-type' ? m.ct : null) },
                text: async () => m.text
            }));
            assert.equal(skipRes.code, 0, `expected SKIP (0) for transient HTTP ${m.status} ${m.ct}`);
            assert.match(skipRes.stdout, /\[SKIP\]/);
        }

        // H3: [WARN] exit 2 when read passes but auth returns ApplicationIdNotFound
        const authAppIdDrift = await runMocked('us', async (url) => {
            const isAuth = url.includes('LoginPublisherAccountById');
            return {
                status: 500,
                headers: { get: (k) => (k.toLowerCase() === 'content-type' ? 'application/json' : null) },
                text: async () => JSON.stringify({ Code: isAuth ? 'ApplicationIdNotFound' : 'SessionIdNotFound' })
            };
        });
        assert.equal(authAppIdDrift.code, 2);
        assert.match(authAppIdDrift.stderr, /\[WARN\].*\(auth\)/);

        // [WARN] exit 2 on unexpected WCF fault code
        const driftRes = await runMocked('jp', async () => ({
            status: 500,
            headers: { get: (k) => (k.toLowerCase() === 'content-type' ? 'application/json' : null) },
            text: async () => JSON.stringify({ Code: 'CompletelyNewFaultCode' })
        }));
        assert.equal(driftRes.code, 2);
        assert.match(driftRes.stderr, /\[WARN\]/);

        // [WARN] exit 2 on 404 even with InvalidArgument body (L2)
        const notFoundRes = await runMocked('us', async () => ({
            status: 404,
            headers: { get: (k) => (k.toLowerCase() === 'content-type' ? 'application/json' : null) },
            text: async () => JSON.stringify({ Code: 'InvalidArgument' })
        }));
        assert.equal(notFoundRes.code, 2);
        assert.match(notFoundRes.stderr, /\[WARN\]/);

        // [WARN] exit 2 on redirect error
        const redirRes = await runMocked('us', async () => {
            const err = new TypeError('fetch failed');
            err.cause = new Error('unexpected redirect');
            throw err;
        });
        assert.equal(redirRes.code, 2);
        assert.match(redirRes.stderr, /\[WARN\]/);

        // [SKIP] exit 0 on DNS failure (ENOTFOUND)
        const dnsRes = await runMocked('us', async () => {
            const err = new TypeError('fetch failed');
            err.cause = Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' });
            throw err;
        });
        assert.equal(dnsRes.code, 0);
        assert.match(dnsRes.stdout, /\[SKIP\]/);

        // [SKIP] exit 0 on timeout
        const timeoutRes = await runMocked('us', async () => {
            const err = new Error('The operation was aborted due to timeout');
            err.name = 'TimeoutError';
            throw err;
        });
        assert.equal(timeoutRes.code, 0);
        assert.match(timeoutRes.stdout, /\[SKIP\]/);

        // L-New-4b: CLI mid-body TimeoutError during response.text() returns [SKIP] exit 0
        const bodyTimeoutRes = await runMocked('us', async () => ({
            status: 200,
            headers: { get: (k) => (k.toLowerCase() === 'content-type' ? 'application/json' : null) },
            text: async () => {
                const err = new Error('body read timeout');
                err.name = 'TimeoutError';
                throw err;
            }
        }));
        assert.equal(bodyTimeoutRes.code, 0);
        assert.match(bodyTimeoutRes.stdout, /\[SKIP\]/);
    });

    it('API drift adversarial regressions: H2, H3, H4, H5, H6, M1-M5, L1-L4', async () => {
        const { DexcomApiContract } = require(path.join(ROOT, 'src', 'plugin', 'dexcom_api_contract'));
        const { SyncTelemetryStore } = require(path.join(ROOT, 'src', 'plugin', 'sync_telemetry_store'));
        const contract = new DexcomApiContract();
        const baseNowSec = Math.floor(harness.DEFAULT_START_MS / 1000);

        // H2: Runtime HTTP 302 redirect & native TypeError('redirect') trip api_err (not permanent net)
        const hRedir = harness.create();
        hRedir.dexcom.seedReadings([{ ts: hRedir.clock.nowSec() - 30, value: 118, trend: 4 }]);
        await connectDefault(hRedir);
        hRedir.clock.advance(320_000);
        hRedir.dexcom.enqueue('ReadPublisherLatestGlucoseValues', { redirect: 'https://api.dexcom.com/v3', status: 302 });
        const r1 = await hRedir.source('health', 'glucose', { properties: ALL_PROPS });
        assert.equal(r1.data.instances[0].properties.status.shortText.text, 'net');
        assert.equal(hRedir.getLocalJson('dexcom_telemetry_v1').driftConsecutiveFails, 1);

        hRedir.clock.advance(130_000);
        hRedir.dexcom.enqueue('ReadPublisherLatestGlucoseValues', { error: new TypeError('Failed to fetch: redirect mode is set to error') });
        const r2 = await hRedir.source('health', 'glucose', { properties: ALL_PROPS });
        assert.equal(r2.data.instances[0].properties.status.shortText.text, 'api_err');

        // H2: check_api_health redirect -> probe_drift
        hRedir.dexcom.enqueue('ReadPublisherLatestGlucoseValues', { redirect: 'https://api.dexcom.com/v3', status: 301 });
        const rProbe = await hRedir.config({ type: 'check_api_health', region: 'us' });
        assert.equal(rProbe.ok, true);
        assert.equal(rProbe.probe.compatible, false);
        assert.equal(rProbe.probe.code, 'http_redirect');

        // H3: Dual-endpoint probe catches ApplicationIdNotFound & does NOT wipe confirmed auth drift
        const hAuth = harness.create();
        hAuth.dexcom.seedReadings([{ ts: hAuth.clock.nowSec() - 30, value: 118, trend: 4 }]);
        await connectDefault(hAuth);
        hAuth.clock.advance(320_000);
        hAuth.dexcom.invalidateSession();
        hAuth.dexcom.enqueue('LoginPublisherAccountById', { status: 500, body: { Code: 'ApplicationIdNotFound' } });
        await hAuth.source('health', 'glucose', { properties: ALL_PROPS });
        hAuth.clock.advance(130_000);
        hAuth.dexcom.enqueue('LoginPublisherAccountById', { status: 500, body: { Code: 'ApplicationIdNotFound' } });
        const authErrSrc = await hAuth.source('health', 'glucose', { properties: ALL_PROPS });
        assert.equal(authErrSrc.data.instances[0].properties.status.shortText.text, 'api_err');

        hAuth.dexcom.enqueue('LoginPublisherAccountById', { status: 500, body: { Code: 'ApplicationIdNotFound' } });
        const authProbeRes = await hAuth.config({ type: 'check_api_health', region: 'us' });
        assert.equal(authProbeRes.ok, true);
        assert.equal(authProbeRes.probe.compatible, false);
        assert.equal(authProbeRes.probe.endpoint, 'auth');
        assert.equal(authProbeRes.state.apiCompatible, false);

        // H3: Unconfigured connect() returning api_incompatible includes probe:{compatible:false} & state.apiCompatible:false
        const hUnconf = harness.create();
        hUnconf.dexcom.enqueue('AuthenticatePublisherAccount', { status: 404, body: { message: 'Gone' } });
        const badInitConn = await hUnconf.config({
            type: 'connect',
            region: 'us',
            username: hUnconf.dexcom.username,
            password: hUnconf.dexcom.password
        });
        assert.equal(badInitConn.ok, false);
        assert.equal(badInitConn.probe.compatible, false);
        assert.equal(badInitConn.state.apiCompatible, false);

        // H4: check_api_health during HTTP 500 InternalServerError or Cloudflare 522 stays transient (keeps 6h history)
        const h500 = harness.create();
        h500.dexcom.seedReadings([{ ts: h500.clock.nowSec() - 30, value: 118, trend: 4 }]);
        await connectDefault(h500);
        h500.dexcom.enqueue('ReadPublisherLatestGlucoseValues', { status: 500, body: { Code: 'InternalServerError' } });
        const probe500 = await h500.config({ type: 'check_api_health', region: 'us' });
        assert.equal(probe500.ok, false);
        assert.equal(probe500.probe.transient, true);
        assert.equal(probe500.state.apiCompatible, true);
        h500.clock.advance(16_000);
        h500.dexcom.enqueue('ReadPublisherLatestGlucoseValues', { status: 522, body: 'Connection timed out' });
        const probe522 = await h500.config({ type: 'check_api_health', region: 'us' });
        assert.equal(probe522.ok, false);
        assert.equal(probe522.probe.transient, true);
        assert.equal(probe522.state.apiCompatible, true);

        // H5: Bare non-WCF 403 on auth MUST NOT set permanent vault.authLock
        const h403 = harness.create();
        h403.dexcom.seedReadings([{ ts: h403.clock.nowSec() - 30, value: 118, trend: 4 }]);
        await connectDefault(h403);
        h403.clock.advance(320_000);
        h403.dexcom.invalidateSession();
        h403.dexcom.enqueue('LoginPublisherAccountById', { status: 403, body: { message: 'Forbidden by WAF' } });
        const res403 = await h403.source('health', 'glucose', { properties: ALL_PROPS });
        assert.equal(res403.data.instances[0].properties.status.shortText.text, 'net');
        assert.equal(h403.getSecureJson('dexcom_vault_v1').authLock, false);

        // H5 + M1: Read 401 or InvalidArgument after fresh re-auth escalates to api_incompatible (no loop)
        const hRead401 = harness.create();
        hRead401.dexcom.seedReadings([{ ts: hRead401.clock.nowSec() - 30, value: 118, trend: 4 }]);
        await connectDefault(hRead401);
        hRead401.clock.advance(320_000);
        hRead401.dexcom.invalidateSession();
        hRead401.dexcom.issueNewSession('eeeeeeee-1111-4222-8333-444444444444');
        hRead401.dexcom.enqueue('ReadPublisherLatestGlucoseValues', { status: 401, body: { message: 'Bearer required' } });
        hRead401.dexcom.enqueue('ReadPublisherLatestGlucoseValues', { status: 401, body: { message: 'Bearer required' } });
        const res401 = await hRead401.source('health', 'glucose', { properties: ALL_PROPS });
        assert.equal(res401.data.instances[0].properties.status.shortText.text, 'net');
        assert.equal(hRead401.getLocalJson('dexcom_telemetry_v1').driftConsecutiveFails, 1);
        // L1: newly minted sessionId saved even on Strike 1 api_incompatible!
        assert.equal(
            hRead401.getSecureJson('dexcom_vault_v1').sessionId,
            'eeeeeeee-1111-4222-8333-444444444444',
            'L1: Strike 1 api_incompatible must persist newly minted sessionId'
        );

        // H6: Floats, decimal strings, low values < 20, and non-mg/dL Unit rejected as no_valid_readings
        const badValues = [
            { WT: 'Date(' + ((baseNowSec - 60) * 1000) + ')', Value: 5.6, Trend: 'Flat' },
            { WT: 'Date(' + ((baseNowSec - 120) * 1000) + ')', Value: '6.2', Trend: 'Flat' },
            { WT: 'Date(' + ((baseNowSec - 180) * 1000) + ')', Value: 12, Trend: 'Flat' },
            { WT: 'Date(' + ((baseNowSec - 240) * 1000) + ')', Value: 120, Trend: 'Flat', Unit: 'mmol/L' },
            // L4: missing Trend key rejected
            { WT: 'Date(' + ((baseNowSec - 300) * 1000) + ')', Value: 120 }
        ];
        const h6Res = contract.validateReadingsResponse(200, { 'content-type': 'application/json' }, JSON.stringify(badValues), baseNowSec);
        assert.equal(h6Res.ok, false);
        assert.equal(h6Res.compatible, false);
        assert.equal(h6Res.fault.code, 'no_valid_readings');

        // M1 + Item 16: InvalidArgument on auth endpoint without applicationId -> auth_error; with applicationId -> api_incompatible
        const invAuth = contract.classifyFault(500, { 'content-type': 'application/json' }, JSON.stringify({ Code: 'InvalidArgument' }), 'auth');
        assert.equal(invAuth.isAuthFailure, true);
        assert.equal(invAuth.isApiIncompatible, false);
        assert.equal(invAuth.isSessionFault, false);
        const invAppId = contract.classifyFault(500, { 'content-type': 'application/json' }, JSON.stringify({ Code: 'InvalidArgument', Message: 'Invalid applicationId' }), 'auth');
        assert.equal(invAppId.isApiIncompatible, true);
        assert.equal(invAppId.isSessionFault, false);

        // M2: Non-WCF 400, 422, 204, and WT epoch-seconds (1970) -> api_incompatible
        assert.equal(contract.classifyFault(400, { 'content-type': 'application/json' }, JSON.stringify({ title: 'Bad Request' }), 'read').isApiIncompatible, true);
        assert.equal(contract.classifyFault(422, { 'content-type': 'application/json' }, JSON.stringify({ error: 'unprocessable' }), 'read').isApiIncompatible, true);
        assert.equal(contract.classifyFault(204, null, '', 'read').isApiIncompatible, true);
        const secWt = contract.validateReadingsResponse(
            200,
            { 'content-type': 'application/json' },
            JSON.stringify([{ WT: 'Date(' + (baseNowSec - 60) + ')', Value: 120, Trend: 'Flat' }]),
            baseNowSec
        );
        assert.equal(secWt.compatible, false);
        assert.equal(secWt.fault.code, 'no_valid_readings');

        // M3: driftConsecutiveFails resets on network_error AND 2 strikes 61s apart do not confirm (120s span / 3rd strike)
        const telMap = new Map();
        const telStore = new SyncTelemetryStore({
            storage: {
                getItem: (k) => (telMap.has(k) ? telMap.get(k) : null),
                setItem: (k, v) => telMap.set(k, v)
            }
        });
        const tBase = 1_780_000_000_000;
        telStore.recordDrift(false, 'http_404', tBase);
        assert.equal(telStore.load(tBase).driftConsecutiveFails, 1);
        telStore.recordFailure('network_error', tBase + 10_000);
        assert.equal(telStore.load(tBase + 10_000).driftConsecutiveFails, 0);

        telStore.recordDrift(false, 'http_404', tBase + 20_000);
        const at61 = telStore.recordDrift(false, 'http_404', tBase + 81_000);
        assert.equal(at61.apiCompatible, true, '2 strikes 61s apart must NOT trip 1h api_err');
        const strike3 = telStore.recordDrift(false, 'http_404', tBase + 90_000);
        assert.equal(strike3.apiCompatible, false, '3rd strike must confirm api_err');

        // M4: Empty 200 [] MUST NOT clear confirmed reading-schema api_err
        const stillDrifted = telStore.recordDrift(false, 'no_valid_readings', tBase + 100_000, { forceConfirmed: true });
        assert.equal(stillDrifted.apiCompatible, false);
        const afterEmpty = telStore.recordSuccess(tBase + 200_000, { isEmpty: true, hasInWindow: false });
        assert.equal(afterEmpty.apiCompatible, false, '200 [] must not clear reading-schema api_err');
        assert.equal(afterEmpty.lastErrorKind, 'api_incompatible');

        // M5: Backward wall-clock jump sanitizes future timestamps (survives disconnect)
        const futureMs = tBase + 86_400_000 * 30;
        telStore.recordHealthProbe(futureMs);
        telStore.recordLockout(futureMs);
        telStore.recordActionRefresh(futureMs);
        const afterJump = telStore.resetForDisconnect(5, tBase + 500_000);
        assert.equal(afterJump.lastHealthProbeMs, 0);
        assert.equal(afterJump.lastActionRefreshMs, 0);
        assert.ok(afterJump.lockoutUntilMs <= tBase + 500_000 + SyncTelemetryStore.LOCKOUT_COOLDOWN_MS);

        // L2: validateProbeResponse rejects 404 even with InvalidArgument body
        assert.equal(contract.validateProbeResponse(404, { 'content-type': 'application/json' }, '{"Code":"InvalidArgument"}').compatible, false);

        // L3: case-sensitive Headers.get('Content-Type'), HTML fragment <h1>, and missing headers on corrupt HTTP 200 body
        const caseOnlyHeaders = { get: (k) => (k === 'Content-Type' ? 'application/json' : null) };
        assert.equal(contract.validateProbeResponse(500, caseOnlyHeaders, '{"Code":"SessionIdNotFound"}').compatible, true);
        assert.equal(contract.validateProbeResponse(404, { 'content-type': 'text/plain' }, '<h1>404 Not Found</h1>').isTransient, true);
        assert.equal(contract.validateReadingsResponse(200, null, '<xml>broken</xml>', baseNowSec).compatible, false);

        // H-New-1: Backward clock jump persists clamped deadlines once (no sliding-window livelock)
        const jumpMap = new Map();
        const jumpStore = new SyncTelemetryStore({
            storage: {
                getItem: (k) => (jumpMap.has(k) ? jumpMap.get(k) : null),
                setItem: (k, v) => jumpMap.set(k, v)
            }
        });
        const jNow = 1_780_000_000_000;
        jumpStore.recordFailure('network_error', jNow + 30 * 86_400_000);
        jumpStore.recordLockout(jNow + 30 * 86_400_000);
        const clamped1 = jumpStore.load(jNow);
        const persistedAfterJump = JSON.parse(jumpMap.get('dexcom_telemetry_v1'));
        assert.equal(persistedAfterJump.nextAllowedFetchMs, clamped1.nextAllowedFetchMs, 'clamped nextAllowedFetchMs must be persisted');
        assert.equal(persistedAfterJump.lockoutUntilMs, clamped1.lockoutUntilMs, 'clamped lockoutUntilMs must be persisted');
        assert.ok(persistedAfterJump.nextAllowedFetchMs <= jNow + 900_000);
        assert.ok(persistedAfterJump.lockoutUntilMs <= jNow + 300_000);
        // Advancing past clamped deadline must NOT slide forward
        const afterExpiry = jumpStore.load(jNow + 901_000);
        assert.equal(afterExpiry.nextAllowedFetchMs, clamped1.nextAllowedFetchMs);
        assert.ok(afterExpiry.nextAllowedFetchMs < jNow + 901_000);

        // H-New-2: Hyperglycemic mmol/L batch [21.4, 21.0, 20.6], single [21.0], and Units:'mmol/L' fail entire batch
        const mmolBatch = [
            { WT: 'Date(' + ((baseNowSec - 60) * 1000) + ')', Value: 21.4, Trend: 'Flat' },
            { WT: 'Date(' + ((baseNowSec - 360) * 1000) + ')', Value: 21.0, Trend: 'Flat' },
            { WT: 'Date(' + ((baseNowSec - 660) * 1000) + ')', Value: 20.6, Trend: 'Flat' }
        ];
        assert.equal(contract.validateReadingsResponse(200, { 'content-type': 'application/json' }, JSON.stringify(mmolBatch), baseNowSec).compatible, false);
        assert.equal(contract.validateReadingsResponse(200, { 'content-type': 'application/json' }, JSON.stringify([{ WT: 'Date(' + ((baseNowSec - 60) * 1000) + ')', Value: 21, Trend: 'Flat' }]), baseNowSec).compatible, false);
        assert.equal(contract.validateReadingsResponse(200, { 'content-type': 'application/json' }, JSON.stringify([{ WT: 'Date(' + ((baseNowSec - 60) * 1000) + ')', Value: 120, Trend: 'Flat', Units: 'mmol/L' }]), baseNowSec).compatible, false);
        assert.equal(contract.validateReadingsResponse(200, { 'content-type': 'application/json' }, JSON.stringify([{ WT: 'Date(' + ((baseNowSec - 60) * 1000) + ')', Value: 39, Trend: 'Flat' }]), baseNowSec).ok, true);

        // M-New-1 + Item 21: Auth probe accepts SSO_AuthenticateMaxAttemptsExceeded; both probes treat SSO_InternalError & bare non-WCF 401/403 as transient
        assert.equal(contract.validateAuthProbeResponse(500, { 'content-type': 'application/json' }, '{"Code":"SSO_AuthenticateMaxAttemptsExceeded"}').compatible, true);
        assert.equal(contract.validateAuthProbeResponse(500, { 'content-type': 'application/json' }, '{"Code":"SSO_InternalError"}').isTransient, true);
        assert.equal(contract.validateProbeResponse(500, { 'content-type': 'application/json' }, '{"Code":"SSO_ServiceUnavailable"}').isTransient, true);
        assert.equal(contract.validateProbeResponse(403, { 'content-type': 'application/json' }, '{"message":"WAF block"}').isTransient, true);
        assert.equal(contract.validateAuthProbeResponse(403, { 'content-type': 'application/json' }, '{"message":"WAF block"}').isTransient, true);
        assert.equal(contract.validateProbeResponse(401, { 'content-type': 'application/json' }, '{"message":"Bearer required"}').isTransient, true);
        assert.equal(contract.validateProbeResponse(401, { 'content-type': 'application/json' }, '{"message":"Bearer required"}').compatible, null);

        // M-New-2: Fault probe does NOT wipe confirmed reading-schema drift (no_valid_readings)
        const hSchema = harness.create();
        hSchema.dexcom.seedReadings([{ ts: hSchema.clock.nowSec() - 30, value: 118, trend: 4 }]);
        await connectDefault(hSchema);
        hSchema.clock.advance(320_000);
        hSchema.dexcom.enqueue('ReadPublisherLatestGlucoseValues', { status: 200, body: [{ bg: 118 }] });
        await hSchema.source('health', 'glucose', { properties: ALL_PROPS });
        hSchema.clock.advance(130_000);
        hSchema.dexcom.enqueue('ReadPublisherLatestGlucoseValues', { status: 200, body: [{ bg: 118 }] });
        const schemaErr = await hSchema.source('health', 'glucose', { properties: ALL_PROPS });
        assert.equal(schemaErr.data.instances[0].properties.status.shortText.text, 'api_err');
        const schemaProbe = await hSchema.config({ type: 'check_api_health', region: 'us' });
        assert.equal(schemaProbe.ok, true);
        assert.equal(schemaProbe.message, 'Dexcom service changed. Check for a plugin update.');
        assert.equal(schemaProbe.probe.compatible, false);
        assert.equal(schemaProbe.probe.code, 'no_valid_readings');
        assert.equal(schemaProbe.state.apiCompatible, false);

        // L-New-2: Empty initial sessionId + InvalidArgument on first read escalates to api_incompatible
        const hNoSid = harness.create();
        hNoSid.dexcom.seedReadings([{ ts: hNoSid.clock.nowSec() - 30, value: 118, trend: 4 }]);
        await connectDefault(hNoSid);
        const vNoSid = hNoSid.getSecureJson('dexcom_vault_v1');
        vNoSid.sessionId = '';
        hNoSid.secureStorageRaw.set('dexcom_vault_v1', JSON.stringify(vNoSid));
        hNoSid.clock.advance(320_000);
        hNoSid.dexcom.enqueue('ReadPublisherLatestGlucoseValues', { status: 500, body: { Code: 'InvalidArgument' } });
        await hNoSid.source('health', 'glucose', { properties: ALL_PROPS });
        assert.equal(hNoSid.getLocalJson('dexcom_telemetry_v1').driftConsecutiveFails, 1);

        // L-New-3: validateProbeResponse rejects HTTP 200 WCF fault JSON
        assert.equal(contract.validateProbeResponse(200, { 'content-type': 'application/json' }, '{"Code":"SessionIdNotFound"}').compatible, false);

        // L-New-4a: Frozen error containing secret "redirect" must not throw or false-trigger isRedirect
        const { HttpTransport } = require(path.join(ROOT, 'src', 'plugin', 'http_transport'));
        const ht = new HttpTransport({
            fetchFn: async () => {
                const e = new TypeError('network failed for redirectSecretPw');
                Object.freeze(e);
                throw e;
            }
        });
        await assert.rejects(
            () => ht.postJson('https://share2.dexcom.com/ok', 'share2.dexcom.com', null, { secrets: { password: 'redirectSecretPw' } }),
            (err) => !err.isRedirect && !String(err.message).includes('redirectSecretPw')
        );
    });

    it('built pebble-dexcom-plugin.pbw (when present) has strictly 3 entries', () => {
        const pbwPath = path.join(ROOT, 'build', 'pebble-dexcom-plugin.pbw');
        if (!fs.existsSync(pbwPath)) {
            return;
        }
        const buf = fs.readFileSync(pbwPath);
        const entries = [];
        let pos = 0;
        while (pos + 30 <= buf.length && buf.readUInt32LE(pos) === 0x04034b50) {
            const compSize = buf.readUInt32LE(pos + 18);
            const nameLen = buf.readUInt16LE(pos + 26);
            const extraLen = buf.readUInt16LE(pos + 28);
            entries.push(buf.subarray(pos + 30, pos + 30 + nameLen).toString('utf8'));
            pos += 30 + nameLen + extraLen + compSize;
        }
        entries.sort();
        assert.equal(entries.length, 3, `Expected strictly 3 entries in pbw, got: ${JSON.stringify(entries)}`);
        assert.deepEqual(entries, ['appinfo.json', 'plugin.js', 'src/config.html']);
    });
});
