#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { basename, extname } from 'node:path';

const DEFAULT_BROKER = process.env.BRS_BROKER_URL || 'http://127.0.0.1:17890';
const rawArgv = process.argv.slice(2);
const dashDashIndex = rawArgv.indexOf('--');
const cliArgv = dashDashIndex >= 0 ? rawArgv.slice(0, dashDashIndex) : rawArgv;
const passthroughArgv = dashDashIndex >= 0 ? rawArgv.slice(dashDashIndex + 1) : [];
const [cmd, ...args] = cliArgv;

async function main() {
  if (!cmd || ['-h', '--help', 'help'].includes(cmd) || args.includes('-h') || args.includes('--help')) {
    return help();
  }
  if (cmd === 'status') return print(await api('GET', '/status'));
  if (cmd === 'diagnose') {
    const options = parseOptions(args);
    if (options.cleanup === true || options.cleanup === 'true') {
      const cleanupBody = {};
      if (options.olderThanDays != null) cleanupBody.olderThanDays = options.olderThanDays;
      if (options.dryRun != null) cleanupBody.dryRun = options.dryRun;
      return print(await api('POST', '/diagnostics/cleanup', cleanupBody));
    }
    return print(await api('GET', `/diagnostics${queryString(options)}`));
  }
  if (cmd === 'tab-audit' || cmd === 'tabs-audit' || cmd === 'audit-tabs') return print(await api('GET', '/tab-audit'));
  if (cmd === 'tab-reconcile' || cmd === 'reconcile-tabs') return print(await api('POST', '/tab-audit/reconcile', {}));
  if (cmd === 'health') return print(await api('GET', '/health'));
  if (cmd === 'leases') return print(await api('GET', `/leases${queryString(parseOptions(args))}`));
  if (cmd === 'cleanup-leases') return print(await api('POST', '/leases/cleanup', parseOptions(args)));
  if (cmd === 'session') {
    const options = parseOptions(args);
    const agentId = resolveAgentId(options, nonFlagArgs(args)[0]);
    return print(await api('GET', `/agents/${encodeURIComponent(agentId)}/session`));
  }
  if (cmd === 'jobs') return print(await api('GET', `/jobs${queryString(parseOptions(args))}`));
  if (cmd === 'job') {
    const id = nonFlagArgs(args)[0];
    if (!id) throw new Error('job requires <id>');
    return print(await api('GET', `/jobs/${encodeURIComponent(id)}`));
  }
  if (cmd === 'artifacts') return print(await api('GET', `/artifacts${queryString(parseOptions(args))}`));
  if (cmd === 'artifact') {
    const id = nonFlagArgs(args)[0];
    if (!id) throw new Error('artifact requires <id>');
    return print(await api('GET', `/artifacts/${encodeURIComponent(id)}`));
  }
  if (cmd === 'artifact-delete') {
    const id = nonFlagArgs(args)[0];
    if (!id) throw new Error('artifact-delete requires <id>');
    return print(await api('DELETE', `/artifacts/${encodeURIComponent(id)}`));
  }
  if (cmd === 'artifact-download') {
    const positional = nonFlagArgs(args);
    const id = positional[0];
    const output = positional[1];
    if (!id || !output) throw new Error('artifact-download requires <id> <outputPath>');
    const data = await download(`/artifacts/${encodeURIComponent(id)}/download`);
    writeFileSync(output, data);
    return print({ ok: true, id, output, bytes: data.length });
  }
  if (cmd === 'cleanup-artifacts') return print(await api('POST', '/artifacts/cleanup', parseOptions(args)));

  if (cmd === 'acquire') {
    const options = parseOptions(args);
    const agentId = resolveAgentId(options);
    return print(await api('POST', '/leases', {
      ...options,
      agentId,
      newLease: Boolean(options.newLease || options.newGroup),
    }));
  }
  if (cmd === 'release') {
    const options = parseOptions(args);
    const positionalId = nonFlagArgs(args)[0];
    const id = positionalId || options.leaseId || options.lease || process.env.BRS_LEASE_ID || null;
    const closeTabs = !args.includes('--keep-tabs') && options.keepTabs !== true;
    if (id) {
      return print(await api('DELETE', `/leases/${encodeURIComponent(id)}?closeTabs=${closeTabs}`));
    }
    const agentId = resolveAgentId(options);
    return print(await api('DELETE', `/agents/${encodeURIComponent(agentId)}/session?closeTabs=${closeTabs}`));
  }
  if (cmd === 'open') {
    const options = parseOptions(args);
    const positional = nonFlagArgs(args);
    let leaseId = null;
    let url = null;
    if (positional.length >= 2) {
      [leaseId, url] = positional;
    } else if (positional.length === 1 && isUrlLike(positional[0])) {
      url = positional[0];
      const session = await resolveActiveSession(options, { createIfMissing: true, url });
      leaseId = session.lease.id;
    } else {
      throw new Error('open requires <leaseId> <url> or <url> [--agent <agentId>]');
    }
    const { agent, agentId, lease, leaseId: _ignoredLeaseId, newGroup, ...tabOptions } = options;
    return print(await api('POST', `/leases/${encodeURIComponent(leaseId)}/tabs`, {
      url,
      ...tabOptions,
      newTab: Boolean(options.newTab),
    }));
  }
  if (cmd === 'browse-start') {
    const options = parseOptions(args);
    const url = nonFlagArgs(args)[0] || options.url;
    if (!url) throw new Error('browse-start requires <url>');
    const agentId = resolveAgentId(options);
    const lease = await api('POST', '/leases', {
      agentId,
      taskId: options.task || options.taskId || 'browse',
      domain: options.domain || inferDomain(url),
      mode: options.mode || 'shared-context-tab-group',
      ttlMs: options.ttlMs,
      idleTtlMs: options.idleTtlMs,
      maxTabs: options.maxTabs,
      title: options.title,
      color: options.color,
      newLease: Boolean(options.newLease || options.newGroup),
    });
    const opened = await api('POST', `/leases/${encodeURIComponent(lease.id)}/tabs`, {
      url,
      active: Boolean(options.active),
      newTab: Boolean(options.newTab),
      waitUntilCompleteMs: options.waitMs || options.waitUntilCompleteMs,
      timeoutMs: options.timeoutMs,
      humanize: options.humanize || options.humanizeLevel,
    });
    return print({ lease: opened.lease, tab: opened.tab, reusedLease: Boolean(lease.reusedLease), reusedTab: Boolean(opened.reusedTab) });
  }
  if (cmd === 'browse-nav') {
    const options = parseOptions(args);
    const positional = nonFlagArgs(args);
    let leaseId = options.leaseId || options.lease || null;
    let tabId = options.tabId || options.tab || null;
    let url = options.url || null;

    if (positional.length >= 3) {
      [leaseId, tabId, url] = positional;
    } else if (positional.length === 1 && isUrlLike(positional[0])) {
      url = positional[0];
    } else if (positional.length === 2 && isUrlLike(positional[1])) {
      tabId = tabId || positional[0];
      url = positional[1];
    }

    if (!url) throw new Error('browse-nav requires <leaseId> <tabId> <url> or <url> [--agent <agentId>]');
    if (!leaseId || !tabId) {
      const resolved = await resolveActiveSession(options, { requireTab: true });
      leaseId = leaseId || resolved.lease.id;
      tabId = tabId || resolved.primaryTab.id;
    }

    return print(await api('POST', `/tabs/${encodeURIComponent(tabId)}/fetch-page`, {
      url,
      leaseId,
      screenshot: Boolean(options.screenshot),
      fullPage: Boolean(options.fullPage),
      active: Boolean(options.active),
      waitUntilCompleteMs: options.waitMs || options.waitUntilCompleteMs,
      timeoutMs: options.timeoutMs,
      htmlTimeoutMs: options.htmlTimeoutMs,
      screenshotTimeoutMs: options.screenshotTimeoutMs,
      humanize: options.humanize || options.humanizeLevel,
    }));
  }
  if (cmd === 'browse-html') {
    const options = parseOptions(args);
    const positional = nonFlagArgs(args);
    let leaseId = positional[0] || options.leaseId || options.lease || null;
    let tabId = positional[1] || options.tabId || options.tab || null;
    if (positional.length === 1 && /^\d+$/.test(String(positional[0])) && !positional[1]) {
      tabId = positional[0];
      leaseId = options.leaseId || options.lease || null;
    }
    if (!leaseId || !tabId) {
      const resolved = await resolveActiveSession(options, { requireTab: true });
      leaseId = leaseId || resolved.lease.id;
      tabId = tabId || resolved.primaryTab.id;
    }
    return print(await api('POST', `/tabs/${encodeURIComponent(tabId)}/html`, { ...options, leaseId }));
  }
  if (cmd === 'browse-screenshot') {
    const options = parseOptions(args);
    const positional = nonFlagArgs(args);
    let leaseId = positional[0] || options.leaseId || options.lease || null;
    let tabId = positional[1] || options.tabId || options.tab || null;
    if (positional.length === 1 && /^\d+$/.test(String(positional[0])) && !positional[1]) {
      tabId = positional[0];
      leaseId = options.leaseId || options.lease || null;
    }
    if (!leaseId || !tabId) {
      const resolved = await resolveActiveSession(options, { requireTab: true });
      leaseId = leaseId || resolved.lease.id;
      tabId = tabId || resolved.primaryTab.id;
    }
    return print(await api('POST', `/tabs/${encodeURIComponent(tabId)}/screenshot`, { ...options, leaseId }));
  }
  if (cmd === 'tab-close' || cmd === 'close-tab') {
    const options = parseOptions(args);
    const tabId = nonFlagArgs(args)[0] || options.tabId || options.tab;
    if (!tabId) throw new Error('tab-close requires <tabId>');
    return print(await api('DELETE', `/tabs/${encodeURIComponent(tabId)}`));
  }
  if (cmd === 'browse-end') {
    const options = parseOptions(args);
    const id = nonFlagArgs(args)[0] || options.leaseId || options.lease || process.env.BRS_LEASE_ID || null;
    const closeTabs = !args.includes('--keep-tabs') && options.keepTabs !== true;
    if (id) {
      return print(await api('DELETE', `/leases/${encodeURIComponent(id)}?closeTabs=${closeTabs}`));
    }
    const agentId = resolveAgentId(options);
    return print(await api('DELETE', `/agents/${encodeURIComponent(agentId)}/session?closeTabs=${closeTabs}`));
  }
  if (cmd === 'run' || cmd === 'with-lease') {
    const options = parseOptions(args);
    const commandArgs = passthroughArgv.length ? passthroughArgv : nonFlagArgs(args);
    if (!commandArgs.length) throw new Error('run requires -- <command> [args...]');
    const agentId = resolveAgentId(options);
    const entryUrl = options.url || 'about:blank';
    const lease = await api('POST', '/leases', {
      agentId,
      taskId: options.task || options.taskId || 'run',
      domain: options.domain || inferDomain(entryUrl),
      mode: options.mode || 'shared-context-tab-group',
      ttlMs: options.ttlMs,
      idleTtlMs: options.idleTtlMs,
      maxTabs: options.maxTabs,
      title: options.title,
      color: options.color,
      newLease: Boolean(options.newLease || options.newGroup),
    });
    const opened = await api('POST', `/leases/${encodeURIComponent(lease.id)}/tabs`, {
      url: entryUrl,
      active: Boolean(options.active),
      waitUntilCompleteMs: options.waitMs || options.waitUntilCompleteMs,
      timeoutMs: options.timeoutMs,
      humanize: entryUrl === 'about:blank' ? 'off' : (options.humanize || options.humanizeLevel),
    });
    const keepOpen = Boolean(options.keepOpen || options.keepTabs);
    let cleanedUp = false;
    const cleanup = async () => {
      if (cleanedUp || keepOpen) return;
      cleanedUp = true;
      await api('DELETE', `/leases/${encodeURIComponent(lease.id)}?closeTabs=true`).catch(() => {});
    };
    const onSignal = async (sig) => {
      await cleanup();
      process.exit(sig === 'SIGINT' ? 130 : 143);
    };
    process.once('SIGINT', onSignal);
    process.once('SIGTERM', onSignal);
    try {
      const exitCode = await runChildCommand(commandArgs, {
        ...process.env,
        BRS_BROKER_URL: DEFAULT_BROKER,
        BRS_AGENT_ID: agentId,
        BRS_LEASE_ID: String(lease.id),
        BRS_TAB_ID: String(opened.tab.id),
      });
      await cleanup();
      process.exit(exitCode);
    } finally {
      await cleanup();
    }
  }
  if (cmd === 'ui') {
    const options = parseOptions(args);
    const positional = nonFlagArgs(args);
    let tabId = options.tabId || options.tab || null;
    let action = null;
    if (positional.length >= 2 && normalizeUiAction(positional[1])) {
      tabId = positional[0];
      action = normalizeUiAction(positional[1]);
    } else if (positional.length >= 1 && normalizeUiAction(positional[0])) {
      action = normalizeUiAction(positional[0]);
    }
    if (!tabId) {
      const resolved = await resolveActiveSession(options, { requireTab: true });
      tabId = resolved.primaryTab.id;
    }
    if (!tabId || !action) throw new Error('ui requires [<tabId>] <move|click|type|press|scroll|wait-for|upload-file>');
    return print(await api('POST', `/tabs/${encodeURIComponent(tabId)}/ui/${action}`, attachFilePayload(options)));
  }
  if (cmd === 'extract') {
    const extractor = args[0];
    let url = args[1];
    let optionArgs = args.slice(2);
    if (url && String(url).startsWith('--')) {
      optionArgs = args.slice(1);
      url = null;
    }
    if (!extractor) throw new Error('extract requires <extractor> <url> or <extractor> --lease-id <leaseId> --tab-id <tabId>');
    const options = parseOptions(optionArgs);
    let leaseId = options.leaseId || options.lease;
    let tabId = options.tabId || options.tab;
    if ((leaseId && !tabId) || (!leaseId && tabId)) throw new Error('extract tab reuse requires both --lease-id and --tab-id');
    const agentId = resolveAgentId(options);
    if (!url && !leaseId && !tabId) {
      const active = await resolveActiveSession(options, { requireTab: false }).catch(() => null);
      if (active?.lease && active?.primaryTab) {
        leaseId = active.lease.id;
        tabId = active.primaryTab.id;
      }
    }
    if (!url && (!leaseId || !tabId)) throw new Error('extract requires <url> unless --lease-id and --tab-id are provided');
    const params = attachUploadFileParam(parseJsonOption(options.params || options.paramsJson, {}), options);
    return print(await api('POST', '/jobs/extract', {
      extractor,
      url,
      leaseId,
      tabId,
      agentId,
      taskId: options.task || options.taskId || `extract:${extractor}`,
      screenshot: Boolean(options.screenshot),
      saveHtml: Boolean(options.saveHtml),
      fullPage: Boolean(options.fullPage),
      keepOpen: Boolean(options.keepOpen),
      isolated: Boolean(options.isolated || options.newLease || options.newGroup),
      active: Boolean(options.active),
      waitUntilCompleteMs: options.waitMs || options.waitUntilCompleteMs,
      humanize: options.humanize || options.humanizeLevel,
      params,
      maxAttempts: options.maxAttempts,
      retries: options.retries,
      retry: options.retry,
    }));
  }
  if (cmd === 'fetch') {
    const options = parseOptions(args.slice(1));
    const url = nonFlagArgs(args)[0] || options.url;
    if (!url) throw new Error('fetch requires <url>');
    const leaseId = options.leaseId || options.lease;
    const tabId = options.tabId || options.tab;
    if ((leaseId && !tabId) || (!leaseId && tabId)) throw new Error('fetch tab reuse requires both --lease-id and --tab-id');
    if (leaseId && tabId) {
      return print(await api('POST', `/tabs/${encodeURIComponent(tabId)}/fetch-page`, {
        url,
        leaseId,
        screenshot: options.screenshot !== false,
        fullPage: Boolean(options.fullPage),
        active: Boolean(options.active),
        waitUntilCompleteMs: options.waitMs || options.waitUntilCompleteMs,
        timeoutMs: options.timeoutMs,
        htmlTimeoutMs: options.htmlTimeoutMs,
        screenshotTimeoutMs: options.screenshotTimeoutMs,
        humanize: options.humanize || options.humanizeLevel,
      }));
    }
    return print(await api('POST', '/jobs/fetch-page', {
      url,
      agentId: resolveAgentId(options),
      taskId: options.task || options.taskId || 'fetch-page',
      screenshot: options.screenshot !== false,
      fullPage: Boolean(options.fullPage),
      keepOpen: Boolean(options.keepOpen),
      isolated: Boolean(options.isolated || options.newLease || options.newGroup),
      active: Boolean(options.active),
      waitUntilCompleteMs: options.waitMs || options.waitUntilCompleteMs,
      humanize: options.humanize || options.humanizeLevel,
    }));
  }
  if (cmd === 'probe-session' || cmd === 'probe') {
    const platform = nonFlagArgs(args)[0];
    if (!platform) throw new Error(`${cmd} requires <platform>`);
    const options = parseOptions(args.slice(1));
    const leaseId = options.leaseId || options.lease;
    const tabId = options.tabId || options.tab;
    if ((leaseId && !tabId) || (!leaseId && tabId)) throw new Error('probe tab reuse requires both --lease-id and --tab-id');
    return print(await api('POST', '/sessions/probe', {
      platform,
      url: options.url,
      leaseId,
      tabId,
      agentId: resolveAgentId(options),
      taskId: options.task || options.taskId || `probe:${platform}`,
      includeCookies: Boolean(options.includeCookies),
      includeStorageState: Boolean(options.includeStorageState),
      cooldown: options.cooldown,
      cooldownMode: options.cooldownMode,
      saveHtml: Boolean(options.saveHtml),
      screenshot: Boolean(options.screenshot),
      fullPage: Boolean(options.fullPage),
      keepOpen: Boolean(options.keepOpen),
      isolated: Boolean(options.isolated || options.newLease || options.newGroup),
      active: Boolean(options.active),
      waitUntilCompleteMs: options.waitMs || options.waitUntilCompleteMs,
      humanize: options.humanize || options.humanizeLevel,
    }));
  }
  throw new Error(`Unknown command: ${cmd}`);
}

