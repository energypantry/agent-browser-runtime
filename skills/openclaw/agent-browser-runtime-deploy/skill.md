---
slug: agent-browser-runtime-deploy
display_name: Agent Browser Runtime Deploy
version: 1.0.0
tags: [browser, runtime, deployment, orbstack, compose, chrome, novnc]
---

# Agent Browser Runtime Deploy

## Description

Deploy and verify Agent Browser Runtime locally on **OrbStack** (macOS) or Linux Compose v2 for agents that need a compose-managed real Chrome runtime.

## Requirements

- **OrbStack** on macOS (`brew install --cask orbstack`, Compose v2 built in) or Docker Engine + Compose v2 on Linux
- On macOS, grant **OrbStack** **Desktop / Files & Folders** access in *System Settings → Privacy & Security* if the repo is under `~/Desktop` or `~/Documents`
- Node.js 20+ on the host for the CLI and syntax checks
- Python 3 for smoke-test JSON validation
- Ports available on loopback: `17890`, `19223`, `16080`

## First Deploy

From the repository root:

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

```bash
./cli/brs.js status
./cli/brs.js fetch https://example.com --agent deploy-check --task smoke --screenshot --humanize enhanced
./cli/brs.js extract example.extract.js https://example.com --agent deploy-check --task extractor-smoke --screenshot --save-html
```

`status` should report `extensionConnected: true`, `stealth.mode: trusted-real-browser`, `stealth.enabled: false`, and `platformPacing.enabled: true`.

The default browser identity preset is `BRS_RUNTIME_PRESET=trusted-real-browser`; legacy JS/CDP stealth is opt-in with `BRS_STEALTH_MODE=legacy-js`, and browser-binary identity work uses `BRS_STEALTH_MODE=patched-browser`.

## Repair Loop

1. `orbctl status && docker context use orbstack` (macOS)
2. `docker compose ps`
3. `./cli/brs.js status`
4. If bind mounts hang on macOS, ensure **OrbStack** has **Files & Folders** permission in *System Settings → Privacy & Security*.
5. If broker is up but `extensionConnected` is false, restart with `docker compose up --build -d`.
6. If ports are occupied, change `BROKER_HOST_PORT`, `CDP_HOST_PORT`, or `NOVNC_HOST_PORT` in `.env`.
7. If profile state is corrupt, stop the stack, back up or remove `runtime/profile/`, then start again.
