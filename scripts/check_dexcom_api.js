#!/usr/bin/env node
'use strict';

const {
  DexcomApiContract,
  REGION_HOSTS,
  PROBE_SESSION_ID,
  PROBE_ACCEPTED_CODES,
  AUTH_PROBE_ACCEPTED_CODES,
  isJsonContentType,
} = require('../src/plugin/dexcom_api_contract');

const EXPECTED_FAULT_CODES = new Set(Object.keys(PROBE_ACCEPTED_CODES));
const EXPECTED_AUTH_FAULT_CODES = new Set(Object.keys(AUTH_PROBE_ACCEPTED_CODES));
const TIMEOUT_MS = 8000;
const contract = new DexcomApiContract();

const NETWORK_ERROR_CODES = new Set([
  'ENOTFOUND',
  'EAI_AGAIN',
  'ECONNREFUSED',
  'ECONNRESET',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'ETIMEDOUT',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_SOCKET',
]);

function parseRegion(argv) {
  let region = 'us';
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--region') {
      if (i + 1 >= argv.length) {
        return { error: 'Missing value for --region (expected us, ous, or jp).' };
      }
      region = argv[i + 1].toLowerCase();
      i += 1;
    } else if (arg.startsWith('--region=')) {
      region = arg.slice('--region='.length).toLowerCase();
    } else if (arg === '--help' || arg === '-h') {
      return { help: true };
    } else {
      return { error: `Unknown argument: ${arg}` };
    }
  }
  if (!contract.isValidRegion(region)) {
    return { error: `Invalid region "${region}". Expected one of: us, ous, jp.` };
  }
  return { region };
}

function isNetworkOrDnsError(err) {
  if (!err) {
    return false;
  }
  if (err.name === 'TimeoutError' || err.name === 'AbortError') {
    return true;
  }
  const code = err.code || (err.cause && err.cause.code);
  if (code && NETWORK_ERROR_CODES.has(code)) {
    return true;
  }
  const msg = String(err.message || '');
  if (
    err instanceof TypeError &&
    /fetch failed|network|dns|enotfound|eai_again/i.test(msg)
  ) {
    // Only treat redirect errors as contract drift, not offline skip.
    const causeMsg = err.cause ? String(err.cause.message || '') : '';
    if (/redirect/i.test(msg) || /redirect/i.test(causeMsg)) {
      return false;
    }
    return true;
  }
  return false;
}

function isRedirectError(err) {
  const msg = String((err && err.message) || '');
  const causeMsg = String((err && err.cause && err.cause.message) || '');
  return /redirect/i.test(msg) || /redirect/i.test(causeMsg);
}

async function runSingleProbe(label, region, host, url, bodyObj, validatorFn) {
  if (!url.startsWith('https://')) {
    process.stderr.write(`[WARN] Dexcom Share API contract drift detected (${label}): non-HTTPS endpoint URL.\n`);
    return { status: 'drift', code: 2 };
  }

  const headers = { Accept: 'application/json' };
  const init = {
    method: 'POST',
    redirect: 'error',
    headers,
    signal: AbortSignal.timeout(TIMEOUT_MS),
  };
  if (bodyObj !== null && bodyObj !== undefined) {
    headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(bodyObj);
  }

  let response;
  try {
    response = await fetch(url, init);
  } catch (err) {
    if (isRedirectError(err)) {
      process.stderr.write(
        `[WARN] Dexcom Share API contract drift detected (${label}): ${host} returned an unexpected redirect.\n`
      );
      return { status: 'drift', code: 2 };
    }
    if (isNetworkOrDnsError(err)) {
      const detail = (err.cause && err.cause.code) || err.code || err.name || err.message;
      process.stdout.write(
        `[SKIP] Unable to reach ${host} for region "${region}" (${label}: ${detail}).\n`
      );
      return { status: 'skip', code: 0 };
    }
    process.stderr.write(
      `[WARN] Dexcom Share API contract drift detected (${label}): request to ${host} failed (${err.message}).\n`
    );
    return { status: 'drift', code: 2 };
  }

  let bodyText = '';
  try {
    bodyText = typeof response.text === 'function'
      ? await response.text()
      : JSON.stringify(await response.json());
  } catch (err) {
    if (isNetworkOrDnsError(err)) {
      const detail = (err.cause && err.cause.code) || err.code || err.name || err.message;
      process.stdout.write(
        `[SKIP] Body read interrupted from ${host} for region "${region}" (${label}: ${detail}).\n`
      );
      return { status: 'skip', code: 0 };
    }
    bodyText = '';
  }

  // Validate BEFORE enforcing Content-Type so transient 502/503/504/429/HTML outages skip cleanly (exit 0).
  const probe = validatorFn(response.status, response.headers, bodyText);
  if (probe.isTransient) {
    process.stdout.write(
      `[SKIP] Transient response from ${host} for region "${region}" (${label}: ${probe.code || ('http_' + response.status)}).\n`
    );
    return { status: 'skip', code: 0 };
  }

  if (probe.compatible !== true) {
    process.stderr.write(
      `[WARN] Dexcom Share API contract drift detected (${label}): unexpected response "${probe.code || '(missing)'}" from ${host} (HTTP ${response.status}).\n`
    );
    return { status: 'drift', code: 2 };
  }

  const contentType = response.headers ? (response.headers.get('content-type') || '') : '';
  if (!isJsonContentType(response.headers)) {
    process.stderr.write(
      `[WARN] Dexcom Share API contract drift detected (${label}): expected application/json Content-Type from ${host}, got "${contentType || '(none)'}" (HTTP ${response.status}).\n`
    );
    return { status: 'drift', code: 2 };
  }

  return { status: 'ok', code: 0, faultCode: probe.code, httpStatus: response.status };
}

async function runCheck(region) {
  const host = contract.getHost(region);

  const readRes = await runSingleProbe(
    'read',
    region,
    host,
    contract.getProbeUrl(region),
    null,
    contract.validateProbeResponse.bind(contract)
  );
  if (readRes.status !== 'ok') {
    return readRes.code;
  }

  const authRes = await runSingleProbe(
    'auth',
    region,
    host,
    contract.getLoginByIdUrl(region),
    contract.getAuthProbePayload(region),
    contract.validateAuthProbeResponse.bind(contract)
  );
  if (authRes.status !== 'ok') {
    return authRes.code;
  }

  process.stdout.write(
    `[OK] Dexcom Share API (${region}: ${host}) read="${readRes.faultCode}" (HTTP ${readRes.httpStatus}), auth="${authRes.faultCode}" (HTTP ${authRes.httpStatus}).\n`
  );
  return 0;
}

async function main() {
  const parsed = parseRegion(process.argv.slice(2));
  if (parsed.help) {
    process.stdout.write(
      'Usage: node scripts/check_dexcom_api.js [--region us|ous|jp]\n'
    );
    return 0;
  }
  if (parsed.error) {
    process.stderr.write(`${parsed.error}\n`);
    return 1;
  }
  return runCheck(parsed.region);
}

if (require.main === module) {
  main().then(
    (code) => {
      process.exitCode = code;
    },
    (err) => {
      process.stderr.write(
        `[WARN] Dexcom Share API contract drift detected: ${err.message}\n`
      );
      process.exitCode = 2;
    }
  );
}

module.exports = {
  parseRegion,
  runCheck,
  REGION_HOSTS,
  EXPECTED_FAULT_CODES,
  EXPECTED_AUTH_FAULT_CODES,
  PROBE_SESSION_ID,
};
