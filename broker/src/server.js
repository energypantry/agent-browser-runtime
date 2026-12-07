import { mkdir, writeFile, stat, readFile, unlink } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import Fastify from 'fastify';
import websocket from '@fastify/websocket';
import { Store } from './store.js';
import { ExtensionRpc } from './extension-rpc.js';

const GENERIC_AGENT_IDS = new Set(['', 'agent', 'unknown-agent', 'cli']);

export async function buildBrokerApp(options = {}) {
  const cdpEndpoint = options.cdpEndpoint || process.env.CDP_ENDPOINT || 'http://chrome-runtime:19222';
  const novncUrl = options.novncUrl !== undefined ? options.novncUrl : (process.env.NOVNC_URL || null);
  const leaseDbPath = options.leaseDbPath || process.env.LEASE_DB_PATH || '/data/leases.sqlite';
  const artifactsDir = options.artifactsDir || process.env.ARTIFACTS_DIR || '/artifacts';
  const extractorsDir = options.extractorsDir || process.env.EXTRACTORS_DIR || '/extractors';
  const defaultHumanizeLevel = String(options.defaultHumanizeLevel || process.env.BOT_HUMANIZE_LEVEL || 'standard').trim().toLowerCase();
  const bodyLimit = Number(options.bodyLimit || process.env.BROKER_BODY_LIMIT_BYTES || 16 * 1024 * 1024);
  const defaultLeaseTtlMs = readPositiveNumber(options.defaultLeaseTtlMs ?? process.env.BRS_LEASE_TTL_MS, 30 * 60 * 1000);
  const defaultLeaseIdleTtlMs = readNonNegativeNumber(options.defaultLeaseIdleTtlMs ?? process.env.BRS_LEASE_IDLE_TTL_MS, 3 * 60 * 1000);
  const defaultHandoffIdleTtlMs = readNonNegativeNumber(options.defaultHandoffIdleTtlMs ?? process.env.BRS_HANDOFF_IDLE_TTL_MS, 15 * 60 * 1000);
  const defaultMaxTabsPerLease = readPositiveNumber(options.defaultMaxTabsPerLease ?? process.env.BRS_MAX_TABS_PER_LEASE, 2);
  const sweepIntervalMs = readNonNegativeNumber(options.sweepIntervalMs ?? process.env.BRS_LEASE_SWEEP_INTERVAL_MS, 15000);
  const slowRpcThresholdMs = readPositiveNumber(options.slowRpcThresholdMs ?? process.env.BRS_SLOW_RPC_MS, 5000);

  const app = Fastify({ logger: options.logger ?? true, bodyLimit });
  await app.register(websocket);

  const store = options.store || new Store(leaseDbPath);
  const extension = options.extension || new ExtensionRpc(app.log);
  const platformLastActionAt = new Map();
  const leaseLocks = new Map();
  const agentLocks = new Map();
  let sweepInFlight = null;

  function recordEvent(event) {
    try {
      store.addRuntimeEvent({
        id: `evt_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
        createdAt: new Date().toISOString(),
        ...event,
      });
    } catch (err) {
      app.log.warn({ err, kind: event?.kind }, 'failed to persist runtime event');
    }
  }

  async function callExtension(method, params = {}, callOptions = {}, ctx = {}) {
    const startedAt = Date.now();
    const tabId = params?.tabId != null && Number.isFinite(Number(params.tabId)) ? Number(params.tabId) : (ctx.tabId ?? null);
    const trackedTab = tabId != null ? (() => { try { return store.getTab(tabId); } catch { return null; } })() : null;
    const leaseId = ctx.leaseId || trackedTab?.leaseId || null;
    const lease = leaseId ? (() => { try { return store.getLease(leaseId); } catch { return null; } })() : null;

    try {
      const result = await extension.call(method, params, callOptions);
      const durationMs = Date.now() - startedAt;
      if (durationMs >= slowRpcThresholdMs) {
        recordEvent({
          kind: 'rpc_slow',
          level: 'warn',
          route: ctx.route || null,
          rpcMethod: method,
          message: `Slow extension RPC (${durationMs}ms)`,
          agentId: ctx.agentId || lease?.agentId || null,
          leaseId,
          tabId,
          domain: ctx.domain || lease?.domain || inferDomain(params?.url || trackedTab?.url) || null,
          durationMs,
          meta: result?.timing ? { timing: result.timing } : null,
        });
      }
      return result;
    } catch (error) {
      const durationMs = Date.now() - startedAt;
      if (!ctx.ignoreError) {
        recordEvent({
          kind: 'rpc_error',
          level: 'error',
          route: ctx.route || null,
          rpcMethod: method,
          errorCode: error?.code != null ? String(error.code) : 'EXTENSION_RPC_ERROR',
          message: error?.message || String(error),
          agentId: ctx.agentId || lease?.agentId || null,
          leaseId,
          tabId,
          domain: ctx.domain || lease?.domain || inferDomain(params?.url || trackedTab?.url) || null,
          durationMs,
          meta: error?.details ? { details: error.details } : null,
        });
      }
      throw error;
    }
  }

  function requireTabId(request, reply) {
    const raw = request.params?.tabId;
    const text = String(raw ?? '').trim();
    const tabId = /^\d+$/.test(text) ? Number(text) : NaN;
    if (!Number.isSafeInteger(tabId) || tabId <= 0) {
      const route = request.routeOptions?.url || request.url?.split('?')[0] || null;
      recordEvent({
        kind: 'route_error',
        level: 'warn',
        route,
        errorCode: 'INVALID_TAB_ID',
        message: `Invalid tabId: ${text.slice(0, 64)}`,
      });
      reply.code(400).send({ ok: false, error: 'INVALID_TAB_ID', received: text });
      return null;
    }
    return tabId;
  }

  app.setErrorHandler((error, request, reply) => {
    const route = request.routeOptions?.url || request.url?.split('?')[0] || null;
    const statusCode = Number(error?.statusCode) || (error?.code === 'UI_TARGET_NOT_FOUND' ? 422 : 500);
    const errorCode = error?.code != null ? String(error.code) : 'INTERNAL_ERROR';
    const rawTabId = request.params?.tabId;
    const tabId = rawTabId != null && /^\d+$/.test(String(rawTabId)) ? Number(rawTabId) : null;
    const tracked = tabId != null ? (() => { try { return store.getTab(tabId); } catch { return null; } })() : null;
    const leaseId = request.body?.leaseId || tracked?.leaseId || null;
    const lease = leaseId ? (() => { try { return store.getLease(leaseId); } catch { return null; } })() : null;

    if (errorCode !== 'EXTENSION_RPC_ERROR' && errorCode !== 'EXTENSION_RPC_TIMEOUT' && errorCode !== 'UI_TARGET_NOT_FOUND') {
      recordEvent({
        kind: 'route_error',
        level: statusCode >= 500 ? 'error' : 'warn',
        route,
        errorCode,
        message: error?.message || String(error),
        agentId: request.body?.agentId || lease?.agentId || null,
        leaseId,
        tabId,
        domain: lease?.domain || inferDomain(request.body?.url || tracked?.url) || null,
        meta: error?.details ? { details: error.details } : null,
      });
    }
    app.log.error({ err: error, route, statusCode, errorCode }, error?.message || 'request error');
    return reply.code(statusCode).send({
      ok: false,
      statusCode,
      error: errorCode,
      code: errorCode,
      message: error?.message || String(error),
      ...(error?.details ? { details: error.details } : {}),
    });
  });

  function withKeyedLock(map, key, fn) {
    const lockKey = String(key || '__default__');
    const prev = map.get(lockKey) || Promise.resolve();
    const run = prev.catch(() => {}).then(fn);
    const tracked = run.finally(() => {
      if (map.get(lockKey) === tracked) map.delete(lockKey);
    });
    map.set(lockKey, tracked);
    return run;
  }

  const withLeaseLock = (leaseId, fn) => withKeyedLock(leaseLocks, leaseId, fn);
  const withAgentLock = (agentId, fn) => withKeyedLock(agentLocks, agentId, fn);

  extension.onEvent?.(async (msg) => {
    if (msg.method === 'extension.connected') {
      setTimeout(() => {
        sweepExpiredLeases('extension-connected').catch((err) => app.log.warn({ err }, 'initial lease sweep failed'));
      }, 300).unref?.();
      return;
    }
    if (msg.method === 'extension.tabCreated') {
      const tab = msg.params?.tab;
      const openerTabId = msg.params?.openerTabId != null ? Number(msg.params.openerTabId) : null;
      if (!tab?.id) return;
      const parentTracked = openerTabId != null ? store.getTab(openerTabId) : null;
      const lease = (parentTracked?.leaseId ? store.getLease(parentTracked.leaseId) : null)
        || (tab.groupId != null && tab.groupId >= 0 ? store.findActiveLeaseByChromeGroupId(tab.groupId) : null);
      if (!lease || lease.status !== 'allocated') return;
      const existingTab = store.getTab(tab.id);
      if (!existingTab || existingTab.status === 'closed') {
        store.addTab({
          id: Number(tab.id),
          leaseId: lease.id,
          url: tab.url || null,
          title: tab.title || null,
          status: 'open',
          openerTabId,
          isPrimary: false,
          createdAt: new Date().toISOString(),
        });
      }
      store.touchLease(lease.id, { ttlMs: defaultLeaseTtlMs });
      await enforceLeaseMaxTabs(lease, Number(tab.id));
      return;
    }
    if (msg.method === 'extension.tabUpdated') {
      const tab = msg.params?.tab;
      if (!tab?.id) return;
      const tracked = store.getTab(Number(tab.id));
      if (tracked && tracked.status !== 'closed') {
        store.updateTab(Number(tab.id), {
          url: tab.url || tracked.url || null,
          title: tab.title || tracked.title || null,
          status: 'open',
        });
      }
      return;
    }
    if (msg.method === 'extension.tabRemoved') {
      const tabId = Number(msg.params?.tabId);
      if (!Number.isFinite(tabId)) return;
      const tracked = store.getTab(tabId);
      if (tracked && tracked.status !== 'closed') store.closeTab(tabId);
    }
  });

  const sweepTimer = sweepIntervalMs > 0
    ? setInterval(() => {
      sweepExpiredLeases('interval').catch((error) => app.log.warn({ error }, 'periodic lease sweep failed'));
    }, sweepIntervalMs)
    : null;
  sweepTimer?.unref?.();

  app.addHook('onClose', async () => {
    if (sweepTimer) clearInterval(sweepTimer);
  });

  app.get('/extension', { websocket: true }, (socket) => {
    app.log.info('Chrome companion extension connected');
    extension.attach(socket);
  });

  app.get('/health', async () => ({
    ok: true,
    cdpEndpoint,
    extensionConnected: extension.connected,
  }));

  app.get('/status', async () => {
    await sweepExpiredLeases('status').catch(() => {});
    return {
      ...(await runtimeStatus()),
    };
  });

  app.get('/diagnostics', async (request) => {
    const windowDays = readPositiveNumber(request.query?.days, 7);
    const limit = readPositiveNumber(request.query?.limit, 15);
    const eventsLimit = readPositiveNumber(request.query?.eventsLimit, 25);
    const since = new Date(Date.now() - windowDays * 24 * 60 * 60 * 1000).toISOString();
    return {
      ok: true,
      windowDays,
      since,
      summary: store.diagnosticsSummary({ sinceIso: since, limit }),
      recentEvents: store.listRuntimeEvents({
        sinceIso: since,
        kind: request.query?.kind || null,
        level: request.query?.level || null,
        limit: eventsLimit,
      }),
    };
  });

  app.post('/diagnostics/cleanup', async (request) => {
    const body = request.body || {};
    const olderThanDays = readPositiveNumber(body.olderThanDays, 30);
    const before = new Date(Date.now() - olderThanDays * 24 * 60 * 60 * 1000).toISOString();
    const dryRun = body.dryRun !== false;
    if (dryRun) {
      const allOlder = store.listRuntimeEvents({ limit: 500 }).filter((evt) => evt.createdAt < before);
      return { ok: true, dryRun: true, before, candidates: allOlder.length, deleted: 0 };
    }
    const result = store.cleanupRuntimeEvents({ beforeIso: before });
    return { ok: true, dryRun: false, before, deleted: result.deleted };
  });

  app.get('/tab-audit', async () => ({
    ok: true,
    ...(await tabOwnershipAudit()),
  }));

  app.post('/tab-audit/reconcile', async (request, reply) => {
    const audit = await tabOwnershipAudit();
    if (!audit.ok) {
      return reply.code(503).send({ ok: false, error: audit.error || 'TAB_AUDIT_FAILED', audit });
    }
    for (const tab of audit.trackedMissingTabs || []) store.closeTab(tab.id);
    const sweep = await sweepExpiredLeases('reconcile');
    return {
      ok: true,
      closedMissingTrackedTabs: (audit.trackedMissingTabs || []).map((tab) => tab.id),
      expiredLeases: sweep.expiredLeaseIds,
      audit,
    };
  });

  app.get('/artifacts', async (request) => ({
    artifacts: store.listArtifacts({
      leaseId: request.query?.leaseId || null,
      kind: request.query?.kind || null,
      before: request.query?.before || null,
      limit: readPositiveNumber(request.query?.limit, 300),
    }),
  }));

  app.get('/artifacts/:id', async (request, reply) => {
    const artifact = store.getArtifact(request.params.id);
    if (!artifact) return reply.code(404).send({ ok: false, error: 'ARTIFACT_NOT_FOUND' });
    return artifact;
  });

  app.get('/artifacts/:id/download', async (request, reply) => {
    const artifact = store.getArtifact(request.params.id);
    if (!artifact) return reply.code(404).send({ ok: false, error: 'ARTIFACT_NOT_FOUND' });
    const localPath = safeArtifactPath(artifact.path);
    const data = await readFile(localPath);
    reply.header('content-type', artifact.mimeType || 'application/octet-stream');
    reply.header('content-disposition', `attachment; filename="${basename(localPath)}"`);
    return reply.send(data);
  });

  app.delete('/artifacts/:id', async (request, reply) => {
    const artifact = store.getArtifact(request.params.id);
    if (!artifact) return reply.code(404).send({ ok: false, error: 'ARTIFACT_NOT_FOUND' });
    await unlink(safeArtifactPath(artifact.path)).catch((error) => app.log.warn({ error, artifactId: artifact.id }, 'artifact file delete failed'));
    store.deleteArtifact(artifact.id);
    return { ok: true, deleted: artifact.id };
  });

  app.post('/artifacts/cleanup', async (request) => {
    const body = request.body || {};
    const olderThanDays = readPositiveNumber(body.olderThanDays, 7);
    const before = new Date(Date.now() - olderThanDays * 24 * 60 * 60 * 1000).toISOString();
    const dryRun = body.dryRun !== false;
    const candidates = store.listArtifacts({ before, limit: readPositiveNumber(body.limit, 1000) });
    let bytes = 0;
    const deleted = [];
    for (const artifact of candidates) {
      bytes += Number(artifact.bytes || 0);
      if (!dryRun) {
        await unlink(safeArtifactPath(artifact.path)).catch((error) => app.log.warn({ error, artifactId: artifact.id }, 'artifact cleanup file delete failed'));
        store.deleteArtifact(artifact.id);
        deleted.push(artifact.id);
      }
    }
    return { ok: true, dryRun, before, candidates: candidates.length, bytes, deleted };
  });

  app.get('/jobs', async (request) => ({ jobs: store.listJobs({ status: request.query?.status || null, limit: readPositiveNumber(request.query?.limit, 100) }) }));

  app.get('/jobs/:id', async (request, reply) => {
    const job = store.getJob(request.params.id);
    if (!job) return reply.code(404).send({ ok: false, error: 'JOB_NOT_FOUND' });
    return { ...job, logs: store.listJobLogs(job.id), artifacts: store.listArtifacts({ leaseId: job.leaseId, limit: 100 }) };
  });

  app.get('/agents/:agentId/session', async (request) => {
    const agentId = String(request.params.agentId || '').trim();
    const lease = agentId ? store.findActiveLeaseByAgent(agentId) : null;
    if (!lease) return { ok: true, agentId, lease: null, primaryTab: null, tabs: [] };
    if (isLeaseExpired(lease)) {
      await closeLeaseResources(lease, { closeTabs: true, status: 'expired' });
      return { ok: true, agentId, lease: null, primaryTab: null, tabs: [] };
    }
    const openTabs = await reconcileLeaseTabs(lease);
    const refreshed = store.getLease(lease.id);
    return {
      ok: true,
      agentId,
      lease: refreshed,
      primaryTab: openTabs[0] || null,
      tabs: openTabs,
    };
  });

  app.delete('/agents/:agentId/session', async (request) => {
    const agentId = String(request.params.agentId || '').trim();
    const closeTabs = request.query?.closeTabs !== 'false';
    const active = store.listLeases({ activeOnly: true, agentId });
    const releasedLeases = [];
    const closedTabs = [];
    for (const lease of active) {
      const closed = await closeLeaseResources(lease, { closeTabs, status: 'released' });
      releasedLeases.push(lease.id);
      closedTabs.push(...closed);
    }
    return { ok: true, agentId, releasedLeases, closedTabs };
  });

  app.post('/leases/cleanup', async (request) => {
    const body = request.body || {};
    const dryRun = Boolean(body.dryRun);
    const agentId = body.agentId ? String(body.agentId) : null;
    const releaseAll = Boolean(body.all);
    const idleMsOverride = body.idleMs != null ? readNonNegativeNumber(body.idleMs, null) : null;
    const closeTabs = body.closeTabs !== false;

    const candidates = store.listLeases({ activeOnly: true, agentId });
    const nowMs = Date.now();
    const matched = [];
    const closedTabs = [];

    for (const lease of candidates) {
      const expired = isLeaseExpired(lease, nowMs, idleMsOverride);
      if (!releaseAll && !agentId && !expired) continue;
      if (agentId && !releaseAll && body.onlyExpired && !expired) continue;
      matched.push(lease.id);
      if (!dryRun) {
        const status = expired && !releaseAll && !agentId ? 'expired' : 'released';
        const closed = await closeLeaseResources(lease, { closeTabs, status });
        closedTabs.push(...closed);
      }
    }
    return { ok: true, dryRun, matchedLeases: matched, closedTabs };
  });

  app.post('/leases', async (request) => {
    const body = request.body || {};
    const agentId = String(body.agentId || 'unknown-agent').trim() || 'unknown-agent';
    return withAgentLock(agentId, async () => {
      const mode = String(body.mode || 'shared-context-tab-group');
      const shouldReuse = !body.id && isStickyAgentId(agentId, body) && mode === 'shared-context-tab-group';

      if (shouldReuse) {
        const existing = store.findActiveLeaseByAgent(agentId, { mode });
        if (existing) {
          if (isLeaseExpired(existing)) {
            await closeLeaseResources(existing, { closeTabs: true, status: 'expired' });
          } else {
            const openTabs = await reconcileLeaseTabs(existing);
            const ttlMs = readPositiveNumber(body.ttlMs, defaultLeaseTtlMs);
            const nowMs = Date.now();
            const patch = {
              lastActiveAt: new Date(nowMs).toISOString(),
              expiresAt: new Date(nowMs + ttlMs).toISOString(),
            };
            if (body.domain) patch.domain = String(body.domain);
            if (body.taskId) patch.taskId = String(body.taskId);
            if (body.title) patch.title = compactTitle(body.title);
            if (body.idleTtlMs != null) patch.idleTtlMs = readNonNegativeNumber(body.idleTtlMs, defaultIdleTtlForBody(body));
            if (body.maxTabs != null) patch.maxTabs = readPositiveNumber(body.maxTabs, defaultMaxTabsPerLease);
            const updated = store.updateLease(existing.id, patch);
            if (body.title && updated.chromeGroupId != null && extension.connected) {
              await extension.call('group.update', { chromeGroupId: updated.chromeGroupId, title: updated.title, color: updated.color }).catch(() => {});
            }
            return { ...updated, tabs: openTabs, reusedLease: true };
          }
        }
      }

      const now = Date.now();
      const domain = body.domain ? String(body.domain) : inferDomain(body.url);
      const id = body.id ? sanitizeId(String(body.id)) : `lease_${now}_${Math.random().toString(36).slice(2, 8)}`;
      const ttlMs = readPositiveNumber(body.ttlMs, defaultLeaseTtlMs);
      const idleTtlMs = resolveIdleTtlMs(body);
      const maxTabs = readPositiveNumber(body.maxTabs, defaultMaxTabsPerLease);
      const stickyNamed = !GENERIC_AGENT_IDS.has(agentId.toLowerCase());
      const defaultTitle = stickyNamed
        ? compactTitle(agentId)
        : compactTitle([agentId, body.taskId || id, domain].filter(Boolean).join(' / '));
      const title = body.title ? compactTitle(body.title) : defaultTitle;
      const lease = store.createLease({
        id,
        agentId,
        taskId: String(body.taskId || id),
        domain,
        mode,
        chromeGroupId: null,
        title,
        color: body.color || colorFor(stickyNamed ? agentId : id),
        status: 'allocated',
        createdAt: new Date(now).toISOString(),
        expiresAt: new Date(now + ttlMs).toISOString(),
        lastActiveAt: new Date(now).toISOString(),
        idleTtlMs,
        maxTabs,
      });
      return { ...lease, tabs: [], reusedLease: false };
    });
  });

  app.get('/leases', async (request) => {
    const activeOnly = request.query?.activeOnly === 'true' || request.query?.active === 'true';
    const agentId = request.query?.agentId || null;
    return store.listLeases({ activeOnly, agentId }).map((lease) => ({
      ...lease,
      tabs: store.listTabs(lease.id),
    }));
  });

  app.delete('/leases/:id', async (request, reply) => {
    const lease = requireLease(request.params.id, reply);
    if (!lease) return reply;
    const closeTabs = request.query?.closeTabs !== 'false';
    const closedTabs = await closeLeaseResources(lease, { closeTabs, status: 'released' });
    return { ok: true, released: lease.id, closedTabs };
  });

  app.post('/leases/:id/tabs', async (request, reply) => {
    const lease = requireLease(request.params.id, reply);
    if (!lease) return reply;
    const body = request.body || {};
    return openOrReuseLeaseTab(lease.id, body);
  });

  app.post('/tabs/:tabId/navigate', async (request, reply) => {
    const tabId = requireTabId(request, reply);
    if (tabId == null) return reply;
    const body = request.body || {};
    if (!body.url) return reply.code(400).send({ ok: false, error: 'url is required' });
    const trackedTab = store.getTab(tabId);
    const lease = trackedTab?.leaseId ? store.getLease(trackedTab.leaseId) : null;
    const result = await callExtension('tabs.navigate', {
      tabId,
      url: String(body.url),
      groupId: lease?.chromeGroupId ?? undefined,
      groupTitle: lease?.title ?? undefined,
      groupColor: lease?.color ?? undefined,
      active: Boolean(body.active),
      waitUntilCompleteMs: readPositiveNumber(body.waitUntilCompleteMs, 15000),
    }, { timeoutMs: readPositiveNumber(body.timeoutMs, 45000) }, { route: '/tabs/:tabId/navigate', leaseId: lease?.id });
    if (lease && result.chromeGroupId != null && result.chromeGroupId >= 0 && result.chromeGroupId !== lease.chromeGroupId) {
      store.updateLeaseGroup(lease.id, result.chromeGroupId);
    }
    store.updateTab(tabId, { url: result.tab?.url || String(body.url), title: result.tab?.title || null, status: 'open' });
    if (lease) store.touchLease(lease.id, { ttlMs: defaultLeaseTtlMs });
    await humanizeTab(tabId, body, 'navigate');
    return result;
  });

  app.post('/tabs/:tabId/fetch-page', async (request, reply) => {
    const tabId = requireTabId(request, reply);
    if (tabId == null) return reply;
    const body = request.body || {};
    if (!body.url) return reply.code(400).send({ ok: false, error: 'url is required' });

    const trackedTab = store.getTab(tabId);
    if (!trackedTab || trackedTab.status === 'closed') return reply.code(404).send({ ok: false, error: 'TAB_NOT_FOUND' });
    if (body.leaseId && trackedTab.leaseId !== body.leaseId) {
      return reply.code(409).send({ ok: false, error: 'TAB_LEASE_MISMATCH', tabLeaseId: trackedTab.leaseId, leaseId: body.leaseId });
    }

    const lease = store.getLease(trackedTab.leaseId);
    const result = await callExtension('tabs.navigate', {
      tabId,
      url: String(body.url),
      groupId: lease?.chromeGroupId ?? undefined,
      groupTitle: lease?.title ?? undefined,
      groupColor: lease?.color ?? undefined,
      active: Boolean(body.active),
      waitUntilCompleteMs: readPositiveNumber(body.waitUntilCompleteMs, 15000),
    }, { timeoutMs: readPositiveNumber(body.timeoutMs, 60000) }, { route: '/tabs/:tabId/fetch-page', leaseId: lease?.id });
    if (lease && result.chromeGroupId != null && result.chromeGroupId >= 0 && result.chromeGroupId !== lease.chromeGroupId) {
      store.updateLeaseGroup(lease.id, result.chromeGroupId);
    }
    store.updateTab(tabId, { url: result.tab?.url || String(body.url), title: result.tab?.title || null, status: 'open' });
    if (lease) store.touchLease(lease.id, { ttlMs: defaultLeaseTtlMs });

    await humanizeTab(tabId, body, 'navigate');
    const htmlResult = await callExtension('page.html', { tabId }, { timeoutMs: readPositiveNumber(body.htmlTimeoutMs, 30000) }, { route: '/tabs/:tabId/fetch-page', leaseId: lease?.id });
    const artifacts = [await writeArtifact({ leaseId: trackedTab.leaseId, tabId, kind: 'html', ext: 'html', mimeType: 'text/html', data: htmlResult.html || '' })];
    if (body.screenshot !== false) {
      await humanizeTab(tabId, body, 'before-screenshot');
      const shot = await callExtension('screenshot.capture', {
        tabId,
        fullPage: Boolean(body.fullPage),
        format: body.format || 'jpeg',
        quality: readPositiveNumber(body.quality, 80),
      }, { timeoutMs: readPositiveNumber(body.screenshotTimeoutMs, 45000) }, { route: '/tabs/:tabId/fetch-page', leaseId: lease?.id });
      artifacts.push(await writeArtifact({ leaseId: trackedTab.leaseId, tabId, kind: 'screenshot', ext: shot.format === 'png' ? 'png' : 'jpg', mimeType: shot.format === 'png' ? 'image/png' : 'image/jpeg', base64: shot.data }));
    }
    return { lease: store.getLease(trackedTab.leaseId), tab: result.tab, artifacts, reusedTab: true };
  });

  app.post('/tabs/:tabId/html', async (request, reply) => {
    const tabId = requireTabId(request, reply);
    if (tabId == null) return reply;
    const body = request.body || {};
    const tracked = store.getTab(tabId);
    const leaseId = body.leaseId || tracked?.leaseId || null;
    if (leaseId) store.touchLease(leaseId, { ttlMs: defaultLeaseTtlMs });
    await humanizeTab(tabId, body, 'before-html');
    const result = await callExtension('page.html', { tabId }, { timeoutMs: readPositiveNumber(body.timeoutMs, 30000) }, { route: '/tabs/:tabId/html', leaseId });
    return writeArtifact({ leaseId, tabId, kind: 'html', ext: 'html', mimeType: 'text/html', data: result.html || '' });
  });

  app.post('/tabs/:tabId/screenshot', async (request, reply) => {
    const tabId = requireTabId(request, reply);
    if (tabId == null) return reply;
    const body = request.body || {};
    const tracked = store.getTab(tabId);
    const leaseId = body.leaseId || tracked?.leaseId || null;
    if (leaseId) store.touchLease(leaseId, { ttlMs: defaultLeaseTtlMs });
    await humanizeTab(tabId, body, 'before-screenshot');
    const result = await callExtension('screenshot.capture', {
      tabId,
      fullPage: Boolean(body.fullPage),
      format: body.format || 'jpeg',
      quality: readPositiveNumber(body.quality, 80),
    }, { timeoutMs: readPositiveNumber(body.timeoutMs, 45000) }, { route: '/tabs/:tabId/screenshot', leaseId });
    const ext = result.format === 'png' ? 'png' : 'jpg';
    return writeArtifact({ leaseId, tabId, kind: 'screenshot', ext, mimeType: `image/${ext === 'jpg' ? 'jpeg' : 'png'}`, base64: result.data });
  });

  app.delete('/tabs/:tabId', async (request, reply) => {
    const tabId = requireTabId(request, reply);
    if (tabId == null) return reply;
    const trackedTab = (() => {
      try { return store.getTab(tabId); } catch (_) { return null; }
    })();
    const actual = await callExtension('tabs.get', { tabId }, {}, { route: '/tabs/:tabId', ignoreError: true }).catch(() => null);
    if ((!trackedTab || trackedTab.status === 'closed') && !actual?.tab) return reply.code(404).send({ ok: false, error: 'TAB_NOT_FOUND' });
    await callExtension('tabs.close', { tabId }, {}, { route: '/tabs/:tabId', leaseId: trackedTab?.leaseId });
    if (trackedTab && trackedTab.status !== 'closed') store.closeTab(tabId);
    if (trackedTab?.leaseId) store.touchLease(trackedTab.leaseId, { ttlMs: defaultLeaseTtlMs });
    return { ok: true, closedTab: tabId, leaseId: trackedTab?.leaseId || null, tracked: Boolean(trackedTab && trackedTab.status !== 'closed') };
  });

  async function handleUiRoute(request, reply, action, routePath) {
    const tabId = requireTabId(request, reply);
    if (tabId == null) return reply;
    return runUiAction(tabId, action, request.body || {}, routePath);
  }

  app.post('/tabs/:tabId/ui/move', (req, reply) => handleUiRoute(req, reply, 'move', '/tabs/:tabId/ui/move'));
  app.post('/tabs/:tabId/ui/click', (req, reply) => handleUiRoute(req, reply, 'click', '/tabs/:tabId/ui/click'));
  app.post('/tabs/:tabId/ui/type', (req, reply) => handleUiRoute(req, reply, 'type', '/tabs/:tabId/ui/type'));
  app.post('/tabs/:tabId/ui/press', (req, reply) => handleUiRoute(req, reply, 'press', '/tabs/:tabId/ui/press'));
  app.post('/tabs/:tabId/ui/scroll', (req, reply) => handleUiRoute(req, reply, 'scroll', '/tabs/:tabId/ui/scroll'));
  app.post('/tabs/:tabId/ui/wait-for', (req, reply) => handleUiRoute(req, reply, 'waitFor', '/tabs/:tabId/ui/wait-for'));
  app.post('/tabs/:tabId/ui/upload-file', (req, reply) => handleUiRoute(req, reply, 'uploadFile', '/tabs/:tabId/ui/upload-file'));

  app.post('/jobs/extract', async (request, reply) => {
    const body = request.body || {};
    let reuseLeaseId = body.leaseId ? String(body.leaseId) : null;
    let reuseTabId = body.tabId != null ? Number(body.tabId) : null;
    if ((reuseLeaseId && !Number.isFinite(reuseTabId)) || (!reuseLeaseId && body.tabId != null)) {
      return reply.code(400).send({ ok: false, error: 'leaseId and tabId are both required for extract tab reuse' });
    }

    let implicitSession = null;
    if (!reuseLeaseId && reuseTabId == null) {
      implicitSession = await resolveImplicitAgentSession(body);
      if (implicitSession?.tab) {
        reuseLeaseId = implicitSession.lease.id;
        reuseTabId = Number(implicitSession.tab.id);
      }
    }

    const reuseExistingTab = Boolean(reuseLeaseId && Number.isFinite(reuseTabId));
    if (!body.url && !reuseExistingTab) return reply.code(400).send({ ok: false, error: 'url is required unless leaseId and tabId are provided' });

    let trackedTab = null;
    if (reuseExistingTab) {
      const reusableLease = requireLease(reuseLeaseId, reply);
      if (!reusableLease) return reply;
      trackedTab = store.getTab(reuseTabId);
      if (!trackedTab || trackedTab.status === 'closed') return reply.code(404).send({ ok: false, error: 'TAB_NOT_FOUND' });
      if (trackedTab.leaseId !== reuseLeaseId) {
        return reply.code(409).send({ ok: false, error: 'TAB_LEASE_MISMATCH', tabLeaseId: trackedTab.leaseId, leaseId: reuseLeaseId });
      }
    }

    const extractorName = sanitizeExtractorName(body.extractor || 'example.extract.js');
    const extractorPath = join(extractorsDir, extractorName);
    const extractorModule = await import(`${pathToFileURL(extractorPath).href}?t=${Date.now()}`);
    const extract = extractorModule.extract || extractorModule.default;
    if (typeof extract !== 'function') return reply.code(400).send({ ok: false, error: `Extractor ${extractorName} must export extract()` });

    let params;
    try {
      params = validateParams(body.params || {}, extractorModule.schema || extractorModule.paramsSchema || null);
    } catch (error) {
      return reply.code(400).send({ ok: false, error: error.message, details: error.details || null });
    }

    const maxAttempts = readRetryAttempts(body);
    const nowIso = new Date().toISOString();
    const jobId = `extract_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const jobUrl = String(body.url || trackedTab?.url || '');
    const agentId = String(body.agentId || 'agent');
    store.createJob({
      id: jobId,
      kind: 'extract',
      status: 'queued',
      agentId,
      taskId: String(body.taskId || `extract:${extractorName}`),
      url: jobUrl,
      extractor: extractorName,
      attempts: 0,
      maxAttempts,
      createdAt: nowIso,
      updatedAt: nowIso,
    });

    const reusedPreallocatedLease = Boolean(!reuseExistingTab && implicitSession?.lease);
    const lease = reuseExistingTab
      ? store.getLease(reuseLeaseId)
      : (implicitSession?.lease || store.createLease({
        id: jobId,
        agentId,
        taskId: String(body.taskId || `extract:${extractorName}`),
        domain: inferDomain(body.url),
        mode: String(body.mode || 'shared-context-tab-group'),
        chromeGroupId: null,
        title: compactTitle(body.title || `${agentId} / ${extractorName}`),
        color: body.color || colorFor(`${body.url}:${extractorName}`),
        status: 'allocated',
        createdAt: nowIso,
        expiresAt: new Date(Date.now() + readPositiveNumber(body.ttlMs, 15 * 60 * 1000)).toISOString(),
        idleTtlMs: resolveIdleTtlMs(body),
        maxTabs: readPositiveNumber(body.maxTabs, defaultMaxTabsPerLease),
      }));
    store.updateJob(jobId, { leaseId: lease.id });

    const artifacts = [];
    let created = null;
    let lastError = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      created = null;
      store.updateJob(jobId, { status: 'running', attempts: attempt });
      addJobLog(jobId, 'info', 'attempt.start', { attempt, maxAttempts, url: jobUrl, extractor: extractorName, reusedTab: reuseExistingTab });
      try {
        if (reuseExistingTab) {
          const currentLease = store.getLease(lease.id);
          let currentTabState = {
            id: reuseTabId,
            url: trackedTab.url || jobUrl,
            title: trackedTab.title || null,
            status: trackedTab.status || 'open',
          };
          if (body.url && body.navigate !== false && (body.forceNavigate === true || !urlsMatchForReuse(currentTabState.url, body.url))) {
            const nav = await extension.call('tabs.navigate', {
              tabId: reuseTabId,
              url: String(body.url),
              groupId: currentLease?.chromeGroupId ?? undefined,
              groupTitle: currentLease?.title ?? undefined,
              groupColor: currentLease?.color ?? undefined,
              active: Boolean(body.active),
              waitUntilCompleteMs: readPositiveNumber(body.waitUntilCompleteMs, 15000),
            }, { timeoutMs: readPositiveNumber(body.timeoutMs, 60000) });
            if (currentLease && nav.chromeGroupId != null && nav.chromeGroupId >= 0 && nav.chromeGroupId !== currentLease.chromeGroupId) {
              store.updateLeaseGroup(currentLease.id, nav.chromeGroupId);
            }
            currentTabState = { ...currentTabState, ...(nav.tab || {}), url: nav.tab?.url || String(body.url) };
            store.updateTab(reuseTabId, { url: currentTabState.url, title: currentTabState.title || null, status: 'open' });
            await humanizeTab(reuseTabId, body, 'navigate');
          }
          store.touchLease(lease.id, { ttlMs: defaultLeaseTtlMs });
          created = { tab: currentTabState };
        } else {
          const currentLease = store.getLease(lease.id);
          created = await extension.call('tabs.create', {
            url: body.url,
            groupId: currentLease?.chromeGroupId || undefined,
            groupTitle: lease.title,
            groupColor: lease.color,
            active: Boolean(body.active),
            waitUntilCompleteMs: readPositiveNumber(body.waitUntilCompleteMs, 15000),
          }, { timeoutMs: readPositiveNumber(body.timeoutMs, 60000) });
          if (created.chromeGroupId != null && created.chromeGroupId !== currentLease?.chromeGroupId) store.updateLeaseGroup(lease.id, created.chromeGroupId);
          store.addTab({ id: created.tab.id, leaseId: lease.id, url: created.tab.url || body.url, title: created.tab.title, status: 'open', createdAt: new Date().toISOString() });
          store.touchLease(lease.id, { ttlMs: defaultLeaseTtlMs });

          await humanizeTab(created.tab.id, body, 'job-open');
        }
        const htmlResult = await extension.call('page.html', { tabId: created.tab.id }, { timeoutMs: readPositiveNumber(body.htmlTimeoutMs, 30000) });
        const tabForExtract = htmlResult.tab || created.tab;
        if (tabForExtract?.url || tabForExtract?.title) {
          created.tab = { ...created.tab, ...tabForExtract };
          store.updateTab(created.tab.id, { url: created.tab.url || jobUrl, title: created.tab.title || null, status: 'open' });
        }
        const extractUrl = String(body.url || created.tab.url || jobUrl);
        if (extractUrl && extractUrl !== jobUrl) store.updateJob(jobId, { url: extractUrl });
        const result = await extract({
          url: extractUrl,
          finalUrl: created.tab.url || extractUrl,
          pageHtml: htmlResult.html || '',
          tab: created.tab,
          ui: createTabUi(created.tab.id, body, lease.id),
          params,
          attempt,
        });
        artifacts.push(await writeArtifact({ leaseId: lease.id, tabId: created.tab.id, kind: 'extract-result', ext: 'json', mimeType: 'application/json', data: JSON.stringify(result ?? null, null, 2) }));
        if (body.saveHtml) artifacts.push(await writeArtifact({ leaseId: lease.id, tabId: created.tab.id, kind: 'html', ext: 'html', mimeType: 'text/html', data: htmlResult.html || '' }));
        if (body.screenshot) {
          await humanizeTab(created.tab.id, body, 'before-screenshot');
          const shot = await extension.call('screenshot.capture', { tabId: created.tab.id, fullPage: Boolean(body.fullPage), format: body.format || 'jpeg', quality: readPositiveNumber(body.quality, 80) }, { timeoutMs: readPositiveNumber(body.screenshotTimeoutMs, 45000) });
          artifacts.push(await writeArtifact({ leaseId: lease.id, tabId: created.tab.id, kind: 'screenshot', ext: shot.format === 'png' ? 'png' : 'jpg', mimeType: shot.format === 'png' ? 'image/png' : 'image/jpeg', base64: shot.data }));
        }
        if (!reuseExistingTab && !body.keepOpen) {
          if (reusedPreallocatedLease) {
            store.touchLease(lease.id, { ttlMs: defaultLeaseTtlMs });
          } else {
            await closeLeaseResources(lease, { closeTabs: true, status: 'released' });
          }
        }
        store.updateJob(jobId, { status: 'success', finishedAt: new Date().toISOString(), error: null });
        addJobLog(jobId, 'info', 'attempt.success', { attempt, artifactCount: artifacts.length, reusedTab: reuseExistingTab });
        return { job: store.getJob(jobId), lease: store.getLease(lease.id), tab: created.tab, extractor: extractorName, result, artifacts, reusedTab: reuseExistingTab };
      } catch (error) {
        lastError = normalizeError(error);
        addJobLog(jobId, 'error', 'attempt.failed', { attempt, error: lastError });
        if (created?.tab?.id) {
          artifacts.push(await writeArtifact({ leaseId: lease.id, tabId: created.tab.id, kind: 'error', ext: 'json', mimeType: 'application/json', data: JSON.stringify({ jobId, attempt, maxAttempts, url: jobUrl, extractor: extractorName, reusedTab: reuseExistingTab, error: lastError }, null, 2) }));
          if (!reuseExistingTab && !reusedPreallocatedLease) {
            await extension.call('tabs.close', { tabId: created.tab.id }).catch(() => {});
            store.closeTab(created.tab.id);
            store.updateLeaseGroup(lease.id, null);
          }
        }
        if (attempt < maxAttempts) await sleep(readPositiveNumber(body.retryDelayMs, 750) * attempt);
      }
    }

    if (!reuseExistingTab && !reusedPreallocatedLease) await closeLeaseResources(lease, { closeTabs: !body.keepOpen, status: 'released' });
    store.updateJob(jobId, { status: 'failed', finishedAt: new Date().toISOString(), error: JSON.stringify(lastError) });
    return reply.code(500).send({ ok: false, job: store.getJob(jobId), lease: store.getLease(lease.id), extractor: extractorName, error: lastError, artifacts, reusedTab: reuseExistingTab });
  });

  app.post('/jobs/fetch-page', async (request, reply) => {
    const body = request.body || {};
    if (!body.url) return reply.code(400).send({ ok: false, error: 'url is required' });

    const implicitSession = await resolveImplicitAgentSession(body);
    if (implicitSession?.tab) {
      const tabId = Number(implicitSession.tab.id);
      const lease = implicitSession.lease;
      const result = await extension.call('tabs.navigate', {
        tabId,
        url: String(body.url),
        groupId: lease.chromeGroupId ?? undefined,
        groupTitle: lease.title ?? undefined,
        groupColor: lease.color ?? undefined,
        active: Boolean(body.active),
        waitUntilCompleteMs: readPositiveNumber(body.waitUntilCompleteMs, 15000),
      }, { timeoutMs: readPositiveNumber(body.timeoutMs, 60000) });
      if (result.chromeGroupId != null && result.chromeGroupId >= 0 && result.chromeGroupId !== lease.chromeGroupId) {
        store.updateLeaseGroup(lease.id, result.chromeGroupId);
      }
      store.updateTab(tabId, { url: result.tab?.url || String(body.url), title: result.tab?.title || null, status: 'open' });
      store.touchLease(lease.id, { ttlMs: defaultLeaseTtlMs });
      await humanizeTab(tabId, body, 'navigate');
      const htmlResult = await extension.call('page.html', { tabId }, { timeoutMs: readPositiveNumber(body.htmlTimeoutMs, 30000) });
      const artifacts = [await writeArtifact({ leaseId: lease.id, tabId, kind: 'html', ext: 'html', mimeType: 'text/html', data: htmlResult.html || '' })];
      if (body.screenshot !== false) {
        await humanizeTab(tabId, body, 'before-screenshot');
        const shot = await extension.call('screenshot.capture', {
          tabId,
          fullPage: Boolean(body.fullPage),
          format: body.format || 'jpeg',
          quality: readPositiveNumber(body.quality, 80),
        }, { timeoutMs: readPositiveNumber(body.screenshotTimeoutMs, 45000) });
        artifacts.push(await writeArtifact({ leaseId: lease.id, tabId, kind: 'screenshot', ext: shot.format === 'png' ? 'png' : 'jpg', mimeType: shot.format === 'png' ? 'image/png' : 'image/jpeg', base64: shot.data }));
      }
      return { lease: store.getLease(lease.id), tab: result.tab, artifacts, reusedLease: true, reusedTab: true };
    }

    const reusedPreallocatedLease = Boolean(implicitSession?.lease);
    const agentId = String(body.agentId || 'agent');
    const lease = implicitSession?.lease || store.createLease({
      id: `job_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      agentId,
      taskId: String(body.taskId || 'fetch-page'),
      domain: inferDomain(body.url),
      mode: String(body.mode || 'shared-context-tab-group'),
      chromeGroupId: null,
      title: compactTitle(body.title || `${agentId} / ${inferDomain(body.url)}`),
      color: body.color || colorFor(String(body.url)),
      status: 'allocated',
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + readPositiveNumber(body.ttlMs, 15 * 60 * 1000)).toISOString(),
      idleTtlMs: resolveIdleTtlMs(body),
      maxTabs: readPositiveNumber(body.maxTabs, defaultMaxTabsPerLease),
    });

    const created = await extension.call('tabs.create', {
      url: body.url,
      groupId: lease.chromeGroupId ?? undefined,
      groupTitle: lease.title,
      groupColor: lease.color,
      active: Boolean(body.active),
      waitUntilCompleteMs: readPositiveNumber(body.waitUntilCompleteMs, 15000),
    }, { timeoutMs: readPositiveNumber(body.timeoutMs, 60000) });
    if (created.chromeGroupId != null) store.updateLeaseGroup(lease.id, created.chromeGroupId);
    store.addTab({ id: created.tab.id, leaseId: lease.id, url: created.tab.url || body.url, title: created.tab.title, status: 'open', createdAt: new Date().toISOString() });
    store.touchLease(lease.id, { ttlMs: defaultLeaseTtlMs });

    await humanizeTab(created.tab.id, body, 'job-open');
    const htmlResult = await extension.call('page.html', { tabId: created.tab.id }, { timeoutMs: 30000 });
    const artifacts = [await writeArtifact({ leaseId: lease.id, tabId: created.tab.id, kind: 'html', ext: 'html', mimeType: 'text/html', data: htmlResult.html || '' })];
    if (body.screenshot !== false) {
      await humanizeTab(created.tab.id, body, 'before-screenshot');
      const shot = await extension.call('screenshot.capture', { tabId: created.tab.id, fullPage: Boolean(body.fullPage), format: body.format || 'jpeg', quality: readPositiveNumber(body.quality, 80) }, { timeoutMs: 45000 });
      artifacts.push(await writeArtifact({ leaseId: lease.id, tabId: created.tab.id, kind: 'screenshot', ext: shot.format === 'png' ? 'png' : 'jpg', mimeType: shot.format === 'png' ? 'image/png' : 'image/jpeg', base64: shot.data }));
    }
    if (!body.keepOpen && !reusedPreallocatedLease) {
      await closeLeaseResources(lease, { closeTabs: true, status: 'released' });
    }
    return { lease: store.getLease(lease.id), tab: created.tab, artifacts, reusedLease: reusedPreallocatedLease, reusedTab: false };
  });

  app.post('/sessions/probe', async (request, reply) => {
    const body = request.body || {};
    const platform = String(body.platform || 'generic').toLowerCase();
    const url = body.url || defaultPlatformUrl(platform);
    const pacing = await enforcePlatformCooldown(platform, body);
    if (pacing.rejected) {
      return reply.code(429).send({ ok: false, error: 'PLATFORM_COOLDOWN', platform, ...pacing });
    }

    let reuseLeaseId = body.leaseId ? String(body.leaseId) : null;
    let reuseTabId = body.tabId != null ? Number(body.tabId) : null;
    if ((reuseLeaseId && !Number.isFinite(reuseTabId)) || (!reuseLeaseId && body.tabId != null)) {
      return reply.code(400).send({ ok: false, error: 'leaseId and tabId are both required for probe tab reuse' });
    }
    let implicitSession = null;
    if (!reuseLeaseId && reuseTabId == null) {
      implicitSession = await resolveImplicitAgentSession(body);
      if (implicitSession?.tab) {
        reuseLeaseId = implicitSession.lease.id;
        reuseTabId = Number(implicitSession.tab.id);
      }
    }

    const reuseExistingTab = Boolean(reuseLeaseId && Number.isFinite(reuseTabId));
    if (reuseExistingTab) {
      const reusableLease = requireLease(reuseLeaseId, reply);
      if (!reusableLease) return reply;
      const trackedTab = store.getTab(reuseTabId);
      if (!trackedTab || trackedTab.status === 'closed') return reply.code(404).send({ ok: false, error: 'TAB_NOT_FOUND' });
      if (trackedTab.leaseId !== reuseLeaseId) {
        return reply.code(409).send({ ok: false, error: 'TAB_LEASE_MISMATCH', tabLeaseId: trackedTab.leaseId, leaseId: reuseLeaseId });
      }
    }

    const reusedPreallocatedLease = Boolean(!reuseExistingTab && implicitSession?.lease);
    const nowIso = new Date().toISOString();
    const agentId = String(body.agentId || 'agent');
    const lease = reuseExistingTab
      ? store.getLease(reuseLeaseId)
      : (implicitSession?.lease || store.createLease({
        id: `probe_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
        agentId,
        taskId: String(body.taskId || `probe:${platform}`),
        domain: inferDomain(url),
        mode: String(body.mode || 'session-probe'),
        chromeGroupId: null,
        title: compactTitle(body.title || `${agentId} / ${platform} probe`),
        color: body.color || colorFor(`${platform}:${url}`),
        status: 'allocated',
        createdAt: nowIso,
        expiresAt: new Date(Date.now() + readPositiveNumber(body.ttlMs, 10 * 60 * 1000)).toISOString(),
        idleTtlMs: resolveIdleTtlMs(body),
        maxTabs: readPositiveNumber(body.maxTabs, defaultMaxTabsPerLease),
      }));

    let created = null;
    const artifacts = [];
    try {
      if (reuseExistingTab) {
        const nav = await extension.call('tabs.navigate', {
          tabId: reuseTabId,
          url,
          groupId: lease.chromeGroupId ?? undefined,
          groupTitle: lease.title ?? undefined,
          groupColor: lease.color ?? undefined,
          active: Boolean(body.active),
          waitUntilCompleteMs: readPositiveNumber(body.waitUntilCompleteMs, 15000),
        }, { timeoutMs: readPositiveNumber(body.timeoutMs, 60000) });
        if (nav.chromeGroupId != null && nav.chromeGroupId >= 0 && nav.chromeGroupId !== lease.chromeGroupId) {
          store.updateLeaseGroup(lease.id, nav.chromeGroupId);
        }
        store.updateTab(reuseTabId, { url: nav.tab?.url || url, title: nav.tab?.title || null, status: 'open' });
        store.touchLease(lease.id, { ttlMs: defaultLeaseTtlMs });
        created = { tab: nav.tab || { id: reuseTabId, url } };
        await humanizeTab(reuseTabId, body, 'navigate');
      } else {
        created = await extension.call('tabs.create', {
          url,
          groupId: lease.chromeGroupId ?? undefined,
          groupTitle: lease.title,
          groupColor: lease.color,
          active: Boolean(body.active),
          waitUntilCompleteMs: readPositiveNumber(body.waitUntilCompleteMs, 15000),
        }, { timeoutMs: readPositiveNumber(body.timeoutMs, 60000) });
        if (created.chromeGroupId != null) store.updateLeaseGroup(lease.id, created.chromeGroupId);
        store.addTab({ id: created.tab.id, leaseId: lease.id, url: created.tab.url || url, title: created.tab.title, status: 'open', createdAt: new Date().toISOString() });
        store.touchLease(lease.id, { ttlMs: defaultLeaseTtlMs });
        await humanizeTab(created.tab.id, body, 'job-open');
      }

      const probe = await extension.call('session.probe', {
        tabId: created.tab.id,
        platform,
        includeCookies: Boolean(body.includeCookies),
        includeStorageState: Boolean(body.includeStorageState),
        waitUntilCompleteMs: readPositiveNumber(body.waitUntilCompleteMs, 15000),
      }, { timeoutMs: readPositiveNumber(body.probeTimeoutMs, 45000) });
      artifacts.push(await writeArtifact({ leaseId: lease.id, tabId: created.tab.id, kind: 'session-probe', ext: 'json', mimeType: 'application/json', data: JSON.stringify(probe, null, 2) }));

      if (body.saveHtml) {
        const htmlResult = await extension.call('page.html', { tabId: created.tab.id }, { timeoutMs: readPositiveNumber(body.htmlTimeoutMs, 30000) });
        artifacts.push(await writeArtifact({ leaseId: lease.id, tabId: created.tab.id, kind: 'html', ext: 'html', mimeType: 'text/html', data: htmlResult.html || '' }));
      }
      if (body.screenshot) {
        await humanizeTab(created.tab.id, body, 'before-screenshot');
        const shot = await extension.call('screenshot.capture', { tabId: created.tab.id, fullPage: Boolean(body.fullPage), format: body.format || 'jpeg', quality: readPositiveNumber(body.quality, 80) }, { timeoutMs: readPositiveNumber(body.screenshotTimeoutMs, 45000) });
        artifacts.push(await writeArtifact({ leaseId: lease.id, tabId: created.tab.id, kind: 'screenshot', ext: shot.format === 'png' ? 'png' : 'jpg', mimeType: shot.format === 'png' ? 'image/png' : 'image/jpeg', base64: shot.data }));
      }
      if (!reuseExistingTab && !reusedPreallocatedLease && !body.keepOpen) {
        await closeLeaseResources(lease, { closeTabs: true, status: 'released' });
      }
      return { lease: store.getLease(lease.id), tab: created.tab, probe, pacing, artifacts, reusedTab: reuseExistingTab };
    } catch (error) {
      const normalized = normalizeError(error);
      if (created?.tab?.id) {
        artifacts.push(await writeArtifact({ leaseId: lease.id, tabId: created.tab.id, kind: 'error', ext: 'json', mimeType: 'application/json', data: JSON.stringify({ platform, url, error: normalized }, null, 2) }));
      }
      if (!reuseExistingTab && !reusedPreallocatedLease && !body.keepOpen) {
        await closeLeaseResources(lease, { closeTabs: true, status: 'released' });
      }
      return reply.code(500).send({ ok: false, lease: store.getLease(lease.id), platform, url, pacing, error: normalized, artifacts, reusedTab: reuseExistingTab });
    }
  });

  async function openOrReuseLeaseTab(leaseId, body = {}) {
    return withLeaseLock(leaseId, async () => {
      const currentLease = store.getLease(leaseId);
      if (!currentLease || currentLease.status !== 'allocated') {
        throw Object.assign(new Error('LEASE_NOT_FOUND'), { statusCode: 404, code: 'LEASE_NOT_FOUND' });
      }
      const openTabs = await reconcileLeaseTabs(currentLease);
      const refreshedLease = store.getLease(leaseId);
      const wantNewTab = body.newTab === true || body.reuseTab === false;
      const targetUrl = body.url || 'about:blank';

      if (!wantNewTab && openTabs.length > 0) {
        const primaryTab = openTabs[0];
        if (body.closeExtraTabs !== false && openTabs.length > 1) {
          for (const extra of openTabs.slice(1)) {
            await extension.call('tabs.close', { tabId: extra.id }).catch(() => {});
            store.closeTab(extra.id);
          }
        }
        const navResult = await extension.call('tabs.navigate', {
          tabId: primaryTab.id,
          url: String(targetUrl),
          groupId: refreshedLease.chromeGroupId ?? undefined,
          groupTitle: refreshedLease.title,
          groupColor: refreshedLease.color,
          active: Boolean(body.active),
          waitUntilCompleteMs: readPositiveNumber(body.waitUntilCompleteMs, 15000),
        }, { timeoutMs: readPositiveNumber(body.timeoutMs, 45000) });
        if (navResult.chromeGroupId != null && navResult.chromeGroupId >= 0 && navResult.chromeGroupId !== refreshedLease.chromeGroupId) {
          store.updateLeaseGroup(leaseId, navResult.chromeGroupId);
        }
        store.updateTab(primaryTab.id, {
          url: navResult.tab?.url || String(targetUrl),
          title: navResult.tab?.title || body.title || null,
          status: 'open',
        });
        store.touchLease(leaseId, { ttlMs: defaultLeaseTtlMs });
        await humanizeTab(primaryTab.id, body, 'navigate');
        return { lease: store.getLease(leaseId), tab: navResult.tab, reusedTab: true };
      }

      const result = await extension.call('tabs.create', {
        url: targetUrl,
        groupId: refreshedLease.chromeGroupId,
        groupTitle: refreshedLease.title,
        groupColor: refreshedLease.color,
        active: Boolean(body.active),
        waitUntilCompleteMs: readPositiveNumber(body.waitUntilCompleteMs, 15000),
      }, { timeoutMs: readPositiveNumber(body.timeoutMs, 45000) });
      if (result.chromeGroupId != null && result.chromeGroupId !== refreshedLease.chromeGroupId) {
        store.updateLeaseGroup(leaseId, result.chromeGroupId);
      }
      store.addTab({
        id: result.tab.id,
        leaseId,
        url: result.tab.url || body.url || null,
        title: result.tab.title || body.title || null,
        status: 'open',
        isPrimary: openTabs.length === 0,
        createdAt: new Date().toISOString(),
      });
      store.touchLease(leaseId, { ttlMs: defaultLeaseTtlMs });
      if (!wantNewTab) await enforceLeaseMaxTabs(store.getLease(leaseId), result.tab.id);
      await humanizeTab(result.tab.id, body, 'open');
      return { lease: store.getLease(leaseId), tab: result.tab, reusedTab: false };
    });
  }

  async function resolveImplicitAgentSession(body = {}) {
    if (body.isolated === true || body.newLease === true || body.reuseLease === false) return null;
    const agentId = String(body.agentId || '').trim();
    if (!isStickyAgentId(agentId, body)) return null;
    const activeLease = store.findActiveLeaseByAgent(agentId, { mode: 'shared-context-tab-group' });
    if (!activeLease) return null;
    if (isLeaseExpired(activeLease)) {
      await closeLeaseResources(activeLease, { closeTabs: true, status: 'expired' });
      return null;
    }
    const openTabs = await reconcileLeaseTabs(activeLease);
    const refreshed = store.getLease(activeLease.id);
    if (!refreshed || refreshed.status !== 'allocated') return null;
    return { lease: refreshed, tab: openTabs[0] || null };
  }

  async function reconcileLeaseTabs(lease) {
    if (!lease) return [];
    const trackedOpen = store.listOpenTabs(lease.id);
    if (!extension.connected) return trackedOpen;
    const listResult = await extension.call('tabs.list', {}, { timeoutMs: 4000, connectTimeoutMs: 1000 }).catch(() => null);
    if (!Array.isArray(listResult?.tabs)) return trackedOpen;

    const actualById = new Map(listResult.tabs.map((tab) => [Number(tab.id), tab]));
    const liveOpen = [];
    for (const tab of trackedOpen) {
      const actual = actualById.get(Number(tab.id));
      if (!actual) {
        store.closeTab(tab.id);
        continue;
      }
      if (actual.url !== tab.url || actual.title !== tab.title) {
        store.updateTab(tab.id, { url: actual.url || tab.url, title: actual.title || tab.title, status: 'open' });
      }
      liveOpen.push(store.getTab(tab.id));
    }

    if (lease.chromeGroupId != null && lease.chromeGroupId >= 0) {
      for (const actual of listResult.tabs) {
        if (Number(actual.groupId) === Number(lease.chromeGroupId) && !liveOpen.some((t) => Number(t.id) === Number(actual.id))) {
          store.addTab({
            id: Number(actual.id),
            leaseId: lease.id,
            url: actual.url || null,
            title: actual.title || null,
            status: 'open',
            openerTabId: actual.openerTabId ?? null,
            isPrimary: liveOpen.length === 0,
            createdAt: new Date().toISOString(),
          });
          liveOpen.push(store.getTab(actual.id));
        }
      }
      const anyInGroup = listResult.tabs.some((tab) => Number(tab.groupId) === Number(lease.chromeGroupId));
      if (!anyInGroup && liveOpen.length === 0) {
        store.updateLeaseGroup(lease.id, null);
      }
    }
    return liveOpen;
  }

  async function enforceLeaseMaxTabs(lease, keepNewestTabId = null) {
    if (!lease) return;
    const maxTabs = readPositiveNumber(lease.maxTabs, defaultMaxTabsPerLease);
    const openTabs = store.listOpenTabs(lease.id);
    if (openTabs.length <= maxTabs) return;
    const removable = openTabs.filter((tab) => !tab.isPrimary && Number(tab.id) !== Number(keepNewestTabId));
    const excessCount = openTabs.length - maxTabs;
    for (const staleTab of removable.slice(0, excessCount)) {
      await callExtension('tabs.close', { tabId: staleTab.id }, {}, { leaseId: lease.id, ignoreError: true }).catch(() => {});
      store.closeTab(staleTab.id);
      recordEvent({
        kind: 'popup_evicted',
        level: 'info',
        agentId: lease.agentId,
        leaseId: lease.id,
        tabId: staleTab.id,
        domain: lease.domain || inferDomain(staleTab.url) || null,
        message: `Closed extra child tab ${staleTab.id} exceeding maxTabs=${maxTabs}`,
      });
    }
  }

  async function closeLeaseResources(lease, { closeTabs = true, status = 'released' } = {}) {
    if (!lease) return [];
    const trackedOpen = store.listOpenTabs(lease.id);
    const trackedIds = trackedOpen.map((tab) => Number(tab.id)).filter(Number.isFinite);
    let closedIds = [...trackedIds];

    if (closeTabs && extension.connected) {
      if (lease.chromeGroupId != null || trackedIds.length > 0) {
        const groupClosed = await extension.call('group.closeTabs', {
          groupId: lease.chromeGroupId,
          tabIds: trackedIds,
        }, { timeoutMs: 10000, connectTimeoutMs: 1500 }).catch(async () => {
          for (const id of trackedIds) {
            await extension.call('tabs.close', { tabId: id }).catch((error) => app.log.warn({ error, tabId: id }, 'tab close failed'));
          }
          return { closedTabIds: trackedIds };
        });
        if (Array.isArray(groupClosed?.closedTabIds)) {
          closedIds = [...new Set([...closedIds, ...groupClosed.closedTabIds.map(Number).filter(Number.isFinite)])];
        }
      }
    }

    for (const id of closedIds) {
      const existing = store.getTab(id);
      if (existing && existing.status !== 'closed') store.closeTab(id);
    }
    for (const tab of trackedOpen) {
      if (tab.status !== 'closed') store.closeTab(tab.id);
    }
    store.releaseLease(lease.id, status);
    return closeTabs ? closedIds : [];
  }

  function isLeaseExpired(lease, nowMs = Date.now(), idleOverrideMs = null) {
    if (!lease || lease.status !== 'allocated') return true;
    const expiresAtMs = Date.parse(lease.expiresAt || '');
    if (Number.isFinite(expiresAtMs) && nowMs >= expiresAtMs) return true;
    const effectiveIdleMs = idleOverrideMs != null ? idleOverrideMs : (lease.idleTtlMs ?? defaultIdleTtlForLease(lease));
    if (effectiveIdleMs > 0) {
      const lastActiveMs = Date.parse(lease.lastActiveAt || lease.createdAt || '');
      if (Number.isFinite(lastActiveMs) && nowMs - lastActiveMs >= effectiveIdleMs) return true;
    }
    return false;
  }

  function defaultIdleTtlForLease(lease) {
    const label = `${lease?.mode || ''} ${lease?.taskId || ''} ${lease?.title || ''}`.toLowerCase();
    if (label.includes('handoff') || label.includes('keepalive')) return defaultHandoffIdleTtlMs;
    return defaultLeaseIdleTtlMs;
  }

  function defaultIdleTtlForBody(body = {}) {
    const label = `${body?.mode || ''} ${body?.taskId || ''} ${body?.title || ''}`.toLowerCase();
    if (label.includes('handoff') || label.includes('keepalive')) return defaultHandoffIdleTtlMs;
    return defaultLeaseIdleTtlMs;
  }

  function resolveIdleTtlMs(body = {}) {
    if (body.idleTtlMs === false || body.idleTtlMs === 0) return 0;
    return readNonNegativeNumber(body.idleTtlMs, defaultIdleTtlForBody(body));
  }

  async function sweepExpiredLeases(reason = 'timer') {
    if (sweepInFlight) return sweepInFlight;
    sweepInFlight = (async () => {
      const nowMs = Date.now();
      const activeLeases = store.listLeases({ activeOnly: true });
      const expiredLeaseIds = [];
      const closedTabIds = [];

      let actualById = null;
      if (extension.connected && activeLeases.length > 0) {
        const listResult = await extension.call('tabs.list', {}, { timeoutMs: 4000, connectTimeoutMs: 1000 }).catch(() => null);
        if (Array.isArray(listResult?.tabs)) {
          actualById = new Map(listResult.tabs.map((tab) => [Number(tab.id), tab]));
        }
      }

      for (const lease of activeLeases) {
        if (isLeaseExpired(lease, nowMs)) {
          const expiresAtMs = Date.parse(lease.expiresAt || '');
          const ttlExpired = Number.isFinite(expiresAtMs) && nowMs >= expiresAtMs;
          const closed = await closeLeaseResources(lease, { closeTabs: true, status: 'expired' });
          expiredLeaseIds.push(lease.id);
          closedTabIds.push(...closed);
          recordEvent({
            kind: ttlExpired ? 'lease_ttl_expired' : 'lease_idle_expired',
            level: 'warn',
            agentId: lease.agentId,
            leaseId: lease.id,
            domain: lease.domain || null,
            durationMs: Math.max(0, nowMs - (Date.parse(lease.lastActiveAt || lease.createdAt || '') || nowMs)),
            message: `${ttlExpired ? 'TTL' : 'Idle'} reaped lease ${lease.id} (${closed.length} tab(s) closed)`,
          });
          continue;
        }
        if (actualById) {
          const allLeaseTabs = store.listTabs(lease.id);
          const openLeaseTabs = allLeaseTabs.filter((tab) => tab.status !== 'closed');
          let stillAlive = 0;
          for (const tab of openLeaseTabs) {
            if (actualById.has(Number(tab.id))) stillAlive += 1;
            else store.closeTab(tab.id);
          }
          const ageMs = nowMs - (Date.parse(lease.createdAt || '') || nowMs);
          if (allLeaseTabs.length > 0 && stillAlive === 0 && ageMs > 15000) {
            store.releaseLease(lease.id, 'expired');
            expiredLeaseIds.push(lease.id);
          }
        }
      }

      if (expiredLeaseIds.length > 0) {
        app.log.info({ reason, expiredLeaseIds, closedTabCount: closedTabIds.length }, 'swept expired/idle browser leases');
      }
      return { expiredLeaseIds, closedTabIds };
    })().finally(() => {
      sweepInFlight = null;
    });
    return sweepInFlight;
  }

  async function humanizeTab(tabId, body = {}, stage = 'action') {
    const policy = buildHumanizePolicy(body.humanizePolicy || body.humanize || {});
    if (body.humanize === false || policy.level === 'off') return null;
    try {
      if (stage === 'open' || stage === 'navigate' || stage === 'job-open') {
        await callExtension('humanize.warmup', { tabId, policy }, { timeoutMs: readPositiveNumber(body.humanizeTimeoutMs, 60000) }, { ignoreError: true });
        if (stage === 'job-open') await callExtension('humanize.scroll', { tabId, policy }, { timeoutMs: readPositiveNumber(body.humanizeTimeoutMs, 60000) }, { ignoreError: true });
        return { ok: true, stage, policy };
      }
      if (stage === 'before-html') {
        await callExtension('humanize.pause', { policy, minMs: policy.actionPauseMinMs, maxMs: policy.actionPauseMaxMs }, { timeoutMs: readPositiveNumber(body.humanizeTimeoutMs, 60000) }, { ignoreError: true });
        return { ok: true, stage, policy };
      }
      if (stage === 'before-screenshot') {
        await callExtension('humanize.scroll', { tabId, policy, count: 1 }, { timeoutMs: readPositiveNumber(body.humanizeTimeoutMs, 60000) }, { ignoreError: true });
        await callExtension('humanize.pause', { policy, minMs: policy.microRestMinMs, maxMs: policy.microRestMaxMs }, { timeoutMs: readPositiveNumber(body.humanizeTimeoutMs, 60000) }, { ignoreError: true });
        return { ok: true, stage, policy };
      }
    } catch (error) {
      const msg = String(error?.message || error || '');
      const transient = (msg.includes('Frame with ID') && (msg.includes('was removed') || msg.includes('showing error page')))
        || msg.includes('Cannot access contents of url')
        || msg.includes('No tab with');
      if (transient) {
        app.log.debug?.({ errorMessage: msg, tabId, stage }, 'humanize skipped on transient/restricted tab state');
      } else {
        app.log.warn({ error, errorMessage: msg, errorCode: error?.code, tabId, stage }, 'humanize action failed');
      }
    }
    return null;
  }

  async function runUiAction(tabId, action, body = {}, route = null) {
    const tracked = Number.isFinite(tabId) ? store.getTab(tabId) : null;
    if (tracked?.leaseId) store.touchLease(tracked.leaseId, { ttlMs: defaultLeaseTtlMs });
    const method = `ui.${action}`;
    const actionTimeoutMs = readPositiveNumber(body.timeoutMs, 45000);
    const rpcTimeoutMs = action === 'waitFor' ? actionTimeoutMs + 1500 : actionTimeoutMs;
    const result = await callExtension(method, { ...body, tabId }, { timeoutMs: rpcTimeoutMs }, {
      route: route || `/tabs/:tabId/ui/${action}`,
      leaseId: tracked?.leaseId,
      tabId,
    });
    if (body.pauseAfterMs) {
      await callExtension('humanize.pause', {
        policy: buildHumanizePolicy(body.humanizePolicy || body.humanize || {}),
        minMs: body.pauseAfterMs,
        maxMs: body.pauseAfterMs,
      }, { timeoutMs: readPositiveNumber(body.humanizeTimeoutMs, 60000) }, { ignoreError: true });
    }
    return result;
  }

  function createTabUi(tabId, defaults = {}, leaseId = null) {
    const withDefaults = (params = {}) => ({
      humanize: defaults.humanize,
      humanizePolicy: defaults.humanizePolicy,
      ...params,
    });
    return {
      move: (params = {}) => runUiAction(tabId, 'move', withDefaults(params)),
      click: (params = {}) => runUiAction(tabId, 'click', withDefaults(params)),
      type: (paramsOrText = {}, text = null) => runUiAction(tabId, 'type', withDefaults(normalizeTypeArgs(paramsOrText, text))),
      press: (keyOrParams = {}) => runUiAction(tabId, 'press', withDefaults(typeof keyOrParams === 'string' ? { key: keyOrParams } : keyOrParams)),
      scroll: (params = {}) => runUiAction(tabId, 'scroll', withDefaults(params)),
      waitFor: (params = {}) => runUiAction(tabId, 'waitFor', withDefaults(params)),
      uploadFile: (params = {}) => runUiAction(tabId, 'uploadFile', withDefaults(params)),
      html: async (params = {}) => {
        if (leaseId) store.touchLease(leaseId, { ttlMs: defaultLeaseTtlMs });
        await humanizeTab(tabId, withDefaults(params), 'before-html');
        return extension.call('page.html', { tabId }, { timeoutMs: readPositiveNumber(params.timeoutMs, 30000) });
      },
      screenshot: async (params = {}) => {
        if (leaseId) store.touchLease(leaseId, { ttlMs: defaultLeaseTtlMs });
        await humanizeTab(tabId, withDefaults(params), 'before-screenshot');
        return extension.call('screenshot.capture', {
          tabId,
          fullPage: Boolean(params.fullPage),
          format: params.format || 'jpeg',
          quality: readPositiveNumber(params.quality, 80),
        }, { timeoutMs: readPositiveNumber(params.timeoutMs, 45000) });
      },
    };
  }

  function buildHumanizePolicy(input = {}) {
    const namedProfiles = {
      minimal: { level: 'minimal', actionPauseMinMs: 80, actionPauseMaxMs: 260, scrollCountMin: 0, scrollCountMax: 1, microRestProbability: 0.05 },
      standard: { level: 'standard', actionPauseMinMs: 180, actionPauseMaxMs: 700, scrollCountMin: 1, scrollCountMax: 3, microRestProbability: 0.18 },
      enhanced: { level: 'enhanced', actionPauseMinMs: 350, actionPauseMaxMs: 1200, scrollCountMin: 2, scrollCountMax: 5, microRestProbability: 0.28, microRestMinMs: 1200, microRestMaxMs: 3200 },
    };
    const requestedLevel = typeof input === 'string' ? input : input.level;
    const level = String(requestedLevel || defaultHumanizeLevel || 'standard').toLowerCase();
    const base = namedProfiles[level] || namedProfiles.standard;
    return { ...base, ...(typeof input === 'object' && input ? input : {}), level };
  }

  function addJobLog(jobId, level, event, data = null) {
    store.addJobLog({
      id: `log_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      jobId,
      level,
      event,
      data,
      createdAt: new Date().toISOString(),
    });
  }

  function safeArtifactPath(path) {
    const root = resolve(artifactsDir);
    const local = resolve(String(path));
    if (local !== root && !local.startsWith(`${root}/`)) throw Object.assign(new Error('artifact path escapes artifacts dir'), { code: 'BAD_ARTIFACT_PATH' });
    return local;
  }

  async function writeArtifact({ leaseId, tabId, kind, ext, mimeType, data, base64 }) {
    const day = new Date().toISOString().slice(0, 10);
    const dir = join(artifactsDir, day, sanitizeId(leaseId || 'unleased'));
    await mkdir(dir, { recursive: true });
    const id = `${kind}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const path = join(dir, `${id}.${ext}`);
    const payload = base64 ? Buffer.from(base64, 'base64') : String(data ?? '');
    await writeFile(path, payload);
    const info = await stat(path);
    const artifact = { id, leaseId, tabId, kind, path: resolve(path), mimeType, bytes: info.size, createdAt: new Date().toISOString() };
    store.addArtifact(artifact);
    return artifact;
  }

  function requireLease(id, reply) {
    const lease = store.getLease(id);
    if (!lease || lease.status !== 'allocated') {
      reply.code(404).send({ ok: false, error: 'LEASE_NOT_FOUND' });
      return null;
    }
    return lease;
  }

  async function runtimeStatus() {
    const runtimeConfig = await readRuntimeConfig();
    const tlsGateway = await tlsGatewayStatus();
    return {
      ok: true,
      cdpEndpoint,
      novncUrl,
      extensionConnected: extension.connected,
      humanize: { level: defaultHumanizeLevel },
      leasePolicy: {
        defaultTtlMs: defaultLeaseTtlMs,
        defaultIdleTtlMs: defaultLeaseIdleTtlMs,
        defaultHandoffIdleTtlMs,
        defaultMaxTabsPerLease,
        sweepIntervalMs,
      },
      platformPacing: platformPacingStatus(),
      stealth: stealthStatus(runtimeConfig?.config, tlsGateway),
      tlsGateway,
      browserRuntime: runtimeConfig?.config?.browserRuntime || null,
      runtimeConfig: runtimeConfig?.config || null,
      tabOwnership: await tabOwnershipAudit(),
      leases: store.listLeases({ activeOnly: true }).map((lease) => ({ ...lease, tabs: store.listTabs(lease.id) })),
    };
  }

  async function tabOwnershipAudit() {
    const openTrackedTabs = store.listTabs().filter((tab) => tab.status !== 'closed');
    const trackedById = new Map(openTrackedTabs.map((tab) => [Number(tab.id), tab]));
    const activeLeasesById = new Map(store.listLeases({ activeOnly: true }).map((lease) => [lease.id, lease]));

    const base = {
      ok: true,
      extensionConnected: extension.connected,
      actualTabs: [],
      trackedOpenTabs: openTrackedTabs,
      untrackedTabs: [],
      trackedMissingTabs: [],
      groupMismatches: [],
      summary: {
        actualTabs: 0,
        trackedOpenTabs: openTrackedTabs.length,
        untrackedTabs: 0,
        trackedMissingTabs: 0,
        groupMismatches: 0,
      },
    };

    if (!extension.connected) {
      return { ...base, ok: false, error: 'EXTENSION_NOT_CONNECTED' };
    }

    let actualTabs = [];
    try {
      const result = await extension.call('tabs.list', {}, { timeoutMs: 5000, connectTimeoutMs: 1000 });
      actualTabs = Array.isArray(result?.tabs) ? result.tabs : [];
    } catch (error) {
      app.log.warn({ error, errorMessage: error?.message }, 'tab ownership audit failed');
      return { ...base, ok: false, error: error?.message || String(error) };
    }

    const actualById = new Map(actualTabs.map((tab) => [Number(tab.id), tab]));
    const untrackedTabs = actualTabs.filter((tab) => !trackedById.has(Number(tab.id))).map(classifyActualTab);
    const trackedMissingTabs = openTrackedTabs.filter((tab) => !actualById.has(Number(tab.id)));
    const groupMismatches = [];

    for (const trackedTab of openTrackedTabs) {
      const actualTab = actualById.get(Number(trackedTab.id));
      if (!actualTab) continue;
      const lease = activeLeasesById.get(trackedTab.leaseId);
      if (lease?.chromeGroupId != null && actualTab.groupId != null && Number(actualTab.groupId) !== Number(lease.chromeGroupId)) {
        groupMismatches.push({ tab: actualTab, tracked: trackedTab, lease });
      }
    }

    return {
      ...base,
      actualTabs,
      untrackedTabs,
      trackedMissingTabs,
      groupMismatches,
      summary: {
        actualTabs: actualTabs.length,
        trackedOpenTabs: openTrackedTabs.length,
        untrackedTabs: untrackedTabs.length,
        trackedMissingTabs: trackedMissingTabs.length,
        groupMismatches: groupMismatches.length,
      },
    };
  }

  async function readRuntimeConfig() {
    if (!extension.connected) return null;
    try {
      return await extension.call('runtime.config', {}, { timeoutMs: 5000, connectTimeoutMs: 1000 });
    } catch (error) {
      app.log.warn({ error, errorMessage: error?.message }, 'runtime config read failed');
      return null;
    }
  }

  async function enforcePlatformCooldown(platform, body = {}) {
    if (body.cooldown === false || body.platformCooldown === false) return { enabled: false, skipped: true, reason: 'request-disabled' };
    if (!readEnvFlag('BRS_PLATFORM_COOLDOWN_ENABLED', true)) return { enabled: false, skipped: true, reason: 'env-disabled' };
    const cooldownSeconds = platformCooldownSeconds(platform);
    if (cooldownSeconds <= 0) return { enabled: true, platform, cooldownSeconds, waitedMs: 0 };
    const key = String(platform || 'generic').toLowerCase();
    const now = Date.now();
    const last = platformLastActionAt.get(key) || 0;
    const waitMs = Math.max(0, last + cooldownSeconds * 1000 - now);
    if (waitMs > 0) {
      if (String(body.cooldownMode || 'wait').toLowerCase() === 'reject') {
        return { enabled: true, platform: key, cooldownSeconds, waitMs, rejected: true };
      }
      await sleep(waitMs);
    }
    platformLastActionAt.set(key, Date.now());
    return { enabled: true, platform: key, cooldownSeconds, waitedMs: waitMs };
  }

  function platformPacingStatus() {
    const platforms = ['reddit', 'facebook', 'linkedin', 'instagram', 'manualChallenge'];
    return {
      enabled: readEnvFlag('BRS_PLATFORM_COOLDOWN_ENABLED', true),
      cooldownSeconds: Object.fromEntries(platforms.map((platform) => [platform, platformCooldownSeconds(platform)])),
      lastActionAt: Object.fromEntries(Array.from(platformLastActionAt.entries()).map(([platform, timestamp]) => [platform, new Date(timestamp).toISOString()])),
    };
  }

  return Object.assign(app, {
    store,
    extension,
    sweepExpiredLeases,
  });
}

function isStickyAgentId(agentId, body = {}) {
  if (body.newLease === true || body.isolated === true || body.reuseLease === false) return false;
  if (body.reuseLease === true) return true;
  return !GENERIC_AGENT_IDS.has(String(agentId || '').trim().toLowerCase());
}

function urlsMatchForReuse(currentUrl, requestedUrl) {
  if (!currentUrl || !requestedUrl) return false;
  return String(currentUrl) === String(requestedUrl);
}

function normalizeTypeArgs(paramsOrText, text) {
  if (typeof paramsOrText === 'string') return { text: paramsOrText };
  if (text != null) return { ...(paramsOrText || {}), text };
  return paramsOrText || {};
}

function readRetryAttempts(body = {}) {
  if (body.maxAttempts != null) return Math.max(1, Math.min(5, Number(body.maxAttempts) || 1));
  if (body.retries != null) return Math.max(1, Math.min(5, (Number(body.retries) || 0) + 1));
  if (body.retry === true) return 2;
  return 1;
}

function validateParams(params = {}, schema = null) {
  if (!schema) return params;
  const source = params && typeof params === 'object' && !Array.isArray(params) ? { ...params } : {};
  const normalized = { ...source };
  const objectSchema = schema.type === 'object' || schema.properties ? schema : { type: 'object', properties: schema };
  const properties = objectSchema.properties || {};
  const required = new Set(objectSchema.required || []);
  const errors = [];

  for (const [key, definition] of Object.entries(properties)) {
    const rule = typeof definition === 'string' ? { type: definition } : (definition || {});
    if (normalized[key] == null && Object.prototype.hasOwnProperty.call(rule, 'default')) normalized[key] = rule.default;
    if (required.has(key) && normalized[key] == null) {
      errors.push(`${key} is required`);
      continue;
    }
    if (normalized[key] != null && rule.type && !matchesType(normalized[key], rule.type)) errors.push(`${key} must be ${rule.type}`);
    if (Array.isArray(rule.enum) && normalized[key] != null && !rule.enum.includes(normalized[key])) errors.push(`${key} must be one of ${rule.enum.join(', ')}`);
  }

  if (objectSchema.additionalProperties === false) {
    for (const key of Object.keys(normalized)) {
      if (!Object.prototype.hasOwnProperty.call(properties, key)) errors.push(`${key} is not allowed`);
    }
  }

  if (errors.length) {
    const error = new Error('invalid extractor params');
    error.details = errors;
    throw error;
  }
  return normalized;
}

function matchesType(value, type) {
  if (Array.isArray(type)) return type.some((item) => matchesType(value, item));
  if (type === 'array') return Array.isArray(value);
  if (type === 'integer') return Number.isInteger(value);
  if (type === 'number') return typeof value === 'number' && Number.isFinite(value);
  if (type === 'object') return value && typeof value === 'object' && !Array.isArray(value);
  if (type === 'boolean') return typeof value === 'boolean';
  if (type === 'string') return typeof value === 'string';
  return true;
}

function normalizeError(error) {
  return {
    name: error?.name || 'Error',
    message: error?.message || String(error),
    code: error?.code || null,
    stack: error?.stack ? String(error.stack).split('\n').slice(0, 12).join('\n') : null,
  };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, Number(ms) || 0)));
}

