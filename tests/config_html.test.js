'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const { GlucoseSourcePresenter } = require('../src/plugin/glucose_source_presenter');

const CONFIG_HTML_PATH = path.join(__dirname, '..', 'src', 'config.html');

function readConfigHtml() {
    return fs.readFileSync(CONFIG_HTML_PATH, 'utf8');
}

describe('Pebble Dexcom Plugin — Settings HTML (src/config.html)', () => {
    it('declares strict Content-Security-Policy meta tag', () => {
        const html = readConfigHtml();
        const metaMatch = html.match(/<meta\s+[^>]*http-equiv=["']Content-Security-Policy["'][^>]*>/i);
        assert.ok(metaMatch, 'src/config.html must include a Content-Security-Policy meta tag');
        const contentMatch = metaMatch[0].match(/content="([^"]+)"/i) || metaMatch[0].match(/content='([^']+)'/i);
        assert.ok(contentMatch, 'CSP meta tag must have a content attribute');
        const csp = contentMatch[1];

        const requiredDirectives = [
            "default-src 'none'",
            "style-src 'unsafe-inline'",
            "script-src 'unsafe-inline'",
            'img-src data:',
            "connect-src 'self' ws://127.0.0.1:* ws://localhost:*",
            "form-action 'none'",
            "base-uri 'none'"
        ];
        for (const directive of requiredDirectives) {
            assert.ok(csp.includes(directive), `CSP missing required directive: ${directive}`);
        }
    });

    it('contains zero unsafe DOM sinks, modal popups, legacy pebblejs:// bridge, jargon leakage, dead links, or zoom locks', () => {
        const html = readConfigHtml();
        const forbidden = [
            { pattern: /\binnerHTML\b/, label: 'innerHTML' },
            { pattern: /\bouterHTML\b/, label: 'outerHTML' },
            { pattern: /\binsertAdjacentHTML\b/, label: 'insertAdjacentHTML' },
            { pattern: /\bdocument\.write\b/, label: 'document.write' },
            { pattern: /\beval\s*\(/, label: 'eval(' },
            { pattern: /\balert\s*\(/, label: 'alert(' },
            { pattern: /\bconfirm\s*\(/, label: 'confirm(' },
            { pattern: /\bprompt\s*\(/, label: 'prompt(' },
            { pattern: /pebblejs:\/\//i, label: 'pebblejs://' },
            { pattern: /\breturn_to\b/, label: 'return_to' },
            { pattern: /dexcom\s+cgm/i, label: '"Dexcom CGM"' },
            { pattern: /health\/glucose/i, label: 'health/glucose' },
            { pattern: /unofficial\s+dexcom\s+share/i, label: 'Unofficial Dexcom Share' },
            { pattern: /https?:\/\//i, label: 'external URL (http/https)' },
            { pattern: /user-scalable\s*=\s*no/i, label: 'user-scalable=no' },
            { pattern: /maximum-scale\s*=\s*1\b/i, label: 'maximum-scale=1' }
        ];
        for (const rule of forbidden) {
            assert.equal(rule.pattern.test(html), false, `src/config.html must NOT contain ${rule.label}`);
        }
    });

    it('uses Pebble.sendMessage("plugin", ...) and protects any target="_blank" anchors with rel="noopener noreferrer"', () => {
        const html = readConfigHtml();
        assert.match(html, /Pebble\.sendMessage\s*\(\s*['"]plugin['"]/, 'must communicate via Pebble.sendMessage("plugin", ...)');

        const blankAnchors = html.match(/<a\b[^>]*target=["']_blank["'][^>]*>/gi) || [];
        for (const anchor of blankAnchors) {
            const relMatch = anchor.match(/\brel=["']([^"']+)["']/i);
            assert.ok(relMatch, `external anchor missing rel attribute: ${anchor}`);
            const tokens = relMatch[1].toLowerCase().split(/\s+/);
            assert.ok(tokens.includes('noopener'), `external anchor rel missing noopener: ${anchor}`);
            assert.ok(tokens.includes('noreferrer'), `external anchor rel missing noreferrer: ${anchor}`);
        }
    });

    it('uses Pebble Dexcom Plugin branding and enforces input maxlength=256', () => {
        const html = readConfigHtml();
        assert.ok(html.includes('Pebble Dexcom Plugin'), 'must display "Pebble Dexcom Plugin"');
        assert.ok(html.includes('Test API Contract'), 'must keep Test API Contract button');

        const maxLenMatches = html.match(/maxlength=["']256["']/gi) || [];
        assert.ok(maxLenMatches.length >= 2, 'username and password inputs must set maxlength="256"');
    });

    it('all inline <script> blocks parse as valid JavaScript', () => {
        const html = readConfigHtml();
        const scripts = [];
        const re = /<script\b[^>]*>([\s\S]*?)<\/script>/gi;
        let match;
        while ((match = re.exec(html)) !== null) {
            scripts.push(match[1]);
        }
        assert.ok(scripts.length >= 1, 'expected at least one inline <script> block');
        for (let i = 0; i < scripts.length; i++) {
            assert.doesNotThrow(() => {
                // eslint-disable-next-line no-new-func
                new Function(scripts[i]);
            }, `inline <script> #${i + 1} failed to parse as valid JavaScript`);
        }
    });

    it('avoids duplicate startup reach IPC, cleans up timers/password on hide/pagehide, and matches GlucoseSourcePresenter.toConfigState()', () => {
        const html = readConfigHtml();
        const loadMatch = html.match(/function\s+loadInitialState\s*\(\)\s*\{[\s\S]*?\n  \}/);
        assert.ok(loadMatch, 'must define loadInitialState()');
        assert.equal(/type\s*:\s*['"]reach['"]/.test(loadMatch[0]), false, 'loadInitialState() must NOT fire duplicate reach IPC');
        assert.match(html, /addEventListener\s*\(\s*['"]pagehide['"]/, 'must register pagehide cleanup');
        assert.match(html, /stopBackgroundTimers\s*\(\s*\)/, 'must clear timers when hidden/unloaded');
        assert.match(html, /\.finally\s*\(\s*function\s*\(\s*\)\s*\{[\s\S]*?resetPasswordVisibility\s*\(\s*\)/, 'must clear/hide password in connect finally()');

        // L4 + H3: lastProbeOverride lifecycle in Edit Login, Connect, and Test API Contract
        const editMatch = html.match(/function\s+handleEditLogin\s*\(\)\s*\{[\s\S]*?\n  \}/);
        assert.ok(editMatch && /lastProbeOverride\s*=\s*null/.test(editMatch[0]), 'handleEditLogin must clear lastProbeOverride');
        const connectMatch = html.match(/function\s+handleConnectSubmit\s*\(event\)\s*\{[\s\S]*?\n  \}/);
        assert.ok(connectMatch && /reply\.probe/.test(connectMatch[0]), 'handleConnectSubmit must apply reply.probe when present');
        const checkMatch = html.match(/function\s+handleCheckApiClick\s*\(\)\s*\{[\s\S]*?\n  \}/);
        assert.ok(
            checkMatch && /typeof\s+probe\.compatible\s*===\s*'boolean'[\s\S]*?else\s*\{\s*lastProbeOverride\s*=\s*null;/.test(checkMatch[0]),
            'handleCheckApiClick must clear stale lastProbeOverride on transient/network probe errors'
        );

        const labelsMatch = html.match(/const\s+STATUS_LABELS\s*=\s*\{[\s\S]*?\};/);
        const deriveMatch = html.match(/function\s+deriveStatusView\s*\(s,\s*cooldownSec\)\s*\{[\s\S]*?\n  \}/);
        assert.ok(labelsMatch && deriveMatch, 'must define STATUS_LABELS and deriveStatusView()');

        const deriveStatusView = vm.runInNewContext(
            labelsMatch[0] + '\n' + deriveMatch[0] + '\nderiveStatusView;'
        );

        const presenter = new GlucoseSourcePresenter({ apiVersionShort: 'v2.0' });
        const nowMs = Date.parse('2026-06-15T15:00:00Z');
        const nowSec = Math.floor(nowMs / 1000);
        const freshReading = [{ ts: nowSec - 60, value: 118, trend: 4 }];
        const staleReading = [{ ts: nowSec - 900, value: 118, trend: 4 }];

        const cases = [
            { snap: { configured: false, status: 'setup', apiCompatible: true }, label: 'Not connected', tone: 'neutral' },
            { snap: { configured: true, status: 'ok', readings: freshReading, apiCompatible: true }, label: 'OK', tone: 'ok' },
            { snap: { configured: true, status: 'ok', readings: staleReading, apiCompatible: true }, label: 'Stale', tone: 'warn' },
            { snap: { configured: true, status: 'network_error', readings: freshReading, apiCompatible: true }, label: 'Offline', tone: 'warn' },
            { snap: { configured: true, status: 'network_error', readings: [], apiCompatible: true }, label: 'Offline', tone: 'warn' },
            { snap: { configured: true, status: 'no_data', readings: [], apiCompatible: true }, label: 'No data', tone: 'warn' },
            { snap: { configured: true, status: 'auth_error', authLocked: true, readings: [], apiCompatible: true }, label: 'Auth error', tone: 'err' },
            { snap: { configured: true, status: 'permission_denied', readings: [], apiCompatible: true }, label: 'Blocked', tone: 'err' },
            { snap: { configured: true, status: 'api_incompatible', readings: [], apiCompatible: false }, label: 'API drift', tone: 'err' },
            { snap: { configured: false, status: 'setup', lockoutUntilMs: nowMs + 60000, apiCompatible: true }, label: 'Locked', tone: 'err' }
        ];

        for (const c of cases) {
            const cfg = presenter.toConfigState(c.snap, nowMs);
            const view = deriveStatusView(cfg, cfg.loginCooldownSec);
            assert.equal(view.label, c.label, `wrong label for ${JSON.stringify(c.snap)}: got ${view.label}`);
            assert.equal(view.tone, c.tone, `wrong tone for ${JSON.stringify(c.snap)}: got ${view.tone}`);
        }

        // Persistent vaultAuthLocked remains separate from temporary loginCooldownSec
        const vaultLockedCfg = presenter.toConfigState(
            { configured: true, status: 'auth_error', authLocked: true, lockoutUntilMs: nowMs + 10000, readings: [], apiCompatible: true },
            nowMs
        );
        assert.equal(vaultLockedCfg.vaultAuthLocked, true);
        assert.equal(vaultLockedCfg.loginCooldownSec, 10);
        const postCooldownView = deriveStatusView(vaultLockedCfg, 0);
        assert.equal(postCooldownView.label, 'Auth error');
        assert.equal(postCooldownView.tone, 'err');

        // Post-cooldown recovery for 'ok' and 'setup' must NOT stay stuck on red 'err' / 'Attention'
        const okDuringCooldown = presenter.toConfigState(
            { configured: true, status: 'ok', readings: freshReading, lockoutUntilMs: nowMs + 10000, apiCompatible: true },
            nowMs
        );
        assert.equal(deriveStatusView(okDuringCooldown, okDuringCooldown.loginCooldownSec).label, 'Locked');
        assert.equal(deriveStatusView(okDuringCooldown, okDuringCooldown.loginCooldownSec).tone, 'err');
        assert.equal(deriveStatusView(okDuringCooldown, 0).label, 'OK');
        assert.equal(deriveStatusView(okDuringCooldown, 0).tone, 'ok');
        assert.equal(deriveStatusView(okDuringCooldown, 0).accountLabel, 'Connected');

        const setupDuringCooldown = presenter.toConfigState(
            { configured: false, status: 'setup', lockoutUntilMs: nowMs + 10000, apiCompatible: true },
            nowMs
        );
        assert.equal(deriveStatusView(setupDuringCooldown, 0).label, 'Not connected');
        assert.equal(deriveStatusView(setupDuringCooldown, 0).tone, 'neutral');
        assert.equal(deriveStatusView(setupDuringCooldown, 0).accountLabel, 'Not connected');
    });
});