function resolveAgentId(options = {}, fallbackOverride = null) {
  const explicit = options.agent || options.agentId || fallbackOverride;
  if (explicit && explicit !== true) return String(explicit).trim();
  if (process.env.BRS_AGENT_ID) return String(process.env.BRS_AGENT_ID).trim();
  if (process.env.AGENT_ID) return String(process.env.AGENT_ID).trim();
  if (process.env.CODEX_THREAD_ID) return `codex-${String(process.env.CODEX_THREAD_ID).slice(0, 12)}`;
  if (process.env.CLAUDE_SESSION_ID || process.env.CLAUDE_CODE_SESSION_ID) {
    return `claude-${String(process.env.CLAUDE_SESSION_ID || process.env.CLAUDE_CODE_SESSION_ID).slice(0, 12)}`;
  }
  if (process.env.OPENCLAW_AGENT_ID || process.env.OPENCLAW_SESSION_ID) {
    return `openclaw-${String(process.env.OPENCLAW_AGENT_ID || process.env.OPENCLAW_SESSION_ID).slice(0, 12)}`;
  }
  if (process.env.PASEO_AGENT_ID) return `paseo-${String(process.env.PASEO_AGENT_ID).slice(0, 12)}`;
  if (process.env.TMUX_PANE) return `tmux-${String(process.env.TMUX_PANE).replace(/[^a-zA-Z0-9_-]/g, '')}`;
  if (process.env.TERM_SESSION_ID) return `term-${String(process.env.TERM_SESSION_ID).replace(/[^a-zA-Z0-9_-]/g, '').slice(-12)}`;
  return 'cli';
}

