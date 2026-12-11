// Hook UserPromptSubmit: classificador local (0 token) → dica curta para o Opus. Nunca bloqueia.
import { readStdin, hookDeps, emit } from './common.ts';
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
  const q = d.ledger.quota().get('agy:gemini');
  const quota = q ? ` · cota agy ${Math.round(q.remaining * 100)}%` : '';
  let msg: string;
  if (head && head.provider !== 'claude') {
    msg = `[yzzy] ${dec.category}/${dec.tier} (regra ${dec.policyId}) → se for subtarefa delimitada, delegue com yzzy_delegate kind=${dec.category}${dec.mode === 'write' ? ' mode=write' : ''} (${modelArg(head, d.cfg, d.avail)})${quota}. Tarefa minúscula ou que depende desta conversa: faça direto.`;
  } else if (dec.tier === 'heavy') {
    msg = `[yzzy] ${dec.category}/heavy → mantenha no Opus; partes mecânicas (varreduras, boilerplate) podem ir para yzzy_delegate${quota}.`;
  } else {
    const fb = claudeFallbackFor(dec.tier, d.cfg);
    const why = dec.skipped[0] ? ` (${label(dec.skipped[0].step)}: ${dec.skipped[0].reason})` : '';
    msg = `[yzzy] ${dec.category}/${dec.tier} → use o subagente ${fb.subagent} (model ${fb.alias}) para a parte pesada${why}.`;
  }
  if (pol.hints.mode === 'strict') msg += ' Política estrita: não faça varreduras/buscas extensas no contexto principal.';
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
