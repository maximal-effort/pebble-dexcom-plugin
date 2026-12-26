'use strict';

const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const { DexcomApiContract } = require('../src/plugin/dexcom_api_contract');

const ROOT = path.join(__dirname, '..');
const ASCII_RE = /^[\x20-\x7E]*$/;
const VALID_SHAPES = new Set([
    'shortText',
    'longText',
    'numericValue',
    'timestamp',
    'series.numericValue'
]);

function loadPackageJson() {
    return JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
}

function validateManifest(pkg) {
    const manifest = pkg || loadPackageJson();
    assert.equal(typeof manifest, 'object', 'package.json must be an object');
    assert.equal(manifest.name, 'pebble-dexcom-plugin');
    assert.equal(manifest.license, 'MIT', 'package.json must declare MIT license');
    assert.ok(fs.existsSync(path.join(ROOT, 'LICENSE')), 'LICENSE file must exist at repo root');
    assert.ok(
        manifest.engines && typeof manifest.engines.node === 'string' && manifest.engines.node.length > 0,
        'package.json must declare engines.node'
    );
    assert.ok(manifest.dexcomApiContract && typeof manifest.dexcomApiContract === 'object', 'dexcomApiContract required');
    assert.equal(
        manifest.dexcomApiContract.version,
        DexcomApiContract.CONTRACT_VERSION,
        'package.json dexcomApiContract.version must match DexcomApiContract.CONTRACT_VERSION'
    );
    assert.equal(
        manifest.dexcomApiContract.display,
        DexcomApiContract.DISPLAY_VERSION,
        'package.json dexcomApiContract.display must match DexcomApiContract.DISPLAY_VERSION'
    );
    assert.ok(manifest.pebble && typeof manifest.pebble === 'object', 'pebble manifest section required');

    const p = manifest.pebble;
    assert.equal(p.manifestVersion, 2, 'manifestVersion must be 2');
    assert.equal(p.projectType, 'plugin', 'projectType must be "plugin"');
    assert.equal(p.displayName, 'Pebble Dexcom Plugin', 'displayName must be "Pebble Dexcom Plugin"');
    assert.equal(p.configPage, 'src/config.html', 'configPage must be "src/config.html"');
    assert.equal(
        JSON.stringify(manifest).toLowerCase().includes('dexcom cgm'),
        false,
        'package.json must never contain "Dexcom CGM"'
    );

    // Permissions
    assert.ok(Array.isArray(p.usesPermissions), 'usesPermissions must be an array');
    const internetPerms = p.usesPermissions.filter((perm) => perm && perm.name === 'Internet');
    const hostMap = new Map();
    for (const perm of internetPerms) {
        const domains = perm.parameters && Array.isArray(perm.parameters.domains) ? perm.parameters.domains : null;
        assert.ok(domains && domains.length === 1, 'each Internet permission must declare parameters.domains with 1 host');
        const host = domains[0];
        assert.ok(typeof host === 'string' && host.length > 0, 'Internet permission domain must be a non-empty string');
        assert.ok(typeof perm.reason === 'string' && perm.reason.length > 0, 'Internet permission must include reason');
        hostMap.set(host, perm);
    }
    assert.equal(hostMap.size, 3, 'must declare 3 separate Internet host permissions');
    assert.equal(hostMap.get('share2.dexcom.com').required, true, 'US host must be required: true');
    assert.equal(hostMap.get('shareous1.dexcom.com').required, false, 'OUS host must be required: false');
    assert.equal(hostMap.get('share.dexcom.jp').required, false, 'JP host must be required: false');

    // Plugin section
    const plugin = p.plugin;
    assert.ok(plugin && typeof plugin === 'object', 'pebble.plugin section required');
    assert.equal(plugin.script, 'plugin.js', 'plugin.script must be "plugin.js"');

    // definesPermissions
    assert.ok(Array.isArray(plugin.definesPermissions), 'definesPermissions must be an array');
    assert.equal(plugin.definesPermissions.length, 1, 'definesPermissions should define ReadDexcomGlucose');
    const readPerm = plugin.definesPermissions[0];
    assert.equal(readPerm.name, 'ReadDexcomGlucose');
    assert.equal(readPerm.kind, 'read');
    assert.ok(typeof readPerm.label === 'string' && readPerm.label.length > 0, 'permission label required');

    // sources
    assert.ok(Array.isArray(plugin.sources) && plugin.sources.length === 1, 'must declare health/glucose source');
    const src = plugin.sources[0];
    assert.equal(src.category, 'health');
    assert.deepEqual(src.items, ['glucose']);
    assert.equal(src.supportsMultiple, false);
    assert.equal(src.suggestedRefreshIntervalSec, 300);
    assert.deepEqual(src.callerPermissions, ['ReadDexcomGlucose']);
    assert.ok(src.properties && typeof src.properties === 'object', 'source properties required');

    for (const [propName, shapes] of Object.entries(src.properties)) {
        assert.ok(Array.isArray(shapes) && shapes.length > 0, `property ${propName} must declare non-empty shapes`);
        for (const s of shapes) {
            assert.ok(VALID_SHAPES.has(s), `unsupported shape "${s}" on property "${propName}"`);
        }
    }

    // actions: ONLY refresh
    assert.ok(Array.isArray(plugin.actions), 'actions must be an array');
    assert.equal(plugin.actions.length, 1, 'actions must contain ONLY refresh');
    const action = plugin.actions[0];
    assert.equal(action.name, 'refresh', 'sole public action must be "refresh"');
    assert.deepEqual(action.callerPermissions, ['ReadDexcomGlucose']);
    assert.deepEqual(action.targets, ['health/glucose']);
    assert.ok(action.parameters && typeof action.parameters === 'object', 'refresh parameters schema required');
    assert.equal(action.parameters.type, 'object');
    assert.equal(action.parameters.additionalProperties, false, 'refresh parameters must set additionalProperties: false');
    assert.deepEqual(action.parameters.properties, {}, 'refresh parameters must have empty properties');
    assert.deepEqual(action.parameters.required, [], 'refresh parameters must have empty required');

    return manifest;
}

