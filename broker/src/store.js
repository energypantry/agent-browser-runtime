import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export class Store {
  constructor(dbPath) {
    mkdirSync(dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS leases (
        id TEXT PRIMARY KEY,
        agent_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        domain TEXT,
        mode TEXT NOT NULL,
        chrome_group_id INTEGER,
        title TEXT,
        color TEXT,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        last_active_at TEXT,
        idle_ttl_ms INTEGER,
        max_tabs INTEGER,
        released_at TEXT
      );
      CREATE TABLE IF NOT EXISTS tabs (
        id INTEGER PRIMARY KEY,
        lease_id TEXT NOT NULL,
        url TEXT,
        title TEXT,
        status TEXT NOT NULL,
        opener_tab_id INTEGER,
        is_primary INTEGER DEFAULT 0,
        created_at TEXT NOT NULL,
        closed_at TEXT,
        FOREIGN KEY (lease_id) REFERENCES leases(id)
      );
      CREATE TABLE IF NOT EXISTS artifacts (
        id TEXT PRIMARY KEY,
        lease_id TEXT,
        tab_id INTEGER,
        kind TEXT NOT NULL,
        path TEXT NOT NULL,
        mime_type TEXT,
        bytes INTEGER,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS jobs (
        id TEXT PRIMARY KEY,
        lease_id TEXT,
        agent_id TEXT,
        task_id TEXT,
        kind TEXT NOT NULL,
        status TEXT NOT NULL,
        url TEXT,
        extractor TEXT,
        attempts INTEGER DEFAULT 0,
        max_attempts INTEGER DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        finished_at TEXT,
        error TEXT
      );
      CREATE TABLE IF NOT EXISTS job_logs (
        id TEXT PRIMARY KEY,
        job_id TEXT NOT NULL,
        level TEXT NOT NULL,
        event TEXT NOT NULL,
        data TEXT,
        created_at TEXT NOT NULL,
        FOREIGN KEY (job_id) REFERENCES jobs(id)
      );
    `);
    this.#migrate();
  }

  #migrate() {
    const leaseCols = new Set(this.db.prepare('PRAGMA table_info(leases)').all().map((row) => row.name));
    if (!leaseCols.has('last_active_at')) this.db.exec('ALTER TABLE leases ADD COLUMN last_active_at TEXT');
    if (!leaseCols.has('idle_ttl_ms')) this.db.exec('ALTER TABLE leases ADD COLUMN idle_ttl_ms INTEGER');
    if (!leaseCols.has('max_tabs')) this.db.exec('ALTER TABLE leases ADD COLUMN max_tabs INTEGER');

    const tabCols = new Set(this.db.prepare('PRAGMA table_info(tabs)').all().map((row) => row.name));
    if (!tabCols.has('opener_tab_id')) this.db.exec('ALTER TABLE tabs ADD COLUMN opener_tab_id INTEGER');
    if (!tabCols.has('is_primary')) this.db.exec('ALTER TABLE tabs ADD COLUMN is_primary INTEGER DEFAULT 0');

    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_leases_agent_status ON leases(agent_id, status, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_tabs_lease_status ON tabs(lease_id, status, created_at ASC);
    `);
  }

  createLease(lease) {
    const lastActiveAt = lease.lastActiveAt || lease.createdAt;
    this.db.prepare(`INSERT INTO leases
      (id, agent_id, task_id, domain, mode, chrome_group_id, title, color, status, created_at, expires_at, last_active_at, idle_ttl_ms, max_tabs)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(
        lease.id,
        lease.agentId,
        lease.taskId,
        lease.domain ?? null,
        lease.mode,
        lease.chromeGroupId ?? null,
        lease.title ?? null,
        lease.color ?? null,
        lease.status,
        lease.createdAt,
        lease.expiresAt,
        lastActiveAt,
        lease.idleTtlMs ?? null,
        lease.maxTabs ?? null,
      );
    return this.getLease(lease.id);
  }

  updateLease(id, patch) {
    const fields = [];
    const args = [];
    const mapping = {
      agentId: 'agent_id',
      taskId: 'task_id',
      chromeGroupId: 'chrome_group_id',
      createdAt: 'created_at',
      expiresAt: 'expires_at',
      lastActiveAt: 'last_active_at',
      idleTtlMs: 'idle_ttl_ms',
      maxTabs: 'max_tabs',
      releasedAt: 'released_at',
    };
    for (const [key, value] of Object.entries(patch)) {
      const column = mapping[key] || key.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
      fields.push(`${column} = ?`);
      args.push(value);
    }
    if (!fields.length) return this.getLease(id);
    args.push(id);
    this.db.prepare(`UPDATE leases SET ${fields.join(', ')} WHERE id = ?`).run(...args);
    return this.getLease(id);
  }

  touchLease(id, { ttlMs = null, nowMs = Date.now() } = {}) {
    const existing = this.getLease(id);
    if (!existing || existing.status !== 'allocated') return existing;
    const nowIso = new Date(nowMs).toISOString();
    let expiresAt = existing.expiresAt;
    if (ttlMs && Number.isFinite(Number(ttlMs)) && Number(ttlMs) > 0) {
      const candidateMs = nowMs + Number(ttlMs);
      const currentMs = Date.parse(existing.expiresAt || '') || 0;
      if (candidateMs > currentMs) expiresAt = new Date(candidateMs).toISOString();
    }
    this.db.prepare('UPDATE leases SET last_active_at = ?, expires_at = ? WHERE id = ?').run(nowIso, expiresAt, id);
    return this.getLease(id);
  }

  updateLeaseGroup(id, chromeGroupId) {
    this.db.prepare('UPDATE leases SET chrome_group_id = ? WHERE id = ?').run(chromeGroupId, id);
  }

  releaseLease(id, status = 'released') {
    this.db.prepare('UPDATE leases SET status = ?, released_at = ? WHERE id = ?').run(status, new Date().toISOString(), id);
  }

  getLease(id) {
    return mapLease(this.db.prepare('SELECT * FROM leases WHERE id = ?').get(id));
  }

  findActiveLeaseByAgent(agentId, { mode = null } = {}) {
    if (!agentId) return null;
    const row = mode
      ? this.db.prepare("SELECT * FROM leases WHERE agent_id = ? AND status = 'allocated' AND mode = ? ORDER BY created_at DESC LIMIT 1").get(String(agentId), String(mode))
      : this.db.prepare("SELECT * FROM leases WHERE agent_id = ? AND status = 'allocated' ORDER BY created_at DESC LIMIT 1").get(String(agentId));
    return mapLease(row);
  }

  findActiveLeaseByChromeGroupId(chromeGroupId) {
    if (chromeGroupId == null || Number(chromeGroupId) < 0) return null;
    return mapLease(
      this.db.prepare("SELECT * FROM leases WHERE chrome_group_id = ? AND status = 'allocated' ORDER BY created_at DESC LIMIT 1").get(Number(chromeGroupId)),
    );
  }

  listLeases({ activeOnly = false, agentId = null } = {}) {
    const where = [];
    const args = [];
    if (activeOnly) where.push("status = 'allocated'");
    if (agentId) {
      where.push('agent_id = ?');
      args.push(String(agentId));
    }
    const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const limit = activeOnly ? '' : 'LIMIT 200';
    const sql = `SELECT * FROM leases ${clause} ORDER BY created_at DESC ${limit}`;
    return this.db.prepare(sql).all(...args).map(mapLease);
  }

  addTab(tab) {
    const existingOpen = this.listOpenTabs(tab.leaseId);
    const isPrimary = tab.isPrimary != null ? (tab.isPrimary ? 1 : 0) : (existingOpen.length === 0 ? 1 : 0);
    this.db.prepare(`INSERT OR REPLACE INTO tabs (id, lease_id, url, title, status, opener_tab_id, is_primary, created_at, closed_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(
        tab.id,
        tab.leaseId,
        tab.url ?? null,
        tab.title ?? null,
        tab.status,
        tab.openerTabId ?? null,
        isPrimary,
        tab.createdAt,
        tab.closedAt ?? null,
      );
  }

  getTab(tabId) {
    return mapTab(this.db.prepare('SELECT * FROM tabs WHERE id = ?').get(tabId));
  }

  updateTab(tabId, patch) {
    const fields = [];
    const args = [];
    for (const [key, value] of Object.entries(patch)) {
      const column = key.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
      fields.push(`${column} = ?`);
      args.push(value);
    }
    if (!fields.length) return;
    args.push(tabId);
    this.db.prepare(`UPDATE tabs SET ${fields.join(', ')} WHERE id = ?`).run(...args);
  }

  closeTab(tabId) {
    this.db.prepare('UPDATE tabs SET status = ?, closed_at = ? WHERE id = ?').run('closed', new Date().toISOString(), tabId);
  }

  listTabs(leaseId = null) {
    const rows = leaseId
      ? this.db.prepare('SELECT * FROM tabs WHERE lease_id = ? ORDER BY created_at DESC').all(leaseId)
      : this.db.prepare('SELECT * FROM tabs ORDER BY created_at DESC LIMIT 300').all();
    return rows.map(mapTab);
  }

  listOpenTabs(leaseId = null) {
    const rows = leaseId
      ? this.db.prepare("SELECT * FROM tabs WHERE lease_id = ? AND status != 'closed' ORDER BY is_primary DESC, created_at ASC, id ASC").all(leaseId)
      : this.db.prepare("SELECT * FROM tabs WHERE status != 'closed' ORDER BY is_primary DESC, created_at ASC, id ASC").all();
    return rows.map(mapTab);
  }

  addArtifact(artifact) {
    this.db.prepare(`INSERT INTO artifacts (id, lease_id, tab_id, kind, path, mime_type, bytes, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(artifact.id, artifact.leaseId ?? null, artifact.tabId ?? null, artifact.kind, artifact.path, artifact.mimeType ?? null, artifact.bytes ?? null, artifact.createdAt);
  }

  getArtifact(id) {
    return mapArtifact(this.db.prepare('SELECT * FROM artifacts WHERE id = ?').get(id));
  }

  listArtifacts({ leaseId = null, kind = null, limit = 300, before = null } = {}) {
    const where = [];
    const args = [];
    if (leaseId) { where.push('lease_id = ?'); args.push(leaseId); }
    if (kind) { where.push('kind = ?'); args.push(kind); }
    if (before) { where.push('created_at < ?'); args.push(before); }
    const sql = `SELECT * FROM artifacts ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC LIMIT ?`;
    const rows = this.db.prepare(sql).all(...args, Math.max(1, Math.min(1000, Number(limit) || 300)));
    return rows.map(mapArtifact);
  }

  deleteArtifact(id) {
    this.db.prepare('DELETE FROM artifacts WHERE id = ?').run(id);
  }

  createJob(job) {
    this.db.prepare(`INSERT INTO jobs
      (id, lease_id, agent_id, task_id, kind, status, url, extractor, attempts, max_attempts, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(job.id, job.leaseId ?? null, job.agentId ?? null, job.taskId ?? null, job.kind, job.status, job.url ?? null, job.extractor ?? null, job.attempts ?? 0, job.maxAttempts ?? 1, job.createdAt, job.updatedAt);
    return job;
  }

  updateJob(id, patch) {
    const fields = [];
    const args = [];
    const mapping = { leaseId: 'lease_id', agentId: 'agent_id', taskId: 'task_id', maxAttempts: 'max_attempts', finishedAt: 'finished_at' };
    for (const [key, value] of Object.entries(patch)) {
      const column = mapping[key] || key.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
      fields.push(`${column} = ?`);
      args.push(value);
    }
    fields.push('updated_at = ?');
    args.push(new Date().toISOString(), id);
    this.db.prepare(`UPDATE jobs SET ${fields.join(', ')} WHERE id = ?`).run(...args);
  }

  getJob(id) {
    return mapJob(this.db.prepare('SELECT * FROM jobs WHERE id = ?').get(id));
  }

  listJobs({ status = null, limit = 100 } = {}) {
    const capped = Math.max(1, Math.min(500, Number(limit) || 100));
    const rows = status
      ? this.db.prepare('SELECT * FROM jobs WHERE status = ? ORDER BY created_at DESC LIMIT ?').all(status, capped)
      : this.db.prepare('SELECT * FROM jobs ORDER BY created_at DESC LIMIT ?').all(capped);
    return rows.map(mapJob);
  }

  addJobLog(log) {
    this.db.prepare(`INSERT INTO job_logs (id, job_id, level, event, data, created_at)
      VALUES (?, ?, ?, ?, ?, ?)`)
      .run(log.id, log.jobId, log.level, log.event, log.data == null ? null : JSON.stringify(log.data), log.createdAt);
  }

  listJobLogs(jobId) {
    return this.db.prepare('SELECT * FROM job_logs WHERE job_id = ? ORDER BY created_at ASC').all(jobId).map(mapJobLog);
  }
}

function mapLease(row) {
  if (!row) return null;
  return {
    id: row.id,
    agentId: row.agent_id,
    taskId: row.task_id,
    domain: row.domain,
    mode: row.mode,
    chromeGroupId: row.chrome_group_id,
    title: row.title,
    color: row.color,
    status: row.status,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    lastActiveAt: row.last_active_at || row.created_at,
    idleTtlMs: row.idle_ttl_ms ?? null,
    maxTabs: row.max_tabs ?? null,
    releasedAt: row.released_at,
  };
}

function mapTab(row) {
  if (!row) return null;
  return {
    id: row.id,
    leaseId: row.lease_id,
    url: row.url,
    title: row.title,
    status: row.status,
    openerTabId: row.opener_tab_id ?? null,
    isPrimary: Boolean(row.is_primary),
    createdAt: row.created_at,
    closedAt: row.closed_at,
  };
}

function mapArtifact(row) {
  return {
    id: row.id,
    leaseId: row.lease_id,
    tabId: row.tab_id,
    kind: row.kind,
    path: row.path,
    mimeType: row.mime_type,
    bytes: row.bytes,
    createdAt: row.created_at,
  };
}


function mapJob(row) {
  if (!row) return null;
  return {
    id: row.id,
    leaseId: row.lease_id,
    agentId: row.agent_id,
    taskId: row.task_id,
    kind: row.kind,
    status: row.status,
    url: row.url,
    extractor: row.extractor,
    attempts: row.attempts,
    maxAttempts: row.max_attempts,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    finishedAt: row.finished_at,
    error: row.error,
  };
}

function mapJobLog(row) {
  return {
    id: row.id,
    jobId: row.job_id,
    level: row.level,
    event: row.event,
    data: row.data ? JSON.parse(row.data) : null,
    createdAt: row.created_at,
  };
}
