'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');
const DEFAULT_START_MS = Date.parse('2026-06-15T15:00:00Z');
const ZERO_UUID = '00000000-0000-0000-0000-000000000000';
const PROBE_SESSION_ID = '11111111-1111-1111-1111-111111111111';
const DEFAULT_ACCOUNT_ID = '11111111-2222-4333-8444-555555555555';
const DEFAULT_SESSION_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

const REGION_HOSTS = Object.freeze({
    us: 'share2.dexcom.com',
    ous: 'shareous1.dexcom.com',
    jp: 'share.dexcom.jp'
});

const TREND_NAMES = Object.freeze([
    'None',
    'DoubleUp',
    'SingleUp',
    'FortyFiveUp',
    'Flat',
    'FortyFiveDown',
    'SingleDown',
    'DoubleDown'
]);

function clone(value) {
    return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function loadBundleSource() {
    const bundlePath = path.join(ROOT, 'plugin.js');
    const bundlerPath = path.join(ROOT, 'scripts', 'bundle_plugin.js');
    if (fs.existsSync(bundlerPath)) {
        const bundler = require(bundlerPath);
        if (bundler && typeof bundler.buildPluginBundle === 'function') {
            const tmpOut = path.join(os.tmpdir(), 'pebble-dexcom-plugin-test-' + process.pid + '-' + Date.now() + '.js');
            try {
                const out = bundler.buildPluginBundle({ projectRoot: ROOT, outputPath: tmpOut });
                if (typeof out === 'string' && out.length > 0) {
                    return out;
                }
                if (out && typeof out.content === 'string' && out.content.length > 0) {
                    return out.content;
                }
                if (out && typeof out.code === 'string' && out.code.length > 0) {
                    return out.code;
                }
                if (out && typeof out.bundle === 'string' && out.bundle.length > 0) {
                    return out.bundle;
                }
            } finally {
                try { fs.unlinkSync(tmpOut); } catch (_) {}
            }
        }
    }
    return fs.readFileSync(bundlePath, 'utf8');
}

// Verbatim blocked global list from coredevices/libpebble3 JsEngine.android.kt LOCKDOWN_JS.
const ANDROID_LOCKDOWN_BLOCKED = [
    'fetch', 'XMLHttpRequest', 'WebSocket', 'EventSource', 'Worker', 'SharedWorker',
    'ServiceWorker', 'importScripts', 'postMessage', 'BroadcastChannel',
    'RTCPeerConnection', 'webkitRTCPeerConnection', 'Audio', 'AudioContext', 'webkitAudioContext', 'Image',
    'Notification', 'navigator', 'document', 'indexedDB', 'openDatabase', 'caches',
    'sessionStorage', 'localStorage', 'alert', 'confirm', 'prompt', 'open', 'print',
    'requestAnimationFrame', 'MutationObserver', 'FileReader', 'Bluetooth',
    'setTimeout', 'setInterval', 'clearTimeout', 'clearInterval', 'geolocation',
    'speechSynthesis', 'getComputedStyle', 'matchMedia', 'screen', 'history',
    'location', 'frames', 'parent', 'top', 'opener', 'self', 'window'
];

const ANDROID_LOCKDOWN_SCRIPT = new vm.Script(
    '(function (global) {' +
    '  var blocked = ' + JSON.stringify(ANDROID_LOCKDOWN_BLOCKED) + ';' +
    '  blocked.forEach(function (key) {' +
    '    try {' +
    '      Object.defineProperty(global, key, {' +
    '        get: function () { throw new Error(key + " is not available to plugins"); },' +
    '        configurable: true' +
    '      });' +
    '    } catch (e) {}' +
    '  });' +
    '})(globalThis);',
    { filename: 'lockdown.js' }
);

let cachedBundleScript = null;
let cachedBundleSource = null;

function getBundleScript() {
    if (!cachedBundleScript) {
        cachedBundleSource = loadBundleSource();
        cachedBundleScript = new vm.Script(
            cachedBundleSource + '\nglobalThis.__dexcomLoader = (typeof __loader !== "undefined" ? __loader : null);',
            { filename: 'plugin.js' }
        );
    }
    return cachedBundleScript;
}

function resetBundleCache() {
    cachedBundleScript = null;
    cachedBundleSource = null;
}

function parseUrlParts(rawUrl) {
    const m = /^(https?):\/\/([^/?#]+)(\/[^?#]*)?(?:\?([^#]*))?/.exec(String(rawUrl || ''));
    if (!m) {
        return { protocol: '', host: '', path: '', query: {} };
    }
    const query = {};
    if (m[4]) {
        m[4].split('&').forEach((pair) => {
            if (!pair) return;
            const eq = pair.indexOf('=');
            const k = eq === -1 ? decodeURIComponent(pair) : decodeURIComponent(pair.slice(0, eq));
            const v = eq === -1 ? '' : decodeURIComponent(pair.slice(eq + 1));
            query[k] = v;
        });
    }
    return {
        protocol: m[1],
        host: m[2],
        path: m[3] || '/',
        query
    };
}

function createVirtualClock(startMs) {
    let nowMs = typeof startMs === 'number' ? startMs : DEFAULT_START_MS;
    let nextTimerId = 1;
    const timers = new Map();

    function scheduleTimer(fn, delayMs) {
        const id = nextTimerId++;
        const delay = Math.max(0, Number(delayMs) || 0);
        timers.set(id, { id, fn, fireAt: nowMs + delay });
        return id;
    }

    function cancelTimer(id) {
        timers.delete(id);
    }

    async function flushMicrotasks(rounds) {
        const count = rounds || 12;
        for (let i = 0; i < count; i++) {
            await Promise.resolve();
        }
    }

    function advance(ms) {
        nowMs += Math.max(0, Number(ms) || 0);
        return nowMs;
    }

    async function tickAsync(ms) {
        const target = nowMs + Math.max(0, Number(ms) || 0);
        while (true) {
            let earliest = null;
            for (const entry of timers.values()) {
                if (entry.fireAt <= target) {
                    if (!earliest || entry.fireAt < earliest.fireAt || (entry.fireAt === earliest.fireAt && entry.id < earliest.id)) {
                        earliest = entry;
                    }
                }
            }
            if (!earliest) {
                break;
            }
            timers.delete(earliest.id);
            nowMs = Math.max(nowMs, earliest.fireAt);
            earliest.fn();
            await flushMicrotasks(16);
        }
        nowMs = target;
        await flushMicrotasks(16);
        return nowMs;
    }

    function createPhoneDate() {
        function PhoneDate(...args) {
            if (!(this instanceof PhoneDate)) {
                return new Date(nowMs).toString();
            }
            if (args.length === 0) {
                return new Date(nowMs);
            }
            return new Date(...args);
        }
        PhoneDate.prototype = Date.prototype;
        PhoneDate.now = () => nowMs;
        PhoneDate.UTC = Date.UTC;
        PhoneDate.parse = Date.parse;
        return PhoneDate;
    }

    return {
        now: () => nowMs,
        nowSec: () => Math.floor(nowMs / 1000),
        set: (ms) => { nowMs = ms; return nowMs; },
        advance,
        tickAsync,
        flushMicrotasks,
        setTimeout: scheduleTimer,
        clearTimeout: cancelTimer,
        activeTimerCount: () => timers.size,
        clearAllTimers: () => timers.clear(),
        Date: createPhoneDate()
    };
}

function makeResponse(status, body, headers, responseUrl, omitHeaders) {
    const lower = {};
    Object.keys(headers || {}).forEach((k) => {
        lower[k.toLowerCase()] = String(headers[k]);
    });
    let text;
    if (body === undefined || body === null) {
        text = '';
    } else if (typeof body === 'string') {
        text = body;
    } else {
        text = JSON.stringify(body);
        if (!lower['content-type']) {
            lower['content-type'] = 'application/json; charset=utf-8';
        }
    }
    const resp = {
        status,
        ok: status >= 200 && status < 300,
        statusText: String(status),
        text: () => Promise.resolve(text),
        json: () => Promise.resolve().then(() => JSON.parse(text))
    };
    if (!omitHeaders) {
        resp.headers = {
            get: (name) => {
                const key = String(name).toLowerCase();
                return Object.prototype.hasOwnProperty.call(lower, key) ? lower[key] : null;
            }
        };
    }
    if (responseUrl !== undefined) {
        resp.url = responseUrl;
    }
    return resp;
}

function createDeferred() {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

function formatDexcomReading(r) {
    const trend = typeof r.trend === 'number'
        ? (TREND_NAMES[r.trend] || 'None')
        : (r.trend !== undefined ? r.trend : 'Flat');
    const ms = Math.floor(r.ts) * 1000;
    return {
        WT: 'Date(' + ms + ')',
        ST: 'Date(' + ms + ')',
        DT: 'Date(' + ms + '+0000)',
        Value: r.value,
        Trend: trend
    };
}

function createFakeDexcom(clock, getPermission) {
    const fake = {
        region: 'us',
        username: 'alice@example.com',
        password: 'SecretPassword!99',
        accountId: DEFAULT_ACCOUNT_ID,
        sessionId: DEFAULT_SESSION_ID,
        validSessionIds: new Set([DEFAULT_SESSION_ID]),
        readings: [],
        requests: [],
        oneShotHandlers: [],
        persistentHandlers: [],
        responseUrlMode: 'match', // 'match' | 'empty' | 'undefined' | 'mismatch'
        mismatchUrl: 'https://attacker.example.com/redirected',
        omitResponseHeaders: false,
        notAllowedHosts: new Set(),

        setCredentials(username, password, region, ids) {
            fake.username = username;
            fake.password = password;
            if (region) fake.region = region;
            if (ids && ids.accountId) fake.accountId = ids.accountId;
            if (ids && ids.sessionId) {
                fake.sessionId = ids.sessionId;
                fake.validSessionIds = new Set([ids.sessionId]);
            }
            return fake;
        },

        seedReadings(list) {
            fake.readings = list.map((r) => ({
                ts: Math.floor(r.ts),
                value: r.value,
                trend: r.trend !== undefined ? r.trend : 4
            }));
            return fake;
        },

        addReading(ts, value, trend) {
            fake.readings.push({
                ts: Math.floor(ts),
                value,
                trend: trend !== undefined ? trend : 4
            });
            return fake;
        },

        invalidateSession() {
            fake.validSessionIds.clear();
            return fake;
        },

        issueNewSession(newId) {
            fake.sessionId = newId || ('bbbbbbbb-cccc-4ddd-8eee-' + String(fake.requests.length + 1).padStart(12, '0'));
            fake.validSessionIds.add(fake.sessionId);
            return fake.sessionId;
        },

        /** Queue a one-shot handler matched by endpoint substring/regex/fn or '*' */
        enqueue(match, handler) {
            if (typeof match === 'function' && handler === undefined) {
                fake.oneShotHandlers.push({ match: () => true, handler: match });
            } else {
                fake.oneShotHandlers.push({ match, handler });
            }
            return fake;
        },

        /** Register a persistent handler checked before built-ins */
        on(match, handler) {
            fake.persistentHandlers.unshift({ match, handler });
            return fake;
        },

        clearHandlers() {
            fake.oneShotHandlers = [];
            fake.persistentHandlers = [];
            return fake;
        },

        calls(filter) {
            if (!filter) return fake.requests.slice();
            return fake.requests.filter((r) => {
                if (filter instanceof RegExp) return filter.test(r.url);
                if (typeof filter === 'function') return filter(r);
                return r.path.indexOf(filter) !== -1 || r.host === filter;
            });
        },

        resetCalls() {
            fake.requests = [];
        }
    };

    function matches(rule, req) {
        if (rule === '*' || rule === null || rule === undefined) return true;
        if (typeof rule === 'function') return !!rule(req);
        if (rule instanceof RegExp) return rule.test(req.url);
        return req.path.indexOf(String(rule)) !== -1 || req.url.indexOf(String(rule)) !== -1;
    }

    function computeResponseUrl(reqUrl, overrideUrl) {
        if (overrideUrl !== undefined) return overrideUrl;
        if (fake.responseUrlMode === 'undefined') return undefined;
        if (fake.responseUrlMode === 'empty') return '';
        if (fake.responseUrlMode === 'mismatch') return fake.mismatchUrl;
        return reqUrl;
    }

    function resolveHandlerResult(res, req) {
        if (!res) return null;
        if (res.timeout) {
            return Promise.reject(new TypeError('fetch timeout: ' + req.url));
        }
        if (res.hang) {
            return new Promise(() => {});
        }
        if (res.error) {
            return Promise.reject(res.error);
        }
        if (res.redirect) {
            return Promise.resolve(
                makeResponse(
                    res.status || 302,
                    '',
                    Object.assign({ location: res.redirect }, res.headers || {}),
                    computeResponseUrl(req.url, res.url),
                    fake.omitResponseHeaders
                )
            );
        }
        if (res.html !== undefined) {
            return Promise.resolve(
                makeResponse(
                    res.status || 200,
                    res.html,
                    Object.assign({ 'content-type': 'text/html; charset=utf-8' }, res.headers || {}),
                    computeResponseUrl(req.url, res.url),
                    fake.omitResponseHeaders
                )
            );
        }
        const urlArg = Object.prototype.hasOwnProperty.call(res, 'url') ? res.url : undefined;
        const responseUrl = Object.prototype.hasOwnProperty.call(res, 'url')
            ? urlArg
            : computeResponseUrl(req.url, undefined);
        return Promise.resolve(makeResponse(res.status || 200, res.body, res.headers, responseUrl, fake.omitResponseHeaders));
    }

    function builtIn(req) {
        const expectedHost = REGION_HOSTS[fake.region];
        if (req.path === '/ShareWebServices/Services/General/AuthenticatePublisherAccount') {
            const body = req.body || {};
            if (body.applicationId !== 'd89443d2-327c-4a6f-89e5-496bbb0317db') {
                return { status: 500, body: { Code: 'ApplicationIdNotFound', Message: 'Application ID not found' } };
            }
            if (req.host !== expectedHost) {
                return { status: 500, body: { Code: 'AccountNotFound', Message: 'Wrong region host' } };
            }
            if (body.accountName !== fake.username) {
                return { status: 500, body: { Code: 'SSO_AuthenticateAccountNotFound', Message: 'Account not found' } };
            }
            if (body.password !== fake.password) {
                return { status: 500, body: { Code: 'SSO_AuthenticatePasswordInvalid', Message: 'Invalid password' } };
            }
            return {
                status: 200,
                headers: { 'content-type': 'application/json; charset=utf-8' },
                body: JSON.stringify(fake.accountId)
            };
        }

        if (req.path === '/ShareWebServices/Services/General/LoginPublisherAccountById') {
            const body = req.body || {};
            if (body.applicationId !== 'd89443d2-327c-4a6f-89e5-496bbb0317db') {
                return { status: 500, body: { Code: 'ApplicationIdNotFound', Message: 'Application ID not found' } };
            }
            if (req.host !== expectedHost) {
                return { status: 500, body: { Code: 'AccountNotFound', Message: 'Wrong region host' } };
            }
            if (body.accountId !== fake.accountId) {
                return { status: 500, body: { Code: 'AccountNotFound', Message: 'Account ID not found' } };
            }
            if (body.password !== fake.password) {
                return { status: 500, body: { Code: 'AccountPasswordInvalid', Message: 'Password invalid' } };
            }
            fake.validSessionIds.add(fake.sessionId);
            return {
                status: 200,
                headers: { 'content-type': 'application/json; charset=utf-8' },
                body: JSON.stringify(fake.sessionId)
            };
        }

        if (req.path === '/ShareWebServices/Services/Publisher/ReadPublisherLatestGlucoseValues') {
            const sid = req.query.sessionId || '';
            if (sid === ZERO_UUID) {
                return { status: 200, headers: {}, body: '' };
            }
            if (sid === PROBE_SESSION_ID) {
                return { status: 500, body: { Code: 'SessionIdNotFound', Message: 'Failed to find session object.' } };
            }
            if (!fake.validSessionIds.has(sid)) {
                return { status: 500, body: { Code: 'SessionNotValid', Message: 'Session not valid.' } };
            }
            const minutes = Math.max(1, parseInt(req.query.minutes, 10) || 1440);
            const maxCount = Math.max(1, parseInt(req.query.maxCount, 10) || 1);
            const nowSec = clock.nowSec();
            const cutoff = nowSec - minutes * 60;
            const filtered = fake.readings
                .filter((r) => r.ts >= cutoff && r.ts <= nowSec + 300)
                .sort((a, b) => b.ts - a.ts)
                .slice(0, maxCount)
                .map(formatDexcomReading);
            return { status: 200, body: filtered };
        }

        return { status: 404, body: { Code: 'NotFound', Message: 'Unknown endpoint' } };
    }

    fake.fetch = function fakeFetch(url, init) {
        const opts = init || {};
        const parsed = parseUrlParts(url);
        const headers = {};
        if (opts.headers) {
            Object.keys(opts.headers).forEach((k) => {
                headers[k.toLowerCase()] = String(opts.headers[k]);
            });
        }
        let bodyObj = null;
        if (typeof opts.body === 'string' && opts.body.length > 0) {
            try {
                bodyObj = JSON.parse(opts.body);
            } catch (_) {
                bodyObj = opts.body;
            }
        }
        const req = {
            method: (opts.method || 'GET').toUpperCase(),
            url: String(url),
            protocol: parsed.protocol,
            host: parsed.host,
            path: parsed.path,
            query: parsed.query,
            headers,
            rawBody: opts.body,
            body: bodyObj,
            init: opts
        };
        fake.requests.push(req);

        // Enforce NotAllowedError if host is denied in permissions or explicitly blocked
        const permState = getPermission('Internet/' + req.host);
        if (permState === 'denied' || fake.notAllowedHosts.has(req.host)) {
            const err = new Error('NotAllowedError: network request to ' + req.url + ' is not permitted');
            err.name = 'NotAllowedError';
            return Promise.reject(err);
        }

        // Check one-shot handlers first
        for (let i = 0; i < fake.oneShotHandlers.length; i++) {
            if (matches(fake.oneShotHandlers[i].match, req)) {
                const entry = fake.oneShotHandlers.splice(i, 1)[0];
                const out = typeof entry.handler === 'function' ? entry.handler(req) : entry.handler;
                if (out && typeof out.then === 'function') {
                    return out.then((resolved) => resolveHandlerResult(resolved, req));
                }
                return resolveHandlerResult(out, req);
            }
        }

        // Check persistent handlers
        for (let i = 0; i < fake.persistentHandlers.length; i++) {
            if (matches(fake.persistentHandlers[i].match, req)) {
                const out = typeof fake.persistentHandlers[i].handler === 'function'
                    ? fake.persistentHandlers[i].handler(req)
                    : fake.persistentHandlers[i].handler;
                if (out && typeof out.then === 'function') {
                    return out.then((resolved) => resolveHandlerResult(resolved, req));
                }
                return resolveHandlerResult(out, req);
            }
        }

        return resolveHandlerResult(builtIn(req), req);
    };

    return fake;
}

function create(options) {
    const opts = options || {};
    const clock = createVirtualClock(opts.startMs);
    const localMap = new Map();
    const secureMap = new Map();
    const permissionsMap = new Map([
        ['Internet/share2.dexcom.com', 'granted'],
        ['Internet/shareous1.dexcom.com', 'granted'],
        ['Internet/share.dexcom.jp', 'granted']
    ]);
    let permissionsApiEnabled = opts.permissionsApi !== false;

    const metrics = {
        secureReadCount: 0,
        secureWriteCount: 0,
        secureRemoveCount: 0,
        localReadCount: 0,
        localWriteCount: 0,
        localRemoveCount: 0
    };

    const secureHooks = {
        onGet: null,
        onSet: null,
        onRemove: null
    };

    const permissionHooks = {
        onQuery: null
    };

    const localStorage = {
        getItem: (k) => {
            metrics.localReadCount++;
            const key = String(k);
            return localMap.has(key) ? localMap.get(key) : null;
        },
        setItem: (k, v) => {
            metrics.localWriteCount++;
            localMap.set(String(k), String(v));
        },
        removeItem: (k) => {
            metrics.localWriteCount++;
            metrics.localRemoveCount++;
            localMap.delete(String(k));
        },
        clear: () => {
            metrics.localWriteCount++;
            localMap.clear();
        },
        key: (i) => Array.from(localMap.keys())[i] || null,
        get length() {
            return localMap.size;
        }
    };

    const dexcom = createFakeDexcom(clock, (permName) => {
        if (!permissionsApiEnabled) return 'granted';
        return permissionsMap.has(permName) ? permissionsMap.get(permName) : 'granted';
    });

    const h = {
        clock,
        dexcom,
        metrics,
        localStorageRaw: localMap,
        secureStorageRaw: secureMap,
        secureHooks,
        permissionHooks,
        logs: [],
        refreshed: [],
        configMessages: [],

        resetMetrics() {
            metrics.secureReadCount = 0;
            metrics.secureWriteCount = 0;
            metrics.secureRemoveCount = 0;
            metrics.localReadCount = 0;
            metrics.localWriteCount = 0;
            metrics.localRemoveCount = 0;
        },

        setPermission(name, state) {
            permissionsMap.set(name, state);
            return h;
        },

        setPermissionsApi(enabled) {
            permissionsApiEnabled = !!enabled;
            return h;
        },

        getLocalJson(key) {
            const raw = localMap.get(key);
            return raw ? JSON.parse(raw) : null;
        },

        getSecureJson(key) {
            const raw = secureMap.get(key);
            return raw ? JSON.parse(raw) : null;
        },

        /** Load bundled plugin.js in a fresh Android LOCKDOWN_JS vm context */
        spawnEngine() {
            const handlers = {};
            const bundleScript = getBundleScript();

            const secureStorage = {
                getItem: (k) => {
                    metrics.secureReadCount++;
                    const key = String(k);
                    const val = secureMap.has(key) ? secureMap.get(key) : null;
                    if (secureHooks.onGet) {
                        return Promise.resolve(secureHooks.onGet(key, val));
                    }
                    return Promise.resolve(val);
                },
                setItem: (k, v) => {
                    metrics.secureWriteCount++;
                    const key = String(k);
                    const str = String(v);
                    if (secureHooks.onSet) {
                        return Promise.resolve(secureHooks.onSet(key, str, () => secureMap.set(key, str)));
                    }
                    secureMap.set(key, str);
                    return Promise.resolve();
                },
                removeItem: (k) => {
                    metrics.secureWriteCount++;
                    metrics.secureRemoveCount++;
                    const key = String(k);
                    if (secureHooks.onRemove) {
                        return Promise.resolve(secureHooks.onRemove(key, () => secureMap.delete(key)));
                    }
                    secureMap.delete(key);
                    return Promise.resolve();
                }
            };

            const Pebble = {
                registerSourceHandler: (fn) => { handlers.source = fn; },
                registerActionHandler: (fn) => { handlers.action = fn; },
                registerConfigHandler: (fn) => { handlers.config = fn; },
                refreshSources: (keys) => { h.refreshed.push(clone(keys)); },
                sendConfigMessage: (msg) => { h.configMessages.push(clone(msg)); },
                sendMessage: (target, msg) => { h.configMessages.push({ target, message: clone(msg) }); },
                secureStorage
            };

            if (permissionsApiEnabled) {
                Pebble.permissions = {
                    query: (name) => {
                        const defaultState = permissionsMap.has(name) ? permissionsMap.get(name) : 'granted';
                        if (permissionHooks.onQuery) {
                            return Promise.resolve(permissionHooks.onQuery(name, defaultState));
                        }
                        return Promise.resolve(defaultState);
                    }
                };
            }

            const consoleStub = {};
            ['log', 'info', 'warn', 'error', 'debug'].forEach((level) => {
                consoleStub[level] = (...args) => {
                    h.logs.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
                };
            });

            const ctx = vm.createContext({
                Date: clock.Date,
                JSON,
                Math,
                Object,
                Array,
                String,
                Number,
                Boolean,
                RegExp,
                Error,
                TypeError,
                RangeError,
                Promise,
                Map,
                Set,
                encodeURIComponent,
                decodeURIComponent,
                parseInt,
                parseFloat,
                isNaN,
                isFinite
            });
            ctx.globalThis = ctx;

            // Install verbatim Android LOCKDOWN_JS throwing getters
            ANDROID_LOCKDOWN_SCRIPT.runInContext(ctx);

            // Re-install ONLY the host APIs that JsPlugin.kt / FetchJs.kt / JsEngineLocalStorage.kt provide
            Object.defineProperty(ctx, 'localStorage', {
                value: localStorage,
                writable: false,
                configurable: true
            });
            Object.defineProperty(ctx, 'fetch', {
                value: dexcom.fetch,
                writable: true,
                configurable: true
            });
            Object.defineProperty(ctx, 'console', {
                value: consoleStub,
                writable: true,
                configurable: true
            });
            Object.defineProperty(ctx, 'Pebble', {
                value: Pebble,
                writable: true,
                configurable: true
            });

            bundleScript.runInContext(ctx);
            const loader = ctx.__dexcomLoader;

            return {
                handlers,
                Pebble,
                require: (mod) => (loader ? loader.require(mod) : null)
            };
        },

        /** Execute a single handler in a fresh cold-start engine */
        _runInEngine(engine, kind, request, makeRespond) {
            return new Promise((resolve, reject) => {
                let answer;
                let answered = false;
                let handlerDone = false;

                function finish() {
                    if (!answered || !handlerDone) return;
                    resolve(answer);
                }

                const respond = makeRespond((value) => {
                    if (answered) {
                        reject(new Error(kind + ' answered twice: ' + JSON.stringify(answer) + ' then ' + JSON.stringify(value)));
                        return;
                    }
                    answered = true;
                    answer = value;
                    finish();
                });

                const handler = engine.handlers[kind];
                if (!handler) {
                    reject(new Error('No ' + kind + ' handler registered'));
                    return;
                }

                Promise.resolve()
                    .then(() => handler(request, respond))
                    .then(() => {
                        handlerDone = true;
                        if (!answered) {
                            reject(new Error(kind + ' handler finished without answering'));
                            return;
                        }
                        finish();
                    }, (err) => {
                        reject(err);
                    });
            });
        },

        /** Cold-start source() call */
        source(category, item, request) {
            const engine = h.spawnEngine();
            const req = Object.assign({ category, item }, request || {});
            return h._runInEngine(engine, 'source', clone(req), (settle) => ({
                data: (data) => settle({ data: clone(data) }),
                error: (code, message) => settle({ error: { code, message } })
            }));
        },

        /** Cold-start action() call */
        action(name, args) {
            const engine = h.spawnEngine();
            return h._runInEngine(engine, 'action', { action: name, args: clone(args || {}) }, (settle) => ({
                ok: (result) => {
                    const r = result || {};
                    const ok = { text: r.text || null, refreshed: r.refreshed || [] };
                    if (r.semanticResult !== undefined) ok.semanticResult = r.semanticResult;
                    settle({ ok: clone(ok) });
                },
                error: (code, message) => settle({ error: { code, message } })
            }));
        },

        /** Single-shot config() call in a cold-start engine */
        config(message) {
            const engine = h.spawnEngine();
            return h._runInEngine(engine, 'config', clone(message), (settle) => (reply) => settle(clone(reply)));
        },

        /** Persistent Settings WebView _config_session for concurrent race testing */
        openConfigSession() {
            const engine = h.spawnEngine();
            let closed = false;
            return {
                engine,
                send(message) {
                    if (closed) {
                        return Promise.reject(new Error('Config session is closed'));
                    }
                    return h._runInEngine(engine, 'config', clone(message), (settle) => (reply) => settle(clone(reply)));
                },
                close() {
                    closed = true;
                }
            };
        }
    };

    return h;
}

module.exports = {
    create,
    createDeferred,
    resetBundleCache,
    loadBundleSource,
    REGION_HOSTS,
    ZERO_UUID,
    PROBE_SESSION_ID,
    DEFAULT_START_MS,
    DEFAULT_ACCOUNT_ID,
    DEFAULT_SESSION_ID
};