function validateSourceEnvelope(envelope, options) {
    const opts = options || {};
    const pkg = opts.pkg || loadPackageJson();
    const sourceDecl = pkg.pebble.plugin.sources[0];
    const declaredProps = sourceDecl.properties;
    const nowMs = opts.nowMs;

    assert.ok(envelope && typeof envelope === 'object', 'envelope must be an object');
    assert.ok(Array.isArray(envelope.instances), 'envelope.instances must be an array');
    assert.equal(envelope.instances.length, 1, 'supportsMultiple: false requires exactly 1 instance');

    // validUntilMs checks
    assert.equal(typeof envelope.validUntilMs, 'number', 'validUntilMs must be a number');
    assert.ok(Number.isFinite(envelope.validUntilMs), 'validUntilMs must be finite');
    if (typeof nowMs === 'number') {
        assert.ok(
            envelope.validUntilMs > nowMs,
            `validUntilMs (${envelope.validUntilMs}) must be strictly > nowMs (${nowMs})`
        );
        assert.ok(
            envelope.validUntilMs <= nowMs + 3600000,
            `validUntilMs (${envelope.validUntilMs}) must be <= nowMs + 3600000 (${nowMs + 3600000})`
        );
        if (opts.isFreshOk) {
            assert.ok(
                envelope.validUntilMs <= nowMs + 330000,
                `fresh validUntilMs (${envelope.validUntilMs}) must be <= nowMs + 330000 (${nowMs + 330000})`
            );
        }
    }

    const inst = envelope.instances[0];
    assert.match(inst.instanceId, /^primary-\d+$/, 'instanceId must match "primary-<epoch>"');
    assert.ok(inst.properties && typeof inst.properties === 'object', 'instance.properties must be an object');

    const props = inst.properties;

    // Lazy history gating check when requestedProps provided
    if (opts.requestedProps !== undefined) {
        const wantsHistory = Array.isArray(opts.requestedProps) && opts.requestedProps.includes('history');
        if (!wantsHistory) {
            assert.equal(props.history, undefined, 'history must NOT be emitted when not requested in properties');
        }
    }

    for (const [propName, propVal] of Object.entries(props)) {
        assert.ok(
            Object.prototype.hasOwnProperty.call(declaredProps, propName),
            `emitted property "${propName}" is not declared in package.json`
        );
        const allowedShapes = new Set(declaredProps[propName]);
        assert.ok(propVal && typeof propVal === 'object', `property "${propName}" value must be an object`);

        for (const [shapeKey, shapeVal] of Object.entries(propVal)) {
            const manifestShapeKey = shapeKey === 'series' ? 'series.numericValue' : shapeKey;
            assert.ok(
                allowedShapes.has(manifestShapeKey),
                `shape "${shapeKey}" on property "${propName}" is not declared in package.json`
            );

            if (shapeKey === 'shortText') {
                assert.ok(shapeVal && typeof shapeVal === 'object', `${propName}.shortText must be an object`);
                assert.equal(typeof shapeVal.text, 'string', `${propName}.shortText.text must be a string`);
                if (propName === 'status' || propName === 'api_version') {
                    assert.ok(
                        shapeVal.text.length > 0 && shapeVal.text.length <= 7,
                        `${propName}.shortText.text "${shapeVal.text}" must be 1..7 chars`
                    );
                    assert.match(shapeVal.text, ASCII_RE, `${propName}.shortText.text must be ASCII-only`);
                }
            } else if (shapeKey === 'longText') {
                assert.ok(shapeVal && typeof shapeVal === 'object', `${propName}.longText must be an object`);
                assert.equal(typeof shapeVal.text, 'string', `${propName}.longText.text must be a string`);
                assert.ok(
                    shapeVal.text.length > 0 && shapeVal.text.length <= 64,
                    `${propName}.longText.text "${shapeVal.text}" must be 1..64 chars`
                );
                assert.match(shapeVal.text, ASCII_RE, `${propName}.longText.text "${shapeVal.text}" must be ASCII-only`);
            } else if (shapeKey === 'numericValue') {
                assert.ok(shapeVal && typeof shapeVal === 'object', `${propName}.numericValue must be an object`);
                assert.equal(typeof shapeVal.value, 'number', `${propName}.numericValue.value must be a number`);
                assert.ok(Number.isFinite(shapeVal.value), `${propName}.numericValue.value must be finite`);
                if (shapeVal.min !== undefined) {
                    assert.ok(
                        shapeVal.value >= shapeVal.min,
                        `${propName}.numericValue.value (${shapeVal.value}) < min (${shapeVal.min})`
                    );
                }
                if (shapeVal.max !== undefined) {
                    assert.ok(
                        shapeVal.value <= shapeVal.max,
                        `${propName}.numericValue.value (${shapeVal.value}) > max (${shapeVal.max})`
                    );
                }
                if (propName === 'value') {
                    assert.equal(shapeVal.unit, 'mg/dL');
                    assert.equal(shapeVal.min, 40);
                    assert.equal(shapeVal.max, 400);
                }
                if (propName === 'trend') {
                    assert.equal(shapeVal.min, 0);
                    assert.equal(shapeVal.max, 7);
                    assert.ok(Number.isInteger(shapeVal.value), 'trend numericValue must be integer');
                }
            } else if (shapeKey === 'timestamp') {
                assert.ok(shapeVal && typeof shapeVal === 'object', `${propName}.timestamp must be an object`);
                assert.equal(typeof shapeVal.value, 'number', `${propName}.timestamp.value must be a number`);
                assert.ok(Number.isInteger(shapeVal.value), `${propName}.timestamp.value must be an integer`);
                assert.ok(
                    shapeVal.value >= 1577836800 && shapeVal.value < 10000000000,
                    `${propName}.timestamp.value (${shapeVal.value}) must be UTC seconds, never ms`
                );
            } else if (shapeKey === 'series') {
                assert.ok(shapeVal && typeof shapeVal === 'object', `${propName}.series must be an object`);
                assert.ok(
                    Number.isInteger(shapeVal.start) && shapeVal.start >= 1577836800 && shapeVal.start < 10000000000,
                    `series.start (${shapeVal.start}) must be integer UTC seconds`
                );
                assert.equal(shapeVal.stepSec, 300, 'series.stepSec must be 300');
                const nv = shapeVal.numericValue;
                assert.ok(nv && typeof nv === 'object', 'series.numericValue must be an object');
                assert.equal(nv.unit, 'mg/dL', 'series.numericValue.unit must be "mg/dL"');
                assert.equal(nv.min, undefined, 'series.numericValue must NOT declare min');
                assert.equal(nv.max, undefined, 'series.numericValue must NOT declare max');
                assert.ok(Array.isArray(nv.values), 'series.numericValue.values must be an array');
                assert.ok(nv.values.length >= 1 && nv.values.length <= 72, 'series values length must be 1..72');
                for (let i = 0; i < nv.values.length; i++) {
                    const v = nv.values[i];
                    if (v !== null) {
                        assert.ok(
                            Number.isInteger(v) && v >= 1 && v <= 1000,
                            `series values[${i}] (${v}) must be null or integer in [1, 1000]`
                        );
                    }
                }
            } else {
                assert.fail(`unexpected shape key "${shapeKey}" on "${propName}"`);
            }
        }
    }

    // LOW/HIGH safety: value.numericValue MUST be omitted
    if (props.value && props.value.shortText && (props.value.shortText.text === 'LOW' || props.value.shortText.text === 'HIGH')) {
        assert.equal(
            props.value.numericValue,
            undefined,
            'LOW/HIGH must omit value.numericValue'
        );
    }

    return inst;
}

module.exports = {
    loadPackageJson,
    validateManifest,
    validateSourceEnvelope
};
