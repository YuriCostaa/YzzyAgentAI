import { join } from 'node:path';
import { loadConfig, dataDir } from '../config.ts';
import { Ledger } from '../ledger.ts';
import { probeCached } from '../probe.ts';
import type { Deps } from '../service.ts';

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
