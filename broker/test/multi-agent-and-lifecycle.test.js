import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import assert from 'node:assert/strict';
import test from 'node:test';
import { buildBrokerApp } from '../src/server.js';
import { Store } from '../src/store.js';

class MockExtensionBridge {
  constructor() {
    this.connected = true;
    this.handlers = new Set();
    this.nextTabId = 100;
    this.nextGroupId = 5000;
    this.tabs = new Map();
    this.calls = [];
    this.delayByMethod = new Map();
  }

  onEvent(handler) {
    this.handlers.add(handler);
    return () => this.handlers.delete(handler);
  }

  async emit(method, params) {
    for (const handler of this.handlers) {
      await handler({ jsonrpc: '2.0', method, params });
    }
  }

  attach() {}

  async call(method, params = {}) {
    this.calls.push({ method, params });
    const extraDelayMs = this.delayByMethod.get(method) || 0;
    if (extraDelayMs > 0) {
      await new Promise((r) => setTimeout(r, extraDelayMs));
    }
    if (method === 'tabs.create') {
      await new Promise((r) => setTimeout(r, 15));
      const id = ++this.nextTabId;
      const groupId = params.groupId != null && Number(params.groupId) >= 0
        ? Number(params.groupId)
        : ++this.nextGroupId;
      const tab = {
        id,
        windowId: 1,
        title: params.groupTitle || 'Tab',
        url: params.url || 'about:blank',
        active: Boolean(params.active),
        status: 'complete',
        groupId,
      };
      this.tabs.set(id, tab);
      return { chromeGroupId: groupId, tab: { ...tab } };
    }
    if (method === 'tabs.navigate') {
      await new Promise((r) => setTimeout(r, 15));
      const id = Number(params.tabId);
      const existing = this.tabs.get(id);
      if (!existing) throw new Error(`No tab with given id ${id}.`);
      if (params.groupId != null && Number(params.groupId) >= 0) existing.groupId = Number(params.groupId);
      existing.url = params.url;
      existing.title = `Title:${params.url}`;
      if (params.active === true) existing.active = true;
      return { chromeGroupId: existing.groupId, tab: { ...existing } };
    }
    if (method === 'tabs.get') {
      const tab = this.tabs.get(Number(params.tabId));
      if (!tab) throw new Error(`No tab with id: ${params.tabId}`);
      return { tab: { ...tab } };
    }
    if (method === 'tabs.list') {
      return { tabs: Array.from(this.tabs.values()).map((t) => ({ ...t })) };
    }
    if (method === 'tabs.close') {
      this.tabs.delete(Number(params.tabId));
      return { ok: true, tabId: Number(params.tabId) };
    }
    if (method === 'group.closeTabs') {
      const explicit = (params.tabIds || []).map(Number);
      const inGroup = params.groupId != null
        ? Array.from(this.tabs.values()).filter((t) => t.groupId === Number(params.groupId)).map((t) => t.id)
        : [];
      const toClose = [...new Set([...explicit, ...inGroup])];
      for (const id of toClose) this.tabs.delete(id);
      return { ok: true, closedTabIds: toClose };
    }
    if (method === 'page.html') {
      const tab = this.tabs.get(Number(params.tabId));
      const url = tab?.url || '';
      return {
        html: `<html><head><title>Example Domain</title></head><body><h1>${url}</h1></body></html>`,
        tab: tab ? { ...tab } : null,
      };
    }
    if (method === 'screenshot.capture') {
      return { data: Buffer.from('fake-jpeg').toString('base64'), format: 'jpeg' };
    }
    if (method === 'session.probe') {
      const tab = this.tabs.get(Number(params.tabId));
      return {
        platform: params.platform || 'generic',
        connected: false,
        reason: 'no-auth-cookie',
        errorCode: 'NO_AUTH_COOKIE',
        currentUrl: tab?.url || '',
        title: tab?.title || '',
        cookieNames: [],
        authCookieNames: [],
      };
    }
    if (method.startsWith('humanize.')) {
      return { ok: true };
    }
    if (method.startsWith('ui.')) {
      if (params?.selector === '.missing-target') {
        const err = new Error(`UI target not found for ${params.selector}`);
        err.code = 'UI_TARGET_NOT_FOUND';
        err.details = {
          selector: params.selector,
          diagnostics: {
            url: this.tabs.get(Number(params.tabId))?.url || 'https://example.com',
            iframeCount: 1,
            shadowHostCount: 1,
            sampleControls: [{ tag: 'BUTTON', id: 'submit-btn', text: 'Submit' }],
          },
        };
        throw err;
      }
      return { ok: true, action: method.slice(3), timing: { queueWaitMs: 1, activateWaitMs: 2, actionMs: 5, totalMs: 8 } };
    }
    if (method === 'runtime.config') {
      return { config: { stealth: { mode: 'trusted-real-browser', enabled: false } } };
    }
    return { ok: true };
  }
}

