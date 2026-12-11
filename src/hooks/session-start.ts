// Hook SessionStart (startup|resume|compact): política curta + estado de cota (~150 tokens).
import { readStdin, hookDeps, emit } from './common.ts';
import type { Deps } from '../service.ts';

export function sessionContext(d: Deps): string {
  const q = d.ledger.quota();
  const fmt = (k: string) => {
    const v = q.get(k);
    return v ? `${Math.round(v.remaining * 100)}%` : '?';
  };
  const cd = [...d.ledger.cooling().keys()];
  const p = d.cfg.profile;
  return [
    `[yzzy] Roteador Claude+Antigravity ativo — perfil ${d.cfg.profileName}; cota agy ${fmt('agy:gemini')}, Claude livre ${fmt('claude:sub')}${cd.length ? `; em pausa: ${cd.join(', ')}` : ''}.`,
    `Você (Opus) planeja, decide e revisa. Delegue subtarefas INTEIRAS e delimitadas com yzzy_delegate (tiers liberados ao Gemini: ${p.delegateTiers.join(', ')}); consuma só o digest e confira os trechos citados.`,
    'Não delegue: tarefas minúsculas, segredos/deploy, nada que dependa desta conversa sem explicar no brief. Escrita do agy roda em worktree: revise o patch e rode testes antes de yzzy_job land.',
    'Se yzzy responder fallback_claude, siga a instrução (subagente barato). Antes de concluir trabalho crítico, considere yzzy_delegate kind=review (revisão cruzada).',
  ].join('\n');
}

async function main() {
  await readStdin(1500);
  const d = await hookDeps();
  try {
    emit('SessionStart', sessionContext(d));
  } finally {
    d.ledger.close();
  }
}

if (process.argv[1]?.endsWith('session-start.ts')) {
  main().catch((e) => {
    process.stderr.write(`[yzzy session] ${e?.message ?? e}\n`);
    process.exit(0);
  });
}
