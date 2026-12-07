---
name: agent-browser-runtime
description: Use Agent Browser Runtime, a compose-managed real Chrome runtime with persistent profile, noVNC handoff, real Tab Groups, leases, extractor jobs, default browser consistency policy, and runtime humanization for browser scraping or page exploration.
---

# Agent Browser Runtime

Use this skill when an agent needs a real, persistent browser runtime for page exploration, login-state reuse, screenshot/HTML evidence, session probes, or extractor execution.

## Runtime

This skill expects the project stack to be running on **OrbStack** (macOS) or Compose v2 from the Agent Browser Runtime repository root:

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

## Operating Model

- The browser runtime is long-running and compose-managed.
- Before starting work, run `./cli/brs.js status`; `extensionConnected: true` means the Chrome companion extension is ready.
- If `extensionConnected` stays false, restart with `docker compose up --build -d`.
- **Multi-agent parallel isolation**: every concurrent agent MUST pass its own unique `--agent <agent-id>` (or export `BRS_AGENT_ID=<agent-id>`; the CLI also auto-detects `CODEX_THREAD_ID`, `CLAUDE_SESSION_ID`, `OPENCLAW_SESSION_ID`, `PASEO_AGENT_ID`, `TMUX_PANE`, or `TERM_SESSION_ID`). Never hardcode `--agent demo-agent` across concurrent workers.
- **Sticky 1-group + 1-tab reuse**: each `agentId` is pinned to **one real Chrome Tab Group** and **one primary tab** by default. Repeated `browse-start`, `acquire`, `open`, `fetch`, `extract`, or `probe-session` calls for the same `agentId` automatically reuse that agent's active Tab Group and primary tab instead of spawning extra groups or tabs. Pass `--new-tab` or `--new-group` / `--isolated` only when an extra tab or isolated lease is explicitly required.
- **Mandatory task-end tab cleanup**: ALWAYS close your tab and release your lease as soon as the task ends (including on error/abort) via `./cli/brs.js browse-end --agent <agent-id>` (or wrap scripts with `./cli/brs.js run --agent <agent-id> --url <entry-url> -- python3 task.py`). As a fail-safe, the broker also sweeps idle (`BRS_LEASE_IDLE_TTL_MS`, default 3m; 15m for `human-handoff`) and expired (`BRS_LEASE_TTL_MS`, default 30m) leases and closes all tabs in their Chrome Tab Group.
- Site-spawned popups (`target="_blank"` / `window.open`) are automatically grouped into the parent lease's Chrome Tab Group, tracked in SQLite, capped (`BRS_MAX_TABS_PER_LEASE=2`), and closed when the lease ends.
- Broker persists state/artifacts and owns task-level pacing; the extension executes Chrome-native browser operations with per-tab serialization and short foreground bursts so concurrent agents can navigate, wait, and capture HTML in parallel without stealing focus mid-click or timing out on `document_idle`.
- Default browser identity mode is `trusted-real-browser`: persistent profile, noVNC, tab groups, artifacts, UI primitives, pacing, and no page-level UA/header/WebGL/canvas/audio spoofing or startup-level timezone/AutomationControlled overrides.
- `./cli/brs.js status` should show `extensionConnected: true`, `stealth.mode: trusted-real-browser`, `stealth.enabled: false`, and `platformPacing`.
- Use `BRS_STEALTH_MODE=legacy-js` only as an explicit compatibility experiment; it enables the older extension-level UA/UA-CH headers, main-world stealth evasions, locale/timezone CDP overrides, and canvas/audio/WebGL patching.
- Use `BRS_STEALTH_MODE=patched-browser` when a mounted browser binary owns identity changes at the browser/backend layer; keep extension JS/CDP stealth off in that mode.
- Keep at least 70 ms between broker-driven browser requests. For unknown or sensitive platforms, serialize per target site and use seconds-to-minutes cooldowns.
- Use `./cli/brs.js probe-session <platform>` to check persisted login/session state for `linkedin`, `reddit`, `facebook`, `instagram`, or `generic`; cookie values are omitted unless `--include-cookies` is passed.
- For direct CDP legacy/debug tasks, do not use `context.pages()[0]`; create a dedicated page for the task, keep ownership explicit, and close/release it when finished.

## Browser Interaction Discipline

This rule applies to every target site, not only LinkedIn.

- Direct navigation is reserved for initial entry to an exact user-provided URL, platform/session probes, or returning to a previously captured exact URL for inspection.
- After entry, complete site workflows through the visible UI: type search terms and form values with keyboard input, move the cursor to controls before clicking, scroll/hover/pause naturally, and let the site update state through its normal front-end flow.
- For search, filters, pagination, profile/result selection, login, checkout, and account-safety flows, use real UI controls instead of synthesized destination/search URLs, querystring mutation, `location` jumps, dispatched DOM clicks, or backend/API shortcuts.
- Generated extractor scripts should use the runtime `ui` helper (`ui.type`, `ui.click`, `ui.press`, `ui.scroll`, `ui.waitFor`, `ui.move`, `ui.uploadFile`) for in-site workflows; keep direct URL navigation limited to the initial exact entry URL or an explicitly captured inspection URL.
- If the needed UI action is not exposed by the broker or extension yet, use noVNC manual handoff or add a real browser primitive before automating that workflow.

