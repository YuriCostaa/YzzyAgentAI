import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { QuotaInfo } from './types.ts';

export interface RunRow {
  task: string;
  phase: string;
  category: string;
  complexity: number;
  provider: string;
  model: string;
  effort: string;
  tokensIn: number;
  tokensOut: number;
  costUsd: number | null;
  status: string;
  durationMs: number;
  estimated: boolean;
  runId?: string;
  profile?: string;
  tier?: string;
  policyId?: string;
  quotaGroup?: string;
  fallbackFrom?: string;
  returnedChars?: number;
  savedEst?: number;
  outputPath?: string;
  readonlyViolation?: boolean;
  source?: string;
}

export interface JobRow {
  id: string;
  status: 'running' | 'done' | 'error' | 'cancelled' | 'landed' | 'discarded';
  kind: string;
  mode: string;
  cwd: string;
  repo?: string | null;
  worktree?: string | null;
  base?: string | null;
  conversation?: string | null;
  model?: string | null;
  pid?: number | null;
  started: number;
  finished?: number | null;
  result?: string | null;
}

const RUN_COLS: Array<[string, string]> = [
  ['run_id', 'TEXT'], ['profile', 'TEXT'], ['tier', 'TEXT'], ['policy_id', 'TEXT'], ['quota_group', 'TEXT'],
  ['fallback_from', 'TEXT'], ['returned_chars', 'INTEGER'], ['saved_est', 'INTEGER'], ['output_path', 'TEXT'],
  ['readonly_violation', 'INTEGER'], ['source', 'TEXT'],
];

export class Ledger {
  private db: DatabaseSync;

