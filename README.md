# Pebble Dexcom Plugin

A Pebble plugin that reads blood glucose readings and 6-hour history from Dexcom Share and exposes them to Pebble watchfaces and watchapps via the `health/glucose` plugin source.

## Setup (Users)

1. Install the plugin from the Pebble app store
2. Open **Pebble Dexcom Plugin** settings in the phone Pebble app and select your account region (`US`, `Outside US`, or `Japan`). Outside-US (`shareous1.dexcom.com`) and Japan (`share.dexcom.jp`) are optional `Internet` permissions prompted on first use.
3. Sign in with your primary Dexcom account (not a Follow account). Make sure Share is turned on in the Dexcom app with at least 1 follower.
    * **Note**: Credentials are stored in `Pebble.secureStorage` and never shared with watchfaces or watchapps.

When a watchface or watchapp requests glucose data, Pebble asks whether to grant it the `ReadDexcomGlucose` read permission.

## For Watchface & Watchapp Developers

**Consumer metadata:**
- Plugin UUID: `47e441cf-d9cd-453e-b04d-e9254008e933`
- Source: `health/glucose` (`instanceId: "primary"`, `suggestedRefreshIntervalSec: 300`, `supportsMultiple: false`)
- Permission: `ReadDexcomGlucose` (`kind: "read"`)
- Error codes: `INVALID_REQUEST`, `PLUGIN_UNAVAILABLE` (source); `INVALID_ACTION`, `INVALID_ARGS`, `PLUGIN_UNAVAILABLE` (action)

### Quick Example

```js
const PLUGIN_UUID = '47e441cf-d9cd-453e-b04d-e9254008e933';

// 1. Discover installed glucose providers (optional; synchronous array)
const glucosePlugins = Pebble.enumeratePlugins().filter(
  (p) => p.sources && p.sources.some((s) => s.category === 'health' && s.items?.includes('glucose'))
);
console.log(glucosePlugins);

// 2. Subscribe to real-time glucose (omit "history" if you only need the latest reading)
const sub = Pebble.subscribeToSource({
  category: 'health',
  item: 'glucose',
  plugin: PLUGIN_UUID, // optional: omit to use the user's preferred glucose plugin
  properties: ['status', 'value', 'trend', 'delta', 'time', 'history', 'api_version'],
  onData: (envelope) => {
    // envelope.validUntilMs advises when to re-check; envelope.pluginUuid identifies who answered
    const inst = envelope.instances[0];
    if (!inst) return;
    const p = inst.properties;
    if (p.status?.shortText?.text !== 'ok') {
      // Handle 'setup', 'auth', 'denied', 'api_err', 'net', or 'nodata'
      return;
    }
    const mgDl = p.value?.numericValue?.value;      // undefined for LOW/HIGH or >=10m old
    const label = p.value?.shortText?.text;         // '118', 'LOW', or 'HIGH'
    const arrow = p.trend?.shortText?.text;         // '→', '↗', etc.
    const tsSec = p.time?.timestamp?.value;         // UTC seconds (kept up to 6h)
    const series = p.history?.series;               // { start, stepSec: 300, numericValue: { values, unit } }
    console.log({ label, mgDl, arrow, tsSec, start: series?.start, count: series?.numericValue?.values?.length || 0 });
  },
  onError: (err) => {
    console.log(err.code, err.message);
  },
});

// 3. Trigger an on-demand sync (60s plugin rate limit; resolves ok with refreshed: [] when throttled or in api_err)
Pebble.invokeAction({ plugin: PLUGIN_UUID, action: 'refresh', args: {} }).then((res) => {
  if (res.ok) {
    console.log(res.refreshed); // ['health/glucose'] or []
  } else {
    console.log(res.code, res.message);
  }
});

// Cleanup when your app/view closes
// sub.unsubscribe();
```

> **Multiple glucose plugins:** Passing `plugin: PLUGIN_UUID` pins this plugin explicitly. Omit `plugin` if your app is CGM-agnostic — Pebble routes to the user's preferred `health/glucose` provider (falling back to the first installed plugin by name), and you can inspect `envelope.pluginUuid` or `p.provider?.shortText?.text` to see which plugin answered.

Full API surface and response shapes live in:
- [`package.json`](package.json) (`pebble.plugin` — permissions, `health/glucose` properties, `refresh` action)
- [`src/plugin/glucose_source_presenter.js`](src/plugin/glucose_source_presenter.js) (exact status templates, trend table, property shaping)
- [`src/plugin/dexcom_api_contract.js`](src/plugin/dexcom_api_contract.js) (Dexcom Share wire contract and fault classification)

### Property Semantics & Gotchas