function sanitizeExtractorName(value) {
  const name = String(value).replace(/^\/+/, '');
  if (!/^[a-zA-Z0-9_.-]+\.extract\.js$/.test(name)) throw new Error('extractor must match <name>.extract.js');
  return name;
}

function inferDomain(url) {
  if (!url) return null;
  try { return new URL(url).hostname; } catch { return null; }
}

function sanitizeId(value) {
  return String(value).replace(/[^a-zA-Z0-9_.-]/g, '_').slice(0, 96);
}

function compactTitle(value) {
  return String(value).replace(/\s+/g, ' ').trim().slice(0, 48) || 'agent-task';
}

function readPositiveNumber(value, fallback) {
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? num : fallback;
}

function readNonNegativeNumber(value, fallback) {
  const num = Number(value);
  return Number.isFinite(num) && num >= 0 ? num : fallback;
}

function classifyActualTab(tab) {
  const url = String(tab.url || '');
  const systemLike = url === '' || url === 'about:blank' || url.startsWith('chrome://') || url.startsWith('devtools://') || url.startsWith('chrome-extension://');
  return {
    ...tab,
    owner: systemLike ? 'browser/system' : 'untracked-direct-cdp-or-human',
    severity: systemLike ? 'info' : 'warning',
  };
}

function stealthStatus(runtimeConfig = null, tlsGateway = null) {
  const tlsProxyServer = String(process.env.BRS_TLS_GATEWAY_PROXY_SERVER || '').trim();
  const browserProxyServer = String(process.env.BROWSER_PROXY_SERVER || '').trim();
  const extraHeaders = parseJsonObject(process.env.BRS_EXTRA_HTTP_HEADERS_JSON);
  const runtimeStealth = runtimeConfig?.stealth || {};
  const fingerprint = runtimeConfig?.fingerprint || null;
  const runtimeValue = (key, fallback) => Object.hasOwn(runtimeStealth, key) ? runtimeStealth[key] : fallback;
  const stealthMode = runtimeStealth.mode || String(process.env.BRS_STEALTH_MODE || (readEnvFlag('BRS_STEALTH_ENABLED', false) ? 'legacy-js' : 'trusted-real-browser'));
  const stealthEnabled = runtimeStealth.enabled ?? (stealthMode === 'legacy-js');
  return {
    mode: stealthMode,
    enabled: stealthEnabled,
    profile: runtimeStealth.profile || String(process.env.BRS_STEALTH_PROFILE || 'standard'),
    headersEnabled: runtimeStealth.headersEnabled ?? (stealthEnabled && readEnvFlag('BRS_FINGERPRINT_HEADERS_ENABLED', true)),
    patchesEnabled: runtimeStealth.patchesEnabled ?? (stealthEnabled && readEnvFlag('BRS_FINGERPRINT_PATCHES_ENABLED', true)),
    canvasNoise: runtimeStealth.canvasNoise ?? (stealthEnabled && readEnvFlag('BRS_CANVAS_NOISE_ENABLED', true)),
    audioNoise: runtimeStealth.audioNoise ?? (stealthEnabled && readEnvFlag('BRS_AUDIO_NOISE_ENABLED', true)),
    acceptLanguage: runtimeValue('acceptLanguage', String(process.env.BRS_ACCEPT_LANGUAGE || 'en-US,en;q=0.9')),
    locale: runtimeValue('locale', String(process.env.BRS_LOCALE || 'en-US')),
    timezone: runtimeValue('timezone', String(process.env.BRS_STEALTH_TIMEZONE || process.env.BROWSER_TIMEZONE || 'UTC')),
    platform: runtimeValue('platform', String(process.env.BRS_PLATFORM || '')),
    userAgent: runtimeStealth.userAgent ? 'configured' : (process.env.BRS_USER_AGENT ? 'configured' : 'default'),
    webgl: {
      vendor: runtimeValue('webglVendor', String(process.env.BRS_WEBGL_VENDOR || '')),
      renderer: runtimeValue('webglRenderer', String(process.env.BRS_WEBGL_RENDERER || '')),
    },
    hardware: {
      hardwareConcurrency: runtimeStealth.hardwareConcurrency ?? null,
      deviceMemory: runtimeStealth.deviceMemory ?? null,
      maxTouchPoints: runtimeStealth.maxTouchPoints ?? null,
    },
    fingerprint,
    extraHeaderKeys: runtimeStealth.extraHeaderKeys || Object.keys(extraHeaders),
    tlsGateway: {
      enabled: tlsGateway?.enabled ?? readEnvFlag('BRS_TLS_GATEWAY_ENABLED', false),
      configured: Boolean(tlsProxyServer),
      active: tlsGateway?.active ?? Boolean(readEnvFlag('BRS_TLS_GATEWAY_ENABLED', false) && tlsProxyServer && !browserProxyServer),
      healthOk: tlsGateway?.health?.ok ?? null,
    },
  };
}