async function resolveActiveSession(options = {}, { requireTab = true, createIfMissing = false, url = null } = {}) {
  const envLeaseId = options.leaseId || options.lease || process.env.BRS_LEASE_ID || null;
  const envTabId = options.tabId || options.tab || process.env.BRS_TAB_ID || null;
  if (envLeaseId && envTabId) {
    return { lease: { id: String(envLeaseId) }, primaryTab: { id: Number(envTabId) } };
  }
  const agentId = resolveAgentId(options);
  const session = await api('GET', `/agents/${encodeURIComponent(agentId)}/session`);
  if (session?.lease && (!requireTab || session?.primaryTab)) return session;
  if (createIfMissing) {
    const lease = await api('POST', '/leases', {
      agentId,
      domain: inferDomain(url),
      taskId: options.task || options.taskId || 'browse',
    });
    return { lease, primaryTab: lease.tabs?.[0] || null };
  }
  throw new Error(`No active browser session for agent "${agentId}". Start one with: brs browse-start <url> --agent ${agentId}`);
}

function runChildCommand(commandArgs, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(commandArgs[0], commandArgs.slice(1), {
      stdio: 'inherit',
      env,
    });
    child.on('error', reject);
    child.on('exit', (code, signal) => {
      if (signal) resolve(1);
      else resolve(code ?? 0);
    });
  });
}

