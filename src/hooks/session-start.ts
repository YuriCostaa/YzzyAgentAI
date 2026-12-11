// Hook SessionStart (startup|resume|compact): política diretiva + estado de cotas (~180 tokens).
import { readStdin, hookDeps, emit, quotaSnap } from './common.ts';
import type { Deps } from '../service.ts';

export function sessionContext(d: Deps): string {
  const snap = quotaSnap(d);
  const cd = [...d.ledger.cooling().keys()];
  const p = d.cfg.profile;
  const lines = [
    `[yzzy] Roteador Claude+Antigravity ATIVO — perfil ${d.cfg.profileName} · ${snap.text}${cd.length ? ` · em pausa: ${cd.join(', ')}` : ''}.`,
    `REGRA PADRÃO: você é o maestro enxuto (planeja, monta brief autocontido, revisa digest/patch, roda testes e dá land). DELEGUE com yzzy_delegate ANTES de usar Grep/Glob/Read em vários arquivos, WebSearch/WebFetch, subagentes Agent nativos ou implementações inteiras (tiers delegáveis: ${p.delegateTiers.join(', ')}).`,
    'Escrita do agy roda em worktree isolado: revise o patch (yzzy_job action=read part=patch), rode testes e aplique com yzzy_job action=land. Confira trechos file:line com Read curto (limit<=120). Só faça direto: segredos/deploy ou ajustes triviais de poucas linhas.',
    'Se yzzy responder fallback_claude, siga a instrução (subagente barato). Antes de concluir mudança crítica, faça revisão cruzada com yzzy_delegate kind=review.',
  ];
  if (snap.busy) {
    lines.unshift(`[yzzy] ⚠ MODO CONSERVAÇÃO CLAUDE ATIVO (Claude livre ${snap.claudePct ?? '?'}%): evite qualquer varredura, pesquisa ou implementação grande no contexto principal — delegue ao agy via yzzy_delegate!`);
  }
  return lines.join('\n');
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
