import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { Provider } from './types.ts';

export interface RunRow {
  task: string;
  phase: string;
  category: string;
  complexity: number;
  provider: Provider;
  model: string;
  effort: string;
  tokensIn: number;
  tokensOut: number;
  costUsd: number | null;
  status: string;
  durationMs: number;
  estimated: boolean;
}

export class Ledger {
  private db: DatabaseSync;

  constructor(path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path, { timeout: 5000 });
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
      CREATE TABLE IF NOT EXISTS cooldown (
        provider TEXT PRIMARY KEY, until INTEGER NOT NULL, reason TEXT
      );
    `);
  }

  record(r: RunRow): void {
    this.db
      .prepare(
        `INSERT INTO runs (ts,task,phase,category,complexity,provider,model,effort,tokens_in,tokens_out,cost_usd,status,duration_ms,estimated)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        Date.now(), r.task.slice(0, 200), r.phase, r.category, r.complexity, r.provider, r.model, r.effort,
        r.tokensIn, r.tokensOut, r.costUsd, r.status, Math.round(r.durationMs), r.estimated ? 1 : 0,
      );
  }

  setCooldown(provider: Provider, minutes: number, reason: string): number {
    const until = Date.now() + minutes * 60_000;
    this.db
      .prepare('INSERT INTO cooldown (provider, until, reason) VALUES (?,?,?) ON CONFLICT(provider) DO UPDATE SET reason=CASE WHEN excluded.until>until THEN excluded.reason ELSE reason END, until=MAX(until, excluded.until)')
      .run(provider, until, reason.slice(0, 200));
    return until;
  }

  cooling(now = Date.now()): Map<Provider, { until: number; reason: string }> {
    const rows = this.db.prepare('SELECT provider, until, reason FROM cooldown WHERE until > ?').all(now) as any[];
    return new Map(rows.map((r) => [r.provider as Provider, { until: r.until as number, reason: r.reason as string }]));
  }

  clearCooldown(provider?: Provider): void {
    if (provider) this.db.prepare('DELETE FROM cooldown WHERE provider=?').run(provider);
    else this.db.exec('DELETE FROM cooldown');
  }

  /** Totais desde `sinceMs` agrupados por provedor/modelo. */
  summary(sinceMs: number): Array<{ provider: string; model: string; runs: number; tin: number; tout: number; cost: number; failures: number }> {
    return this.db
      .prepare(
        `SELECT provider, model, COUNT(*) runs, SUM(tokens_in) tin, SUM(tokens_out) tout,
                COALESCE(SUM(cost_usd),0) cost, SUM(status!='ok') failures
         FROM runs WHERE ts >= ? GROUP BY provider, model ORDER BY tin+tout DESC`,
      )
      .all(sinceMs) as any[];
  }

  close(): void {
    this.db.close();
  }
}