function nonFlagArgs(argv) {
  const out = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith('--')) {
      const next = argv[i + 1];
      if (next && !next.startsWith('--')) i += 1;
      continue;
    }
    out.push(arg);
  }
  return out;
}

function isUrlLike(value) {
  const text = String(value || '');
  return text === 'about:blank' || /^https?:\/\//i.test(text);
}

async function download(path) {
  const res = await fetch(`${DEFAULT_BROKER}${path}`);
  if (!res.ok) throw new Error(`GET ${path} failed: ${res.status} ${await res.text()}`);
  return Buffer.from(await res.arrayBuffer());
}

async function api(method, path, body) {
  const res = await fetch(`${DEFAULT_BROKER}${path}`, {
    method,
    headers: body ? { 'content-type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  if (!res.ok) throw new Error(`${method} ${path} failed: ${res.status} ${JSON.stringify(data)}`);
  return data;
}

function parseOptions(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) continue;
    const key = arg.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
    const next = argv[i + 1];
    if (!next || next.startsWith('--')) out[key] = true;
    else { out[key] = coerce(next); i += 1; }
  }
  return out;
}

function queryString(options) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(options)) {
    if (value !== true && value != null) params.set(key, String(value));
    else if (value === true) params.set(key, 'true');
  }
  const text = params.toString();
  return text ? `?${text}` : '';
}

