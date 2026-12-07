---
slug: agent-browser-runtime
display_name: Agent Browser Runtime
version: 1.0.0
tags: [browser, runtime, chrome, cdp, novnc, agent]
---

# Agent Browser Runtime

## Description

Use Agent Browser Runtime when an agent needs a compose-managed real Chrome runtime for page exploration, login-state reuse, screenshot/HTML evidence, session probes, or extractor execution.

## Runtime

Start on **OrbStack** (macOS) or Compose v2 from the repository root:

```bash
orbctl start && docker context use orbstack   # macOS (OrbStack)
cp .env.example .env
docker compose up --build -d
./scripts/smoke-test.sh
```

Endpoints:

- Broker: `http://127.0.0.1:17890`
- CDP: `http://127.0.0.1:19223`
- noVNC: `http://127.0.0.1:16080/vnc.html?autoconnect=true&resize=remote`

## Operating Rules

- Run `./cli/brs.js status` before browser work. `extensionConnected: true` means the companion extension is ready.
- **Unique identity per concurrent agent**: pass a unique `--agent <agent-id>` or export `BRS_AGENT_ID=<agent-id>` for each parallel agent. Never share `--agent demo-agent` across concurrent agents.
- **Pin to 1 Tab Group + 1 Tab**: one `agentId` maps to one sticky Chrome Tab Group and one primary tab. Start with `browse-start`, then reuse that same group and tab with `ui`, `browse-nav`, `browse-html`, `browse-screenshot`, and `extract` (all auto-bind to the agent's active session even without positional `<leaseId> <tabId>`). Do not open new groups or extra tabs unless explicitly required (`--new-tab` / `--new-group`).
- **Always close tabs when finished**: call `./cli/brs.js browse-end --agent <agent-id>` in `finally` / `trap EXIT`, or run scripts via `./cli/brs.js run --agent <agent-id> --url <url> -- <cmd>` so tabs and groups always close on completion or failure.
- Keep at least 70 ms between broker-driven browser requests.
- For unknown or sensitive platforms, serialize per target site and use seconds-to-minutes cooldowns.
- Use noVNC for login, Captcha, MFA, sliders, and account-safety checks.
- Keep `.env`, `data/`, `artifacts/`, and `runtime/profile/` local and uncommitted.
- For direct CDP legacy/debug tasks, do not use `context.pages()[0]`; create a dedicated page for the task, keep ownership explicit, and close/release it when finished.

## Browser Interaction Discipline

This rule applies to every target site, not only LinkedIn.

- Direct navigation is reserved for initial entry to an exact user-provided URL, platform/session probes, or returning to a previously captured exact URL for inspection.
- After entry, complete site workflows through the visible UI: type search terms and form values with keyboard input, move the cursor to controls before clicking, scroll/hover/pause naturally, and let the site update state through its normal front-end flow.
- For search, filters, pagination, profile/result selection, login, checkout, and account-safety flows, use real UI controls instead of synthesized destination/search URLs, querystring mutation, `location` jumps, dispatched DOM clicks, or backend/API shortcuts.
- Generated extractor scripts should use the runtime `ui` helper (`ui.type`, `ui.click`, `ui.press`, `ui.scroll`, `ui.waitFor`, `ui.move`) for in-site workflows; keep direct URL navigation limited to the initial exact entry URL or an explicitly captured inspection URL.
- If the needed UI action is not exposed by the broker or extension yet, use noVNC manual handoff or add a real browser primitive before automating that workflow.

## Commands

```bash
export BRS_AGENT_ID="openclaw-worker-1"
./cli/brs.js status
./cli/brs.js browse-start https://example.com --task research
./cli/brs.js ui click --target-text "More information"
./cli/brs.js browse-html
./cli/brs.js browse-screenshot --full-page
./cli/brs.js browse-nav https://example.com/page-2 --screenshot
./cli/brs.js extract example.extract.js
./cli/brs.js browse-end

# Task wrapper with guaranteed tab/group cleanup on exit or error:
./cli/brs.js run --agent openclaw-worker-1 --url https://example.com -- python3 task.py
```

## Browser Consistency

The runtime defaults to `trusted-real-browser`: persistent profile, noVNC, tab groups, artifacts, UI primitives, pacing, and no page-level UA/header/WebGL/canvas/audio spoofing or startup-level timezone/AutomationControlled overrides. `BRS_STEALTH_MODE=legacy-js` is an explicit compatibility experiment; `BRS_STEALTH_MODE=patched-browser` is for a mounted browser binary that owns identity changes at the browser/backend layer.

`./cli/brs.js status` should show `extensionConnected: true`, `stealth.mode: trusted-real-browser`, `stealth.enabled: false`, and `platformPacing.enabled: true`.

Use `BRS_RESET_PROFILE_ON_SIGNATURE_CHANGE=1` only for an intentional clean browser profile.