  constructor(path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path, { timeout: 8000 });
    if (path !== ':memory:') this.db.exec('PRAGMA journal_mode=WAL;');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS runs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts INTEGER NOT NULL,
        task TEXT, phase TEXT, category TEXT, complexity INTEGER,
        provider TEXT, model TEXT, effort TEXT,
        tokens_in INTEGER, tokens_out INTEGER, cost_usd REAL,
        status TEXT, duration_ms INTEGER, estimated INTEGER
      );
      CREATE TABLE IF NOT EXISTS cooldown (provider TEXT PRIMARY KEY, until INTEGER NOT NULL, reason TEXT);
      CREATE TABLE IF NOT EXISTS quota (grp TEXT PRIMARY KEY, remaining REAL NOT NULL, reset_at TEXT, ts INTEGER NOT NULL, raw TEXT);
      CREATE TABLE IF NOT EXISTS jobs (
        id TEXT PRIMARY KEY, status TEXT NOT NULL, kind TEXT, mode TEXT, cwd TEXT, repo TEXT, worktree TEXT, base TEXT,
        conversation TEXT, model TEXT, pid INTEGER, started INTEGER NOT NULL, finished INTEGER, result TEXT
      );
      CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT);
    `);
    const have = new Set((this.db.prepare('PRAGMA table_info(runs)').all() as any[]).map((r) => r.name));
    for (const [c, t] of RUN_COLS) if (!have.has(c)) this.db.exec(`ALTER TABLE runs ADD COLUMN ${c} ${t}`);
  }

  record(r: RunRow): void {
    this.db
      .prepare(
        `INSERT INTO runs (ts,task,phase,category,complexity,provider,model,effort,tokens_in,tokens_out,cost_usd,status,duration_ms,estimated,
           run_id,profile,tier,policy_id,quota_group,fallback_from,returned_chars,saved_est,output_path,readonly_violation,source)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        Date.now(), r.task.slice(0, 200), r.phase, r.category, r.complexity, r.provider, r.model, r.effort,
        r.tokensIn, r.tokensOut, r.costUsd, r.status, Math.round(r.durationMs), r.estimated ? 1 : 0,
        r.runId ?? null, r.profile ?? null, r.tier ?? null, r.policyId ?? null, r.quotaGroup ?? null, r.fallbackFrom ?? null,
        r.returnedChars ?? null, r.savedEst ?? null, r.outputPath ?? null, r.readonlyViolation ? 1 : 0, r.source ?? null,
      );
  }

  /** Pausa um provedor/grupo/modelo. Nunca encurta uma pausa maior já registrada. */
  setCooldown(key: string, minutes: number, reason: string, untilMs?: number): number {
    const until = untilMs ?? Date.now() + minutes * 60_000;
    this.db
      .prepare('INSERT INTO cooldown (provider, until, reason) VALUES (?,?,?) ON CONFLICT(provider) DO UPDATE SET reason=CASE WHEN excluded.until>until THEN excluded.reason ELSE reason END, until=MAX(until, excluded.until)')
      .run(key, until, reason.slice(0, 200));
    return until;
  }

  cooling(now = Date.now()): Map<string, { until: number; reason: string }> {
    const rows = this.db.prepare('SELECT provider, until, reason FROM cooldown WHERE until > ?').all(now) as any[];
    return new Map(rows.map((r) => [r.provider as string, { until: r.until as number, reason: r.reason as string }]));
  }

  clearCooldown(key?: string): void {
    if (key) this.db.prepare('DELETE FROM cooldown WHERE provider=?').run(key);
    else this.db.exec('DELETE FROM cooldown');
  }

  setQuota(grp: string, remaining: number, resetAt: string | null, raw?: string): void {
    this.db
      .prepare('INSERT INTO quota (grp, remaining, reset_at, ts, raw) VALUES (?,?,?,?,?) ON CONFLICT(grp) DO UPDATE SET remaining=excluded.remaining, reset_at=excluded.reset_at, ts=excluded.ts, raw=excluded.raw')
      .run(grp, remaining, resetAt, Date.now(), raw ?? null);
  }

  quota(): Map<string, QuotaInfo> {
    const rows = this.db.prepare('SELECT grp, remaining, reset_at, ts FROM quota').all() as any[];
    return new Map(rows.map((r) => [r.grp as string, { remaining: r.remaining as number, resetAt: (r.reset_at as string) ?? undefined, ts: r.ts as number }]));
  }

  get(k: string): string | null {
    const r = this.db.prepare('SELECT v FROM kv WHERE k=?').get(k) as any;
    return r ? (r.v as string) : null;
  }

  set(k: string, v: string | null): void {
    if (v === null) this.db.prepare('DELETE FROM kv WHERE k=?').run(k);
    else this.db.prepare('INSERT INTO kv (k, v) VALUES (?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v').run(k, v);
  }

  upsertJob(j: JobRow): void {
    this.db
      .prepare(
        `INSERT INTO jobs (id,status,kind,mode,cwd,repo,worktree,base,conversation,model,pid,started,finished,result) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
         ON CONFLICT(id) DO UPDATE SET status=excluded.status, worktree=excluded.worktree, base=excluded.base, conversation=excluded.conversation,
           model=excluded.model, pid=excluded.pid, finished=excluded.finished, result=excluded.result`,
      )
      .run(j.id, j.status, j.kind, j.mode, j.cwd, j.repo ?? null, j.worktree ?? null, j.base ?? null, j.conversation ?? null, j.model ?? null, j.pid ?? null, j.started, j.finished ?? null, j.result ?? null);
  }

  job(id: string): JobRow | null {
    return (this.db.prepare('SELECT * FROM jobs WHERE id=?').get(id) as any) ?? null;
  }

  /** Job ativo de escrita no mesmo repositório (lock de escrita por repo). */
  runningWriteJob(repo: string): JobRow | null {
    return (this.db.prepare("SELECT * FROM jobs WHERE repo=? AND mode='write' AND status='running' AND started > ?").get(repo, Date.now() - 3 * 3600_000) as any) ?? null;
  }

  countRunning(sinceMs = Date.now() - 3600_000): number {
    return (this.db.prepare("SELECT COUNT(*) n FROM jobs WHERE status='running' AND started > ?").get(sinceMs) as any).n as number;
  }

  /** Conversa registrada pelo yzzy (só essas podem ser retomadas). */
  jobByConversation(conv: string): JobRow | null {
    return (this.db.prepare('SELECT * FROM jobs WHERE conversation=? ORDER BY started DESC LIMIT 1').get(conv) as any) ?? null;
  }

  /** Totais desde `sinceMs` agrupados por provedor/modelo. */
  summary(sinceMs: number): Array<{ provider: string; model: string; runs: number; tin: number; tout: number; cost: number; failures: number; saved: number }> {
    return this.db
      .prepare(
        `SELECT provider, model, COUNT(*) runs, SUM(tokens_in) tin, SUM(tokens_out) tout,
                COALESCE(SUM(cost_usd),0) cost, SUM(status!='ok') failures, COALESCE(SUM(saved_est),0) saved
         FROM runs WHERE ts >= ? GROUP BY provider, model ORDER BY tin+tout DESC`,
      )
      .all(sinceMs) as any[];
  }

  savedSince(sinceMs: number): number {
    return ((this.db.prepare('SELECT COALESCE(SUM(saved_est),0) s FROM runs WHERE ts >= ?').get(sinceMs) as any).s as number) ?? 0;
  }

  recent(n: number): any[] {
    return this.db
      .prepare('SELECT ts, phase, source, profile, category, tier, policy_id, provider, model, effort, status, tokens_in, tokens_out, saved_est, returned_chars, fallback_from, run_id, task FROM runs ORDER BY id DESC LIMIT ?')
      .all(n) as any[];
  }

  close(): void {
    this.db.close();
  }
}