function parseJsonOption(value, fallback) {
  if (value == null || value === true) return fallback;
  try { return JSON.parse(String(value)); } catch { throw new Error(`invalid JSON option: ${value}`); }
}

function inferDomain(url) {
  try { return new URL(url).hostname; } catch { return undefined; }
}

function normalizeUiAction(action) {
  const normalized = String(action || '').replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`).toLowerCase();
  const aliases = { waitfor: 'wait-for', wait: 'wait-for', upload: 'upload-file', uploadfile: 'upload-file' };
  const value = aliases[normalized] || normalized;
  return ['move', 'click', 'type', 'press', 'scroll', 'wait-for', 'upload-file'].includes(value) ? value : null;
}

function attachUploadFileParam(params, options) {
  const upload = buildFilePayload(options);
  if (!upload) return params;
  const key = options.fileParam || options.uploadFileParam || 'uploadFile';
  return { ...params, [key]: upload };
}

function attachFilePayload(options) {
  const upload = buildFilePayload(options);
  if (!upload) return options;
  const copy = { ...options, file: upload };
  delete copy.filePath;
  delete copy.uploadFile;
  delete copy.uploadFilePath;
  return copy;
}

function buildFilePayload(options) {
  const filePath = options.file || options.filePath || options.uploadFile || options.uploadFilePath;
  if (!filePath || filePath === true) return null;
  const bytes = readFileSync(String(filePath));
  return {
    name: options.fileName || basename(String(filePath)),
    mimeType: options.mimeType || mimeTypeForPath(String(filePath)),
    base64: bytes.toString('base64'),
    lastModified: Date.now(),
  };
}

function mimeTypeForPath(filePath) {
  const ext = extname(filePath).toLowerCase();
  if (ext === '.png') return 'image/png';
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
  if (ext === '.webp') return 'image/webp';
  if (ext === '.gif') return 'image/gif';
  if (ext === '.avif') return 'image/avif';
  if (ext === '.svg') return 'image/svg+xml';
  if (ext === '.pdf') return 'application/pdf';
  return 'application/octet-stream';
}

function coerce(value) {
  if (value === 'true') return true;
  if (value === 'false') return false;
  if (/^\d+$/.test(value)) return Number(value);
  return value;
}

function print(obj) { console.log(JSON.stringify(obj, null, 2)); }
function help() {
  console.log([
    'Agent Browser Runtime CLI',
    '',
    'Usage:',
    '  brs status',
    '  brs diagnose [--days 7] [--limit 15] [--events-limit 25] [--kind rpc_error] [--level warn] [--cleanup --older-than-days 30 --dry-run]',
    '  brs health',
    '  brs session [--agent <agentId>]',
    '  brs tab-audit',
    '  brs tab-reconcile',
    '  brs leases [--active-only] [--agent-id <agentId>]',
    '  brs cleanup-leases [--agent-id <agentId>] [--all] [--dry-run]',
    '  brs jobs [--status success]',
    '  brs job <jobId>',
    '  brs artifacts [--leaseId <leaseId>] [--kind screenshot]',
    '  brs artifact <artifactId>',
    '  brs artifact-download <artifactId> <outputPath>',
    '  brs artifact-delete <artifactId>',
    '  brs cleanup-artifacts [--olderThanDays 7] [--dryRun false]',
    '  brs browse-start <url> [--agent <agentId>] [--task research]',
    '  brs browse-nav [<leaseId> <tabId>] <url> [--agent <agentId>] [--screenshot] [--humanize enhanced]',
    '  brs browse-html [<leaseId> <tabId>] [--agent <agentId>]',
    '  brs browse-screenshot [<leaseId> <tabId>] [--agent <agentId>] [--full-page]',
    '  brs ui [<tabId>] <move|click|type|press|scroll|wait-for|upload-file> [--agent <agentId>] [--selector input[name=q]] [--text query] [--key Enter] [--file /path/to/file]',
    '  brs tab-close <tabId>',
    '  brs browse-end [<leaseId>] [--agent <agentId>] [--keep-tabs]',
    '  brs run [--agent <agentId>] [--url <url>] -- <command> [args...]',
    '  brs acquire --agentId <agentId> --taskId smoke --domain example.com [--new-group]',
    '  brs open [<leaseId>] <url> [--agent <agentId>] [--new-tab]',
    '  brs release [<leaseId>] [--agent <agentId>] [--keep-tabs]',
    '  brs fetch <url> [--agent <agentId>] [--task smoke] [--screenshot] [--full-page] [--keep-open] [--isolated] [--humanize enhanced] [--lease-id <leaseId> --tab-id <tabId>]',
    '  brs probe-session <platform> [--url <url>] [--agent <agentId>] [--include-cookies] [--include-storage-state] [--cooldown false] [--screenshot] [--save-html] [--keep-open] [--isolated] [--humanize off] [--lease-id <leaseId> --tab-id <tabId>]',
    '  brs extract <extractor.extract.js> [url] [--agent <agentId>] [--task smoke] [--screenshot] [--save-html] [--isolated] [--humanize enhanced] [--lease-id <leaseId> --tab-id <tabId>] [--params \'{"limit":3}\'] [--file /path/to/file] [--file-param uploadFile] [--max-attempts 2]',
    '',
    'Env:',
    `  BRS_BROKER_URL=${DEFAULT_BROKER}`,
    '  BRS_AGENT_ID=<unique-agent-name>   (auto-detected from CODEX_THREAD_ID / CLAUDE_SESSION_ID / TMUX_PANE when unset)',
  ].join('\n'));
}

main().catch((error) => {
  console.error(error.message || error);
  process.exit(1);
});