## Quick Commands

From the project root (set a unique `BRS_AGENT_ID` per agent or pass `--agent <my-agent>`):

```bash
export BRS_AGENT_ID="researcher-1"
./cli/brs.js status
./cli/brs.js browse-start https://example.com --task research
./cli/brs.js ui click --target-text "More information"
./cli/brs.js browse-html
./cli/brs.js browse-screenshot --full-page
./cli/brs.js browse-nav https://example.com/page-2 --screenshot
./cli/brs.js extract example.extract.js
./cli/brs.js browse-end

# Or wrap an entire script so tabs/groups are guaranteed to close on exit or error:
./cli/brs.js run --agent researcher-1 --url https://example.com -- python3 my_task.py

# One-shot helpers (auto-reuse active session if one exists for BRS_AGENT_ID, otherwise open & auto-close):
./cli/brs.js probe-session linkedin --humanize off --cooldown false
./cli/brs.js fetch https://example.com --task smoke --screenshot --humanize enhanced
```

## Built-in Extractors

The runtime repo ships extractor scripts under `extractors/`; this local Codex skill also mirrors reusable scripts under `/Users/zhi/.codex/skills/agent-browser-runtime/extractors/`.

AliExpress product search extractor is available as `extractors/aliexpress.extract.js`. It uses one file with mode-specific params so image-based and text-based collection return the same `products[]` fields: product image URL, title, price, sales text/count, product URL, precision score, and match reason.

Image-search result collection:

```bash
./cli/brs.js extract aliexpress.extract.js \
  'https://www.aliexpress.com/' \
  --params '{"mode":"imageSearch","maxItems":30,"requireSales":true,"filter":"women blazer double breasted gold buttons"}' \
  --file /absolute/path/to/reference-image.png \
  --agent codex --task aliexpress-image-search --humanize standard --active true --save-html
```

Text-search collection:

```bash
./cli/brs.js extract aliexpress.extract.js \
  'https://www.aliexpress.com/' \
  --params '{"mode":"textSearch","query":"women double breasted blazer gold buttons","maxItems":30,"requireSales":true}' \
  --agent codex --task aliexpress-text-search --humanize standard --save-html
```

Modes:

- `imageSearch`: when `--file` / `params.uploadFile` is present, opens AliExpress image search, uploads the reference image with `ui.uploadFile`, waits for results, then extracts sales-backed product cards. It can also extract from an existing image-search results URL.
- `textSearch`: types `params.query` into the site search box with runtime UI helpers, submits it, scrolls, then extracts product cards.
- `auto`: infers `textSearch` when `query` is present, otherwise uses `imageSearch` for image-search URLs.

Taobao product search extractor is available as `extractors/taobao.extract.js`. It keeps the same product-search output contract as the AliExpress extractor: product image URL, title, price, sales text/count, shop name, product URL, precision score, and match reason.

Taobao image-search result collection:

```bash
./cli/brs.js extract taobao.extract.js \
  'https://www.taobao.com/' \
  --params '{"mode":"imageSearch","maxItems":40,"requireSales":true,"filter":"女士 双排扣 金扣 西装外套"}' \
  --file /absolute/path/to/reference-image.png \
  --agent codex --task taobao-image-search --humanize standard --active true --save-html
```

Taobao text-search result collection:

```bash
./cli/brs.js extract taobao.extract.js \
  'https://www.taobao.com/' \
  --params '{"mode":"textSearch","query":"女士 双排扣 金扣 西装外套","maxItems":40,"requireSales":true}' \
  --agent codex --task taobao-text-search --humanize standard --active true --save-html
```

Taobao extractor modes:

- `imageSearch`: opens the visible Taobao image-search upload flow with runtime UI helpers, uploads the reference image with `ui.uploadFile`, waits for results, scrolls, then extracts sales-backed product cards.
- `textSearch`: types `params.query` into Taobao search with runtime UI helpers, submits it, scrolls, then extracts product cards.
- `auto`: infers `textSearch` when `query` is present, otherwise uses `imageSearch` when an upload file or image-search URL is present.
- If Taobao shows login, captcha, or safety verification, use noVNC for manual handoff and rerun in the same persisted browser profile.

## Modes

1. `explore`: agent uses a leased tab group to understand a new site.
2. `record`: save selectors, screenshots, HTML, network hints, and failure states.
3. `run`: execute a stable extractor script in a leased workspace.

MVP implements `shared-context-tab-group`. Use `dedicated-runtime` conceptually for risky targets that should not share profile/IP/session. Humanization profiles are `minimal`, `standard`, `enhanced`, or `off`.

## Safety

- Runtime profile, artifacts, and SQLite state are gitignored.
- Do not commit cookies, credentials, screenshots with secrets, raw harvested content, or `.env`.
- If login/Captcha appears, use noVNC for manual handoff.
- Runtime upgrades preserve the persisted browser profile by default. Use `BRS_RESET_PROFILE_ON_SIGNATURE_CHANGE=1` only for an intentional profile wipe.
- Google, LinkedIn, JD, and GitHub are excluded from legacy JS stealth by default because high-trust login flows are sensitive to spoofed browser identity.

## More Detail

Read `docs/SPEC.md` for architecture/API specifics.
