import { join } from 'node:path';
import { loadConfig, dataDir } from '../config.ts';
import { Ledger } from '../ledger.ts';
import { probeCached } from '../probe.ts';
import { chainForTier, claudeBusy, resolveChain } from '../router.ts';
import type { Deps } from '../service.ts';
import type { Tier } from '../types.ts';

export async function readStdin(timeoutMs = 3000): Promise<any> {
  return new Promise((resolve) => {
    let s = '';
    const t = setTimeout(() => resolve(safe(s)), timeoutMs);
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (d) => (s += d));
    process.stdin.on('end', () => {
      clearTimeout(t);
      resolve(safe(s));
    });
    process.stdin.on('error', () => resolve({}));
  });
}
const safe = (s: string) => {
  try {
    return JSON.parse(s.replace(/^﻿/, '') || '{}');
  } catch {
    return {};
  }
};

/** Deps sem spawn de processos (hooks precisam ser rápidos): usa o cache do ledger. */
export async function hookDeps(): Promise<Deps> {
  const cfg = loadConfig();
  const ledger = new Ledger(process.env.YZZY_DB ?? join(dataDir(cfg.home), 'ledger.sqlite'));
  const avail = await probeCached(cfg, ledger, { noSpawn: true });
  return { cfg, ledger, avail, adapters: {} };
}

export function emit(event: string, additionalContext: string): void {
  if (!additionalContext) return;
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: event, additionalContext } }));
}

export interface PreToolDecision {
  permissionDecision?: 'allow' | 'deny' | 'ask';
  permissionDecisionReason?: string;
  additionalContext?: string;
}

export function emitPreTool(out: PreToolDecision | null): void {
  if (!out) return;
  const hookSpecificOutput: Record<string, string> = { hookEventName: 'PreToolUse' };
  if (out.permissionDecision) hookSpecificOutput.permissionDecision = out.permissionDecision;
  if (out.permissionDecisionReason) hookSpecificOutput.permissionDecisionReason = out.permissionDecisionReason;
  if (out.additionalContext) hookSpecificOutput.additionalContext = out.additionalContext;
  process.stdout.write(JSON.stringify({ hookSpecificOutput }));
}

export interface QuotaSnap {
  text: string;
  busy: boolean;
  claudePct: number | null;
}

export function quotaSnap(d: Deps): QuotaSnap {
  const q = d.ledger.quota();
  const pct = (k: string) => {
    const v = q.get(k);
    return v ? Math.round(v.remaining * 100) : null;
  };
  const gem = pct('agy:gemini');
  const tp = pct('agy:third-party');
  const cl = pct('claude:sub');
  const parts = [
    `agy ${gem === null ? '?' : `${gem}%`}`,
    tp === null ? '' : `3p ${tp}%`,
    `Claude livre ${cl === null ? '?' : `${cl}%`}`,
  ].filter(Boolean);
  const busy = claudeBusy({ cfg: d.cfg, avail: d.avail, cooling: d.ledger.cooling(), quota: q });
  return { text: parts.join(' · '), busy, claudePct: cl };
}

/** Verifica se o provedor externo (não-claude) está realmente utilizável em ao menos um dos tiers dados. */
export function hasExternalStep(d: Deps, tiers: Tier[]): boolean {
  const cooling = d.ledger.cooling();
  const quota = d.ledger.quota();
  for (const tier of tiers) {
    const { usable } = resolveChain(chainForTier(tier, d.cfg), { cfg: d.cfg, avail: d.avail, cooling, quota, tier });
    if (usable.some((s) => s.provider !== 'claude')) return true;
  }
  return false;
}