function platformCooldownSeconds(platform) {
  const key = String(platform || 'generic').toLowerCase().replace(/[^a-z0-9]/g, '_');
  const defaults = {
    reddit: 45,
    facebook: 60,
    linkedin: 180,
    instagram: 240,
    manualchallenge: 300,
    manual_challenge: 300,
    generic: 0,
  };
  const envName = `BRS_PLATFORM_COOLDOWN_${key.toUpperCase()}_SECONDS`;
  return readNonNegativeNumber(process.env[envName], defaults[key] ?? 0);
}

async function tlsGatewayStatus() {
  const enabled = readEnvFlag('BRS_TLS_GATEWAY_ENABLED', false);
  const proxyServer = String(process.env.BRS_TLS_GATEWAY_PROXY_SERVER || '').trim();
  const browserProxyServer = String(process.env.BROWSER_PROXY_SERVER || '').trim();
  const baseUrl = String(process.env.BRS_TLS_GATEWAY_BASE_URL || process.env.TLS_GATEWAY_BASE_URL || '').trim();
  const healthUrl = String(process.env.BRS_TLS_GATEWAY_HEALTH_URL || '').trim() || gatewayUrl(baseUrl, process.env.BRS_TLS_GATEWAY_HEALTH_PATH || '/health');
  const statsUrl = String(process.env.BRS_TLS_GATEWAY_STATS_URL || '').trim() || gatewayUrl(baseUrl, process.env.BRS_TLS_GATEWAY_STATS_PATH || '/stats');
  const timeoutMs = readPositiveNumber(process.env.BRS_TLS_GATEWAY_TIMEOUT_MS, 1500);
  const status = {
    enabled,
    proxyConfigured: Boolean(proxyServer),
    baseConfigured: Boolean(baseUrl),
    active: Boolean(enabled && proxyServer && !browserProxyServer),
    overriddenByBrowserProxy: Boolean(browserProxyServer),
    health: { configured: Boolean(healthUrl), ok: null, url: redactUrl(healthUrl), error: null, data: null },
    stats: { configured: Boolean(statsUrl), ok: null, url: redactUrl(statsUrl), error: null, data: null },
  };
  if (!enabled) return status;
  if (healthUrl) {
    const health = await fetchJsonWithTimeout(healthUrl, timeoutMs);
    status.health = { ...status.health, ...health };
  }
  if (statsUrl) {
    const stats = await fetchJsonWithTimeout(statsUrl, timeoutMs);
    status.stats = { ...status.stats, ...stats };
  }
  return status;
}