async function createTestHarness(overrides = {}) {
  const workDir = await mkdtemp(join(tmpdir(), 'brs-test-'));
  const extension = new MockExtensionBridge();
  const store = overrides.store || new Store(join(workDir, 'leases.sqlite'));
  const app = await buildBrokerApp({
    logger: false,
    store,
    artifactsDir: join(workDir, 'artifacts'),
    extractorsDir: resolve(new URL('../../extractors', import.meta.url).pathname),
    extension,
    defaultHumanizeLevel: 'off',
    sweepIntervalMs: 0,
    ...overrides,
  });
  return {
    app,
    extension,
    store,
    cleanup: async () => {
      await app.close();
      await rm(workDir, { recursive: true, force: true });
    },
  };
}

test('multiple agents execute concurrently in isolated Chrome Tab Groups without cross-talk', async () => {
  const { app, extension, cleanup } = await createTestHarness();
  try {
    const agents = ['agent-alpha', 'agent-beta', 'agent-gamma'];
    const sessions = await Promise.all(agents.map(async (agentId, index) => {
      const leaseRes = await app.inject({
        method: 'POST',
        url: '/leases',
        payload: { agentId, taskId: `parallel-${index}`, url: `https://example.com/${agentId}/start` },
      });
      assert.equal(leaseRes.statusCode, 200);
      const lease = leaseRes.json();

      const openRes = await app.inject({
        method: 'POST',
        url: `/leases/${lease.id}/tabs`,
        payload: { url: `https://example.com/${agentId}/start` },
      });
      assert.equal(openRes.statusCode, 200);
      return openRes.json();
    }));

    const groupIds = new Set(sessions.map((s) => s.lease.chromeGroupId));
    const tabIds = new Set(sessions.map((s) => s.tab.id));
    assert.equal(groupIds.size, 3, 'each concurrent agent must own a distinct Chrome Tab Group');
    assert.equal(tabIds.size, 3, 'each concurrent agent must own a distinct tab');

    const navResults = await Promise.all(sessions.map(async (session, idx) => {
      const agentId = agents[idx];
      const res = await app.inject({
        method: 'POST',
        url: `/tabs/${session.tab.id}/fetch-page`,
        payload: { leaseId: session.lease.id, url: `https://example.com/${agentId}/step-2`, screenshot: true },
      });
      assert.equal(res.statusCode, 200);
      return res.json();
    }));

    for (let i = 0; i < agents.length; i += 1) {
      assert.equal(navResults[i].tab.url, `https://example.com/${agents[i]}/step-2`);
      assert.equal(navResults[i].tab.groupId, sessions[i].lease.chromeGroupId);
    }

    await Promise.all(agents.map((agentId) => app.inject({
      method: 'DELETE',
      url: `/agents/${agentId}/session`,
    })));
    assert.equal(extension.tabs.size, 0, 'all tabs must be closed once concurrent agents finish');
  } finally {
    await cleanup();
  }
});

test('same agent stays pinned to one Tab Group and reuses one tab across repeated commands', async () => {
  const { app, extension, cleanup } = await createTestHarness();
  try {
    const firstLease = (await app.inject({
      method: 'POST',
      url: '/leases',
      payload: { agentId: 'vovo', taskId: 'step-1', domain: 'example.com' },
    })).json();
    const firstOpen = (await app.inject({
      method: 'POST',
      url: `/leases/${firstLease.id}/tabs`,
      payload: { url: 'https://example.com/1' },
    })).json();
    assert.equal(firstOpen.reusedTab, false);

    // Second POST /leases and POST /leases/:id/tabs for the same agent must reuse the group & tab!
    const secondLease = (await app.inject({
      method: 'POST',
      url: '/leases',
      payload: { agentId: 'vovo', taskId: 'step-2', domain: 'example.com' },
    })).json();
    assert.equal(secondLease.id, firstLease.id, 'must reuse active lease for the same agent');
    assert.equal(secondLease.reusedLease, true);

    const secondOpen = (await app.inject({
      method: 'POST',
      url: `/leases/${secondLease.id}/tabs`,
      payload: { url: 'https://example.com/2' },
    })).json();
    assert.equal(secondOpen.reusedTab, true, 'must navigate and reuse primary tab instead of opening a 2nd tab');
    assert.equal(secondOpen.tab.id, firstOpen.tab.id);
    assert.equal(secondOpen.lease.chromeGroupId, firstOpen.lease.chromeGroupId);

    // Implicit fetch-page, extract (with new URL!), and session probe for the same agent must also reuse that tab!
    const fetched = (await app.inject({
      method: 'POST',
      url: '/jobs/fetch-page',
      payload: { agentId: 'vovo', url: 'https://example.com/3', screenshot: false },
    })).json();
    assert.equal(fetched.reusedLease, true);
    assert.equal(fetched.reusedTab, true);
    assert.equal(fetched.tab.id, firstOpen.tab.id);

    const extracted = (await app.inject({
      method: 'POST',
      url: '/jobs/extract',
      payload: { agentId: 'vovo', extractor: 'example.extract.js', url: 'https://example.com/4' },
    })).json();
    assert.equal(extracted.reusedTab, true);
    assert.equal(extracted.tab.id, firstOpen.tab.id);
    assert.equal(extracted.tab.url, 'https://example.com/4', 'extract reuse must navigate to the requested URL');

    const probed = (await app.inject({
      method: 'POST',
      url: '/sessions/probe',
      payload: { agentId: 'vovo', platform: 'generic', url: 'https://example.com/5', cooldown: false },
    })).json();
    assert.equal(probed.reusedTab, true);
    assert.equal(probed.tab.id, firstOpen.tab.id);
    assert.equal(extension.tabs.size, 1, 'only 1 real Chrome tab should exist across the entire workflow');
  } finally {
    await cleanup();
  }
});