| Property / Behavior | Detail |
| --- | --- |
| Always included | `name` (`"Pebble Dexcom Plugin"`), `provider` (`"dexcom"`), `status` (`shortText`/`longText`), and `api_version` (`shortText`/`longText`). |
| `value` | Always `mg/dL` (`min: 40`, `max: 400`; convert to `mmol/L` in your app if needed). For `LOW` (`<= 39`) or `HIGH` (`>= 401`), `value.numericValue` is **omitted** and only `shortText`/`longText` are present. |
| `trend` | Integer `0..7` (`0` = Unknown `?`, `1` = DoubleUp `↑↑`, `2` = SingleUp `↑`, `3` = FortyFiveUp `↗`, `4` = Flat `→`, `5` = FortyFiveDown `↘`, `6` = SingleDown `↓`, `7` = DoubleDown `↓↓`). |
| `delta` | Signed difference in `mg/dL` vs. previous reading; omitted if current or previous reading is `LOW`/`HIGH` or if the gap is outside `150..450s`. |
| `time` | UTC **seconds** (not milliseconds). Stays populated on stale readings up to 6h old. |
| Staleness (`>= 10m`) | `status.shortText.text` stays `'ok'` for readings up to 6h old, but `value`, `trend`, and `delta` are **omitted** once a reading is `>= 600s` old or `> 300s` in the future. |
| `history` | Opt-in only: include `'history'` in `request.properties`. Returns a fixed 72-element array (oldest → newest, `stepSec: 300`, `mg/dL`, `null` for gaps, anchored by `series.start` in UTC sec; omitted if all 72 bins are `null`). Omitting `'history'` keeps fetches lightweight (`20m` / `3` readings). |
| `status.shortText.text` | One of `'ok'`, `'setup'`, `'auth'`, `'net'`, `'nodata'`, `'api_err'`, `'denied'`. |
| Property filtering | Omitting `request.properties` returns scalars + `time` (no `history`). Passing an array returns only the requested PHI fields (`value`, `trend`, `delta`, `time`, `history`). |
| Error PHI stripping | `setup`, `auth`, `denied`, `api_err`, and `nodata` omit all readings, timestamps, and history. Transient `net` omits scalars/timestamps and keeps cached `history` (up to 6h) only when requested. |
| Caching & `refresh` | `subscribeToSource` serves cached data when `< 300s` old (15s dedup floor otherwise). Because Pebble does not rate-limit actions, this plugin enforces a **60s minimum interval** on `invokeAction('refresh')` to save battery and match Dexcom's ~5m cadence. `refresh` never returns glucose data directly: calling faster skips the network and resolves `{ ok: true, text: 'Synced.', refreshed: [] }` without throwing while `subscribeToSource` continues serving valid cached data normally. Unconfigured, auth-locked, and `api_err` states also resolve `refreshed: []`, with `subscribeToSource` reporting that error status and no readings. |

## API Drift Detection & Consumer Behavior

Dexcom Share is an unofficial, unversioned API that can change without notice (**API drift**). This plugin labels the contract it was built against `share-v2.0` and monitors responses for breaking changes so you know when the plugin needs an update.

- **Detection:** Triggers after consecutive responses that break the `share-v2.0` contract (≥2 spanning ≥2m, or 3 in a row), or immediately if **Test API Contract** in plugin settings detects a mismatch.
- **Plugin reaction:** Enters `status: "api_err"` with a 1-hour backoff and clears automatically once a valid response or contract check succeeds.
- **What dependent watchfaces & watchapps see:** Subscriptions continue receiving valid envelopes (no `onError` failure) with `status.shortText.text === "api_err"`, `api_version.longText` containing `(API drift)`, and **no** stale readings, timestamps, or history — each app decides how to display the error state.

## Architecture

```mermaid
flowchart LR
  WF["Watchfaces & Watchapps"] <-->|"health/glucose\nrefresh action\nReadDexcomGlucose"| BUS["Pebble Plugin Bus"]
  BUS <--> CTRL["Source / Action /\nConfig Controllers"]
  CTRL --> PRES["Presenter"]
  CTRL --> SYNC["Sync Service"]
  SYNC --> STORE["Secure Vault &\nRing Cache / Telemetry"]
  SYNC --> CLIENT["Dexcom Share Client\n(share-v2.0)"]
  CLIENT -->|"HTTPS POST\n(no redirects)"| DEX["Dexcom Share API\n(US / OUS / JP)"]
  UI["Settings WebView\n(src/config.html)"] <-->|"Pebble.sendMessage"| CTRL
```

### Plugin API ↔ Dexcom Share REST Mapping (`share-v2.0`)

All requests are HTTPS `POST` calls to `https://<host>/ShareWebServices/Services/...` with `redirect: 'error'` (`share2.dexcom.com`, `shareous1.dexcom.com`, or `share.dexcom.jp`).

| Plugin Surface | Dexcom Share Endpoint (`share-v2.0`) |
| --- | --- |
| Settings `connect` (step 1) | `General/AuthenticatePublisherAccount` |
| Settings `connect` / session renewal | `General/LoginPublisherAccountById` |
| `health/glucose` source / `refresh` action | `Publisher/ReadPublisherLatestGlucoseValues` |
| Settings **Test API Contract** / CLI canary | `Publisher/ReadPublisherLatestGlucoseValues` + `General/LoginPublisherAccountById` (dummy UUID, zero credentials) |

## Development

Building the `.pbw` requires **only the Pebble SDK** (`wscript` bundles `src/plugin/` in pure Python with zero npm dependencies):

```bash
pebble build
```

Running tests or the live API canary requires **Node.js 20+** (no `npm install` needed):

```bash
npm test                                    # runs: node --test "tests/*.test.js"
npm run check-api -- --region us            # us | ous | jp (exit 0 OK/SKIP, 2 WARN drift)
```

## Contributing

PRs welcome.

## License

Licensed under the [MIT License](LICENSE).