# Broker API v0.1

Base URL: `http://127.0.0.1:17890` by default (`BRS_BROKER_URL` for CLI).

## Health / Status

### `GET /health`

Returns broker liveness, CDP endpoint, and `extensionConnected`.

### `GET /status`

Returns runtime endpoints, extension connectivity, active leases, owned tabs, humanization defaults, platform pacing policy, browser identity mode, selected browser runtime binary, sanitized extension-loaded runtime config, and optional TLS gateway health/stats. `stealth.tlsGateway.active` is true only when a TLS gateway proxy is enabled, configured, and not overridden by `BROWSER_PROXY_SERVER`.

### `GET /diagnostics?days=7&limit=15&eventsLimit=25&kind=&level=`

Returns aggregated usage and error telemetry from the SQLite `runtime_events` log (`eventsByKind`, `topErrors`, `rpcLatency`, `leasesByStatus`, `expiredLeasesByAgent`, `jobsByExtractor`, `recentFailedJobs`, and `recentEvents`).

### `POST /diagnostics/cleanup`

Dry-run by default (`olderThanDays: 30`, `dryRun: true`). Prunes historical `runtime_events` entries when `dryRun=false`.

## Leases & Agent Sessions

### `GET /agents/:agentId/session`

Return the active lease, primary open tab, and open tab list for `agentId` (reconciling against Chrome tabs first).

### `DELETE /agents/:agentId/session?closeTabs=true`

Close all tabs and release all active leases owned by `agentId`.

### `POST /leases/cleanup`

Sweep expired/idle leases, or explicitly release active leases by `agentId` or `all=true` (supports `dryRun=true`).

### `POST /leases`

Create or reuse a lease. MVP mode is `shared-context-tab-group`; each named `agentId` maps to one sticky Chrome Tab Group and reuses its active lease unless `newLease=true` / `isolated=true`.

```json
{
  "agentId": "demo-agent",
  "taskId": "smoke",
  "domain": "example.com",
  "mode": "shared-context-tab-group",
  "ttlMs": 1800000
}
```

### `GET /leases`

List recent leases.

### `DELETE /leases/:id?closeTabs=true`

Release a lease. By default the broker asks the extension to close owned tabs and marks them closed in SQLite.

## Tabs / Artifacts

All `/tabs/:tabId/*` routes strictly validate that `:tabId` is a positive integer, returning HTTP `400` with `{ "ok": false, "error": "INVALID_TAB_ID" }` otherwise.
`/tabs/:tabId/ui/*` actions (`move`, `click`, `type`, `press`, `scroll`, `wait-for`, `upload-file`) traverse `document`, open `shadowRoot` trees, and accessible same-origin `iframe`/`frame` documents; when a selector/target is missing, the broker returns HTTP `422` with `{ "ok": false, "error": "UI_TARGET_NOT_FOUND", "details": { "sampleControls": [...] } }`.

### `GET /artifacts?leaseId=&kind=&limit=`

List artifact metadata. Use `leaseId` to fetch evidence for one job/lease and `kind` for `html`, `screenshot`, `extract-result`, or `error`.

### `GET /artifacts/:id`

Return artifact metadata.

### `GET /artifacts/:id/download`

Download artifact bytes with the stored content type.

### `DELETE /artifacts/:id`

Delete one artifact record and best-effort delete the backing file.

### `POST /artifacts/cleanup`

Dry-run by default. Deletes old artifact records/files when `dryRun=false`.

```json
{ "olderThanDays": 7, "limit": 1000, "dryRun": true }
```


### `POST /leases/:id/tabs`

Open a tab in the lease's real Chrome Tab Group.

```json
{ "url": "https://example.com", "active": false, "waitUntilCompleteMs": 15000 }
```

### `POST /tabs/:tabId/navigate`

Navigate a tab.

### `POST /tabs/:tabId/fetch-page`

Navigate an already tracked tab, then capture HTML and optionally a screenshot without creating a new lease or Chrome Tab Group.

```json
{
  "leaseId": "lease_123",
  "url": "https://example.com/search?q=route",
  "screenshot": false,
  "humanize": "standard"
}
```

### `POST /tabs/:tabId/html`

Capture `document.documentElement.outerHTML` and write an HTML artifact.

### `POST /tabs/:tabId/screenshot`

Capture JPEG/PNG screenshot and write an image artifact.

### `DELETE /tabs/:tabId`

Close one tracked tab through the Chrome companion extension and mark it closed in SQLite. Use this when a click opens a detail tab that should be captured and immediately removed while the original lease stays active.

## Jobs

### `GET /jobs?status=&limit=`

List recent job records.

### `GET /jobs/:id`

Return one job plus logs and lease artifacts.


### `POST /jobs/fetch-page`

One-shot workflow: create lease, open grouped tab, capture HTML, optionally screenshot, then release/close unless `keepOpen=true`.
For continuous same-site exploration, prefer `/tabs/:tabId/fetch-page` or the CLI `browse-*` commands so repeated navigation reuses the same lease and tab.

### `POST /sessions/probe`

One-shot session/auth-state probe for `linkedin`, `reddit`, `facebook`, `instagram`, or `generic`. The broker creates a lease, opens the platform URL, asks the extension to inspect CDP cookies and page signals, writes a `session-probe` artifact, and closes the tab unless `keepOpen=true`.

```json
{
  "platform": "linkedin",
  "url": "https://www.linkedin.com/feed/",
  "includeCookies": false,
  "includeStorageState": false,
  "cooldown": true,
  "saveHtml": false,
  "screenshot": false,
  "humanize": "off"
}
```

Returns `probe.connected`, `probe.reason`, `probe.errorCode`, auth cookie names, cookie expiry, current URL, page login/challenge signals, and artifact metadata. Cookie values are returned only when `includeCookies=true`.
Set `includeStorageState=true` to return a Playwright-style `storageState` object with cookies and current-origin storage values. Platform cooldowns default to wait mode; pass `cooldown=false` to bypass or `cooldownMode=reject` to get HTTP 429 instead of waiting.

### `POST /jobs/extract`

Run an extractor from `/extractors`. Extractor filenames must match `<name>.extract.js` and export `extract({ url, finalUrl, pageHtml, tab, params, attempt })`. Extractors may also export `schema` or `paramsSchema` for simple JSON-schema-style params validation.

```json
{
  "extractor": "example.extract.js",
  "url": "https://example.com",
  "agentId": "demo-agent",
  "taskId": "extractor-smoke",
  "saveHtml": true,
  "screenshot": true,
  "params": { "includeLength": true },
  "maxAttempts": 2
}
```

Returns `job`, `result`, and artifact metadata for the JSON result and optional HTML/screenshot. On final failure, returns HTTP 500 with a failed job and `error` artifacts containing URL, attempt, extractor, stack/message/code.