function gatewayUrl(baseUrl, path) {
  if (!baseUrl) return null;
  try {
    return new URL(path || '/', baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`).href;
  } catch {
    return null;
  }
}

async function fetchJsonWithTimeout(url, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(1, Number(timeoutMs) || 1));
  try {
    const response = await fetch(url, { signal: controller.signal, headers: { accept: 'application/json' } });
    const text = await response.text();
    let data = text;
    try { data = text ? JSON.parse(text) : null; } catch {}
    return { ok: response.ok, status: response.status, data, error: response.ok ? null : `HTTP_${response.status}` };
  } catch (error) {
    return { ok: false, status: null, data: null, error: error?.name === 'AbortError' ? 'TIMEOUT' : (error?.message || String(error)) };
  } finally {
    clearTimeout(timer);
  }
}

function redactUrl(value) {
  if (!value) return null;
  try {
    const url = new URL(value);
    if (url.username) url.username = '***';
    if (url.password) url.password = '***';
    return url.toString();
  } catch {
    return null;
  }
}

function defaultPlatformUrl(platform) {
  const urls = {
    linkedin: 'https://www.linkedin.com/feed/',
    reddit: 'https://www.reddit.com/',
    facebook: 'https://www.facebook.com/',
    instagram: 'https://www.instagram.com/',
    generic: 'https://example.com/',
  };
  return urls[String(platform || '').toLowerCase()] || urls.generic;
}

function readEnvFlag(name, fallback = true) {
  const value = process.env[name];
  if (value == null || value === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(String(value).trim().toLowerCase());
}

function parseJsonObject(value) {
  if (!value) return {};
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function colorFor(seed) {
  const colors = ['grey', 'blue', 'red', 'yellow', 'green', 'pink', 'purple', 'cyan', 'orange'];
  let hash = 0;
  for (const ch of String(seed)) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
  return colors[hash % colors.length];
}

const isMainModule = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isMainModule) {
  const host = process.env.BROKER_HOST || '0.0.0.0';
  const port = Number(process.env.BROKER_PORT || 17890);
  const app = await buildBrokerApp();
  await app.listen({ host, port });
}
