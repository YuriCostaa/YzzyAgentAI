import type { Cfg, QuotaInfo } from './types.ts';
import type { Ledger } from './ledger.ts';
import { binCmd, capture } from './proc.ts';

export interface UsageGroup {
  name: string;
  buckets: Array<{ id: string; window: string; remaining: number; resetAt?: string; description?: string }>;
}

/** Reset vazio, zero ou epoch (ex.: 1970-01-01, que o agy devolve sem dado) vira ausente. */
export function validReset(r: unknown): string | undefined {
  if (r == null) return undefined;
  const s = String(r).trim();
  if (!s) return undefined;
  const n = Number(s);
  const dt = Number.isFinite(n) ? new Date(n < 1e12 ? n * 1000 : n) : new Date(s);
  return Number.isNaN(dt.getTime()) || dt.getUTCFullYear() < 2000 ? undefined : s;
}

/** Interpreta `agy usage --json` (formato do 1.5.22+; testado no 1.5.25). Aceita também a linha de texto tabulada. */
export function parseAgyUsage(out: string): UsageGroup[] {
  const s = out.trim().replace(/^﻿/, '');
  const jsonStart = s.indexOf('{');
  if (jsonStart >= 0) {
    try {
      const o = JSON.parse(s.slice(jsonStart));
      const groups = o?.command?.data?.groups ?? o?.groups;
      if (Array.isArray(groups))
        return groups.map((g: any) => ({
          name: String(g.name),
          buckets: (g.buckets ?? []).map((b: any) => ({
            id: String(b.id ?? b.name),
            window: String(b.window ?? ''),
            remaining: Number(b.remaining_fraction ?? 0),
            resetAt: validReset(b.reset_time),
            description: b.description,
          })),
        }));
    } catch {
      /* cai no formato texto */
    }
  }
  // texto: "Gemini Models\tWeekly Limit Remaining\t63%\t2026-12-14T13:28:38Z"
  const groups = new Map<string, UsageGroup>();
  for (const line of s.split(/\r?\n/)) {
    const [name, bucket, p, reset] = line.split('\t');
    const m = p?.match(/(\d+(?:\.\d+)?)%/);
    if (!name || !m) continue;
    const g = groups.get(name) ?? { name, buckets: [] };
    g.buckets.push({ id: bucket, window: /week/i.test(bucket) ? 'weekly' : '', remaining: Number(m[1]) / 100, resetAt: validReset(reset) });
    groups.set(name, g);
  }
  return [...groups.values()];
}

/** Converte os grupos do agy nos grupos do catálogo (menor fração entre os buckets; reset do bucket mais restritivo). */
export function mapUsage(groups: UsageGroup[], cfg: Cfg): Map<string, { remaining: number; resetAt?: string; unmapped?: boolean }> {
  const out = new Map<string, { remaining: number; resetAt?: string; unmapped?: boolean }>();
  for (const g of groups) {
    if (!g.buckets.length) continue;
    const worst = g.buckets.reduce((a, b) => (b.remaining < a.remaining ? b : a));
    const key = Object.entries(cfg.catalog.quotaGroups).find(([, q]) => q.provider === 'agy' && q.usageGroup?.toLowerCase() === g.name.toLowerCase())?.[0];
    out.set(key ?? `agy:?${g.name}`, { remaining: worst.remaining, resetAt: worst.resetAt, unmapped: !key });
  }
  return out;
}

const TTL_MS = 5 * 60_000;

/** Snapshot de cota: usa o cache do ledger (5 min) e só então consulta `agy usage --json` (não gasta cota). */
export async function refreshQuota(cfg: Cfg, ledger: Ledger, opts: { force?: boolean; agyInstalled?: boolean } = {}): Promise<Map<string, QuotaInfo>> {
  const cached = ledger.quota();
  const agyGroups = Object.entries(cfg.catalog.quotaGroups).filter(([, q]) => q.provider === 'agy').map(([k]) => k);
  const fresh = agyGroups.some((k) => cached.has(k) && Date.now() - cached.get(k)!.ts < TTL_MS);
  if (opts.agyInstalled !== false && (opts.force || !fresh)) {
    try {
      const r = await capture(binCmd('agy'), ['usage', '--json'], 20000);
      if (r.code === 0) {
        for (const [k, v] of mapUsage(parseAgyUsage(r.out), cfg)) ledger.setQuota(k, v.remaining, v.resetAt ?? null);
      }
    } catch {
      /* sem agy: mantém o cache */
    }
  }
  return ledger.quota();
}

/** Registra a cota do Claude a partir do JSON que a statusline recebe (rate_limits.five_hour/seven_day). */
export function recordClaudeRateLimits(statusJson: any, ledger: Ledger): { fiveHour?: number; sevenDay?: number } | null {
  const rl = statusJson?.rate_limits;
  if (!rl) return null;
  const five = Number(rl.five_hour?.used_percentage);
  const seven = Number(rl.seven_day?.used_percentage);
  const used = Math.max(Number.isFinite(five) ? five : 0, Number.isFinite(seven) ? seven : 0);
  const reset = (Number.isFinite(five) && five >= (Number.isFinite(seven) ? seven : 0) ? rl.five_hour?.resets_at : rl.seven_day?.resets_at) ?? null;
  ledger.setQuota('claude:sub', Math.max(0, 1 - used / 100), reset == null ? null : String(reset), JSON.stringify(rl).slice(0, 500));
  return { fiveHour: Number.isFinite(five) ? five : undefined, sevenDay: Number.isFinite(seven) ? seven : undefined };
}
