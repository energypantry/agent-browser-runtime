import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import assert from 'node:assert/strict';
import test from 'node:test';
import { buildBrokerApp } from '../src/server.js';

class MockExtensionBridge {
  constructor() {
    this.connected = true;
    this.handlers = new Set();
    this.nextTabId = 100;
    this.nextGroupId = 5000;
    this.tabs = new Map();
    this.calls = [];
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
      return { ok: true, action: method.slice(3) };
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
  const app = await buildBrokerApp({
    logger: false,
    leaseDbPath: join(workDir, 'leases.sqlite'),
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
});
