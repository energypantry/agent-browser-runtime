---
name: agent-browser-runtime-deploy
description: Deploy and verify Agent Browser Runtime locally for an agent that needs a compose-managed real Chrome runtime with persistent profile, noVNC handoff, leases, artifacts, browser consistency policy, and generic extractor execution.
---

# Agent Browser Runtime Deploy

Use this skill when asked to install, run, repair, or verify Agent Browser Runtime on a local machine.

## Requirements

- **OrbStack** on macOS (`brew install --cask orbstack`, Compose v2 included — replaces Docker Desktop for lower memory and faster startup) or Docker Engine + Compose v2 on Linux
- On macOS, if the repo lives under `~/Desktop` or `~/Documents`, grant **OrbStack** folder access in *System Settings → Privacy & Security → Files & Folders* so bind mounts do not block
- Node.js 20+ on the host for the CLI and syntax checks
- Python 3 for smoke-test JSON validation
- Ports available on loopback: `17890` broker, `19223` CDP proxy, `16080` noVNC

## First Deploy

From the Agent Browser Runtime repository root:

```bash
orbctl start && docker context use orbstack   # macOS (OrbStack)
cp .env.example .env
docker compose up --build -d
./scripts/smoke-test.sh
```

To use a local `fingerprint-chromium` binary, set `BRS_FINGERPRINT_CHROMIUM_HOST_PATH` and start with:

```bash
docker compose -f docker-compose.yml -f docker-compose.fingerprint.yml up --build -d
```

Expected endpoints:

- Broker: `http://127.0.0.1:17890`
- CDP proxy: `http://127.0.0.1:19223`
- noVNC: `http://127.0.0.1:16080/vnc.html?autoconnect=true&resize=remote`
- TLS gateway: `http://tls-gateway:8080` inside compose, surfaced through `./cli/brs.js status`

## Verification

Run:

```bash
./cli/brs.js status
./cli/brs.js fetch https://example.com --agent deploy-check --task smoke --screenshot --humanize enhanced
./cli/brs.js extract example.extract.js https://example.com --agent deploy-check --task extractor-smoke --screenshot --save-html
```

`status` should report `extensionConnected: true`, `stealth.mode: trusted-real-browser`, `stealth.enabled: false`, and `platformPacing.enabled: true`.

## Operating Rules

- Use broker leases; do not directly drive the same Chrome tabs from multiple agents.
- Keep at least 70 ms between broker-driven requests. For unknown or sensitive targets, serialize per domain and use seconds-to-minutes cooldowns.
- Use noVNC for login, Captcha, MFA, sliders, and account-safety checks.
- Keep `.env`, `data/`, `artifacts/`, and `runtime/profile/` local and uncommitted.
- Keep site-specific/private extractors outside the public repository unless they are intentionally generic examples.

## Browser Consistency Controls

Agent Browser Runtime intentionally exposes browser identity controls:

- `BRS_RUNTIME_PRESET`
- `BRS_STEALTH_MODE`
- `BRS_GENERATE_FINGERPRINT_ENABLED`
- `BRS_FINGERPRINT_CHROMIUM_HOST_PATH`
- `BRS_FINGERPRINT_HEADERS_ENABLED`
- `BRS_FINGERPRINT_PATCHES_ENABLED`
- `BRS_STEALTH_EXCLUDED_HOSTS`
- `BRS_CANVAS_NOISE_ENABLED`
- `BRS_AUDIO_NOISE_ENABLED`
- `BRS_TLS_GATEWAY_PROXY_SERVER`
- `BRS_TLS_GATEWAY_BASE_URL`
- `BOT_HUMANIZE_LEVEL`

Default mode is `trusted-real-browser`. Set `BRS_STEALTH_MODE=legacy-js` only for an explicit compatibility experiment, and set `BRS_STEALTH_MODE=patched-browser` when a mounted browser binary owns identity changes. Set `BRS_RESET_PROFILE_ON_SIGNATURE_CHANGE=1` only when an intentional clean browser profile is required.

## Repair Loop

1. `orbctl status && docker context use orbstack` (macOS)
2. `docker compose ps`
3. `./cli/brs.js status`
4. If bind mounts hang on macOS, verify **OrbStack** has **Desktop / Files & Folders** permission in *System Settings → Privacy & Security*.
5. If broker is up but `extensionConnected` is false, restart with `docker compose up --build -d`.
6. If ports are occupied, change `BROKER_HOST_PORT`, `CDP_HOST_PORT`, or `NOVNC_HOST_PORT` in `.env`.
7. If profile state is corrupt, stop the stack, back up or remove `runtime/profile/`, then start again.