test('popup child tabs are attached to the parent group, capped by maxTabs, and closed on lease release or idle expiry', async () => {
  const { app, extension, cleanup } = await createTestHarness({
    defaultLeaseIdleTtlMs: 60,
    defaultMaxTabsPerLease: 2,
  });
  try {
    const lease = (await app.inject({
      method: 'POST',
      url: '/leases',
      payload: { agentId: 'popup-agent', taskId: 'search' },
    })).json();
    const opened = (await app.inject({
      method: 'POST',
      url: `/leases/${lease.id}/tabs`,
      payload: { url: 'https://example.com/list' },
    })).json();
    const primaryId = opened.tab.id;
    const groupId = opened.lease.chromeGroupId;

    // Simulate two consecutive target="_blank" child popups from primaryId
    const popup1 = { id: 901, windowId: 1, openerTabId: primaryId, url: 'https://example.com/item-1', title: 'Item 1', groupId, status: 'complete' };
    extension.tabs.set(901, popup1);
    await extension.emit('extension.tabCreated', { tab: popup1, openerTabId: primaryId });

    const popup2 = { id: 902, windowId: 1, openerTabId: primaryId, url: 'https://example.com/item-2', title: 'Item 2', groupId, status: 'complete' };
    extension.tabs.set(902, popup2);
    await extension.emit('extension.tabCreated', { tab: popup2, openerTabId: primaryId });

    assert.equal(extension.tabs.has(primaryId), true, 'primary tab must stay open');
    assert.equal(extension.tabs.has(901), false, 'stale first popup must be auto-closed when maxTabs=2 is exceeded');
    assert.equal(extension.tabs.has(902), true, 'newest popup remains open within maxTabs=2');

    // Wait past idleTtlMs (60ms) without calling release -> background reaper must close all tabs!
    await new Promise((r) => setTimeout(r, 90));
    const swept = await app.sweepExpiredLeases('test');
    assert.ok(swept.expiredLeaseIds.includes(lease.id), 'idle lease must be automatically expired');
    assert.equal(extension.tabs.size, 0, 'all primary and popup tabs must be closed on idle expiration');
  } finally {
    await cleanup();
  }
});

