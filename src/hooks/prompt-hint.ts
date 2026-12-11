// Hook UserPromptSubmit: classificador local (0 token) → diretiva curta para o maestro. Nunca bloqueia.
import { readStdin, hookDeps, emit, quotaSnap } from './common.ts';
import { decideDelegation } from '../service.ts';
import { claudeFallbackFor, label, modelArg } from '../router.ts';
import type { Deps } from '../service.ts';

export function hintFor(prompt: string, d: Deps): string {
  const pol = d.cfg.policy;
  if (pol.hints.mode === 'off') return '';
  const p = prompt.trim();
  if (p.startsWith('/')) return ''; // slash command
  const forcedClaude = /^@claude\b/i.test(p);
  if (forcedClaude || p.length < pol.hints.minPromptChars) return '';
  const dec = decideDelegation({ task: p }, d, d.ledger.quota());
  if (dec.never) return `[yzzy] ${dec.never}.`;
  const head = dec.usable[0];
  const snap = quotaSnap(d);
  const strict = pol.hints.mode === 'strict' || snap.busy;
  const warn = snap.busy ? ' ⚠ COTA CLAUDE BAIXA:' : '';
  let msg: string;
  if (head && head.provider !== 'claude') {
    const call = `yzzy_delegate kind=${dec.category}${dec.mode === 'write' ? ' mode=write' : ''} (${modelArg(head, d.cfg, d.avail)})`;
    msg = strict
      ? `[yzzy]${warn} ${dec.category}/${dec.tier} → DELEGUE primeiro com ${call} · ${snap.text}. Não varra arquivos nem implemente blocos inteiros direto no Claude; mande brief autocontido e só revise digest/patch.`
      : `[yzzy] ${dec.category}/${dec.tier} (regra ${dec.policyId}) → delegue com ${call} · ${snap.text}. Só faça direto se for ajuste trivial de 1-2 linhas.`;
  } else if (dec.tier === 'heavy') {
    msg = `[yzzy]${warn} ${dec.category}/heavy → planeje/decida no Opus, mas delegue varreduras, leituras amplas e subtarefas mecânicas com yzzy_delegate · ${snap.text}.`;
  } else {
    const fb = claudeFallbackFor(dec.tier, d.cfg);
    const why = dec.skipped[0] ? ` (${label(dec.skipped[0].step)}: ${dec.skipped[0].reason})` : '';
    msg = `[yzzy] ${dec.category}/${dec.tier} → use o subagente ${fb.subagent} (model ${fb.alias}) para a parte pesada${why}.`;
  }
  return msg.slice(0, pol.hints.maxChars);
}

async function main() {
  const input = await readStdin();
  const d = await hookDeps();
  try {
    emit('UserPromptSubmit', hintFor(String(input.prompt ?? ''), d));
  } finally {
    d.ledger.close();
  }
}

if (process.argv[1]?.endsWith('prompt-hint.ts')) {
  main().catch((e) => {
    process.stderr.write(`[yzzy hint] ${e?.message ?? e}\n`);
    process.exit(0); // hook nunca atrapalha o prompt
  });
}
