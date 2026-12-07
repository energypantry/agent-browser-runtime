# Compose Architecture (OrbStack)

Agent Browser Runtime is a compose-managed local browser runtime running on **OrbStack** (macOS, recommended) or standard Linux Compose v2. Agents talk to the broker; the broker talks to a Chrome companion extension over WebSocket; the extension executes Chrome-native tab/group/debugger operations inside the isolated container runtime without stealing macOS host focus.

```text
Agents / skills
        |
        | HTTP client / CLI
        v
broker container  <-------------------->  chrome companion extension
        |            JSON-RPC over WS          |
        |                                      | chrome.tabs.group / tabGroups / debugger
        v                                      v
SQLite state + artifacts            chrome-runtime: Chromium + noVNC + persistent profile
        ^
        |
tls-gateway: startup-level browser proxy + health/stats
```

## Services

### broker

Responsibilities:

- lease allocation: `agentId`, `taskId`, `domain`, `mode`, TTL
- source of truth for leases/tabs/artifacts in SQLite
- JSON-RPC request/response channel to the companion extension
- one-shot jobs: `fetch-page`, `extract`, `sessions/probe`
- runtime status: sanitized extension-loaded identity config, platform pacing policy, and optional TLS gateway health/stats
- artifact writing under `artifacts/YYYY-MM-DD/<leaseId>/`

### tls-gateway

Responsibilities:

- provide a local HTTP proxy endpoint for Chromium startup proxy configuration
- keep gateway health and stats available to the broker
- support session tracking, optional outbound IP assignment, and optional proxy-chain configuration

### chrome-runtime

Responsibilities:

- persistent real Chromium profile under `runtime/profile`
- noVNC manual handoff for login/Captcha
- loads `extension/` at browser launch
- can mount `fingerprint-chromium` through `docker-compose.fingerprint.yml`; when present, launch uses the mounted binary with `--fingerprint`
- generates `runtime-config.js` from `BRS_*` env vars for the companion extension
- defaults to `trusted-real-browser`, with legacy JS/CDP identity overrides disabled
- applies the startup-level proxy/TLS gateway when `BRS_TLS_GATEWAY_ENABLED=1` and `BRS_TLS_GATEWAY_PROXY_SERVER` are set, then disables QUIC for that proxied path
- exposes an internal CDP proxy for diagnostics; the MVP control path uses the extension debugger API for page ops

### companion extension

Responsibilities:

- create tabs and real Chrome Tab Groups
- attach `chrome.debugger` to background tabs
- apply legacy JS/CDP browser consistency policy only when `BRS_STEALTH_MODE=legacy-js`
- probe platform session state through CDP cookies, optional storage-state export, and lightweight page login/challenge signals
- capture HTML and screenshots
- close/release tabs when broker requests

## Runtime modes

- `shared-context-tab-group`: implemented; same browser profile/session, separate visual tab groups
- `isolated-context`: reserved future mode
- `dedicated-runtime`: reserved future scale-out mode for risky targets

## Ports

Host bindings are loopback-only by default:

- `127.0.0.1:17890` broker (`BROKER_HOST_PORT`)
- `127.0.0.1:19223` CDP proxy (`CDP_HOST_PORT`)
- `127.0.0.1:16080` noVNC (`NOVNC_HOST_PORT`)

Default host CDP port is intentionally `19223`; broker↔Chrome internal networking remains `chrome-runtime:19222`.