test('extension avoids background focus-stealing in humanize and avoids document_idle executeScript hangs', async () => {
  const extensionSource = await readFile(new URL('../../extension/background.js', import.meta.url), 'utf8');

  const warmupBlock = extensionSource.slice(
    extensionSource.indexOf('async function humanizeWarmup'),
    extensionSource.indexOf('async function humanizePause'),
  );
  assert.doesNotMatch(warmupBlock, /chrome\.tabs\.update\(tabId,\s*\{\s*active:\s*true\s*\}\)/, 'humanizeWarmup/Scroll must not steal active tab focus');
  assert.match(extensionSource, /function withTabLock\(/, 'extension must serialize same-tab actions');
  assert.match(extensionSource, /function withForegroundTab\(/, 'extension must coordinate short foreground bursts');
  assert.match(extensionSource, /ensureAnchorBeforeClosing/, 'extension must keep an anchor tab before closing last window tab');
  assert.match(extensionSource, /injectImmediately:\s*true/, 'uploadFile executeScript must not block on document_idle');
  assert.match(extensionSource, /function isTransientFrameError\(/, 'extension must detect transient frame errors');
  assert.match(extensionSource, /function isRestrictedOrErrorTabUrl\(/, 'extension must skip restricted or error pages during humanize');
  assert.match(extensionSource, /el\.shadowRoot/, 'resolveUiTarget must traverse open shadowRoot trees');
  assert.match(extensionSource, /contentDocument/, 'resolveUiTarget must traverse accessible same-origin iframes');
});

test('validates numeric tabId strictly across tab and UI routes', async () => {
  const { app, extension, cleanup } = await createTestHarness();
  try {
    const checks = [
      { method: 'POST', url: '/tabs/--lease-id/screenshot', payload: {} },
      { method: 'POST', url: '/tabs/abc/navigate', payload: { url: 'https://example.com' } },
      { method: 'POST', url: '/tabs/0/fetch-page', payload: { url: 'https://example.com' } },
      { method: 'POST', url: '/tabs/-5/html', payload: {} },
      { method: 'DELETE', url: '/tabs/not-a-number' },
      { method: 'POST', url: '/tabs/--lease-id/ui/click', payload: { selector: 'button' } },
    ];
    for (const check of checks) {
      const res = await app.inject({
        method: check.method,
        url: check.url,
        ...(check.payload ? { payload: check.payload } : {}),
      });
      assert.equal(res.statusCode, 400, `${check.method} ${check.url} must reject non-numeric tabId with 400`);
      const body = res.json();
      assert.equal(body.error, 'INVALID_TAB_ID');
    }
    assert.equal(extension.calls.length, 0, 'invalid tabId requests must fail before invoking extension RPC');
  } finally {
    await cleanup();
  }
});

test('records diagnostics for 422 UI_TARGET_NOT_FOUND, slow RPCs, and supports diagnostics cleanup', async () => {
  const { app, extension, store, cleanup } = await createTestHarness({
    slowRpcThresholdMs: 25,
    defaultLeaseIdleTtlMs: 50,
  });
  try {
    extension.delayByMethod.set('tabs.navigate', 40);

    const leaseRes = await app.inject({
      method: 'POST',
      url: '/leases',
      payload: { agentId: 'diag-agent', taskId: 'diag', domain: 'example.com', idleTtlMs: 50 },
    });
    assert.equal(leaseRes.statusCode, 200);
    const lease = leaseRes.json();

    const tabRes = await app.inject({
      method: 'POST',
      url: `/leases/${lease.id}/tabs`,
      payload: { url: 'https://example.com/app' },
    });
    assert.equal(tabRes.statusCode, 200);
    const tabId = tabRes.json().tab.id;

    // Trigger a slow RPC
    const navRes = await app.inject({
      method: 'POST',
      url: `/tabs/${tabId}/navigate`,
      payload: { url: 'https://example.com/slow' },
    });
    assert.equal(navRes.statusCode, 200);

    // Trigger 422 UI_TARGET_NOT_FOUND with structured details
    const clickRes = await app.inject({
      method: 'POST',
      url: `/tabs/${tabId}/ui/click`,
      payload: { selector: '.missing-target' },
    });
    assert.equal(clickRes.statusCode, 422);
    const clickBody = clickRes.json();
    assert.equal(clickBody.error, 'UI_TARGET_NOT_FOUND');
    assert.ok(Array.isArray(clickBody.details?.diagnostics?.sampleControls), '422 response must surface sampleControls diagnostics');

    // Trigger idle expiry telemetry
    await new Promise((r) => setTimeout(r, 75));
    await app.sweepExpiredLeases('test-diag');

    const diagRes = await app.inject({ method: 'GET', url: '/diagnostics?days=7&eventsLimit=20' });
    assert.equal(diagRes.statusCode, 200);
    const diag = diagRes.json();
    assert.equal(diag.ok, true);

    const byKind = new Map(diag.summary.eventsByKind.map((row) => [row.kind, row.count]));
    assert.ok((byKind.get('rpc_slow') || 0) >= 1, 'diagnostics must capture slow RPCs');
    assert.ok((byKind.get('rpc_error') || 0) >= 1, 'diagnostics must capture RPC errors');
    assert.ok((byKind.get('lease_idle_expired') || 0) >= 1, 'diagnostics must capture idle expirations');

    // Insert an old historical event (45 days old) and verify dry-run + actual cleanup
    store.addRuntimeEvent({
      id: 'evt_old_1',
      createdAt: new Date(Date.now() - 45 * 24 * 60 * 60 * 1000).toISOString(),
      kind: 'rpc_error',
      level: 'error',
      message: 'Historical error',
    });
    const dryRes = await app.inject({
      method: 'POST',
      url: '/diagnostics/cleanup',
      payload: { olderThanDays: 30, dryRun: true },
    });
    assert.equal(dryRes.statusCode, 200);
    assert.equal(dryRes.json().candidates, 1);
    assert.equal(dryRes.json().deleted, 0);

    const cleanRes = await app.inject({
      method: 'POST',
      url: '/diagnostics/cleanup',
      payload: { olderThanDays: 30, dryRun: false },
    });
    assert.equal(cleanRes.statusCode, 200);
    assert.equal(cleanRes.json().deleted, 1);
  } finally {
    await cleanup();
  }
});
