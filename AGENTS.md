# Agent Browser Runtime (`agent-browser-runtime`) Repository Guide

This repository contains the open-source persistent Chrome + Fastify broker runtime designed for parallel AI agents sharing one logged-in desktop browser on macOS via OrbStack.

## Architecture & Key Paths

- `broker/src/server.js`: Fastify control plane (`http://127.0.0.1:17890`), lease/tab lifecycle, popup containment, idle/TTL reaper, UI action dispatch, and persistent telemetry (`runtime_events`, `GET /diagnostics`).
- `broker/src/store.js`: SQLite persistence (`leases`, `tabs`, `jobs`, `artifacts`, `runtime_events`).
- `broker/src/extension-rpc.js`: WebSocket JSON-RPC bridge to the Chrome MV3 extension (`127.0.0.1:17890/ext`).
- `extension/background.js`: MV3 extension executing tab/group operations, CDP clicks/typing/navigation, same-origin iframe + open shadow DOM UI resolution, and transient frame retry guards.
- `cli/brs.js`: Operator CLI (`brs`) for session lifecycle, UI actions, extraction, and diagnostics (`brs diagnose`).
- `extractors/`: Built-in and custom page extractors (`*.extract.js`).

## Runtime Invariants

- **OrbStack Host Context**: Container lifecycle assumes macOS OrbStack (`docker context use orbstack`). Never introduce Docker Desktop VM workarounds or `host.docker.internal` hacks unless explicitly gated for non-OrbStack fallback.
- **Multi-Agent Sticky Isolation**: Each `agentId` resolves to at most one active sticky lease/tab group (`shared-context-tab-group`) unless `isolated: true` / `--new-group` is requested. Parallel agents must never mutate or close another agent's lease/tab.
- **Popups & Cleanup**: Auto-created popups (`tabs.onCreated` with `openerTabId`) attach to the opener's lease/group and obey `maxTabs`; expired/idle leases and `brs run` auto-created leases must close their browser tabs automatically.
- **No Background Focus Stealing**: `humanizeWarmup` and `humanizeScroll` must not force-activate background tabs (`chrome.tabs.update(tabId, { active: true })`); only short foreground bursts (`withForegroundTab`) activate tabs when CDP capture/input genuinely requires foreground focus.

## Autonomous Self-Iteration Workflow

When improving or self-healing `agent-browser-runtime` based on real usage:

1. **Inspect Runtime Evidence First**:
   - Run `./cli/brs.js diagnose --days 7` (or inspect `GET /diagnostics`) and `docker compose logs --tail 200 broker` to rank recurring failures, `rpc_error`, `rpc_slow`, `UI_TARGET_NOT_FOUND`, and lease leaks.
2. **Sanitize & Abstract Before Designing Fixes**:
   - **Open-Source Privacy Boundary**: NEVER copy private cookies, auth tokens, local file paths, internal usernames/emails, or proprietary target URLs/business scrapers into tests, docs, commits, or issues.
   - Abstract domain-specific symptoms into generic browser runtime capabilities (e.g., open `shadowRoot` + same-origin `iframe` traversal, transient frame retry, strict route `:tabId` validation, virtualized list scrolling).
3. **Implement Minimal Fixes & Regression Tests**:
   - Prefer shared helpers over duplicated route/DOM logic.
   - Keep existing source-contract tests intact (`broker/test/*-contract.test.js`).
   - Add deterministic unit/integration tests in `broker/test/` using local mock bridges or generic synthetic HTML fixtures (`example.com`, `data:text/html`).
4. **Verify Locally & End-to-End on OrbStack**:
   - `node --check broker/src/server.js broker/src/store.js broker/src/extension-rpc.js extension/background.js cli/brs.js`
   - `cd broker && npm test`
   - `docker compose up --build -d && docker compose restart chrome-runtime` (note: `./extension` is bind-mounted, so restarting `chrome-runtime` ensures Chromium reloads `extension/background.js`)
   - `./scripts/smoke-test.sh`
5. **Safe Shipping**:
   - Never stage or commit local scratch/override artifacts (`.env.bak-*`, `.workbuddy/`, `docker-compose.override.yml`, `tmp/`).
   - Keep commits scoped, descriptive, and verified only from tool outputs run after the final edit.
