// Statusline do Claude Code: mostra perfil, cotas e economia, e grava rate_limits do Claude no ledger
// (é a única fonte oficial da cota do Claude, e o roteador passa a ver as DUAS cotas).
import { readStdin, hookDeps } from './hooks/common.ts';
import { recordClaudeRateLimits } from './quota.ts';

async function main() {
  const input = await readStdin(1500);
  const d = await hookDeps();
  try {
    const rl = recordClaudeRateLimits(input, d.ledger);
    const qAll = d.ledger.quota();
    const q = qAll.get('agy:gemini');
    const q3p = qAll.get('agy:third-party');
    const dayStart = new Date();
    dayStart.setHours(0, 0, 0, 0);
    const saved = d.ledger.savedSince(dayStart.getTime());
    const last = d.ledger.recent(1)[0];
    const parts = [
      `yzzy[${d.cfg.profileName}]`,
      `agy ${q ? `${Math.round(q.remaining * 100)}%` : '?'}${q3p ? `/3p ${Math.round(q3p.remaining * 100)}%` : ''}`,
      rl ? `Claude 5h ${rl.fiveHour ?? '?'}%/7d ${rl.sevenDay ?? '?'}%` : '',
      `poupado hoje ~${saved >= 1000 ? `${Math.round(saved / 100) / 10}k` : saved}`,
      last ? `último: ${String(last.model).split(':').pop()}${last.status !== 'ok' ? `[${last.status}]` : ''}` : '',
      input?.model?.display_name ?? '',
    ].filter(Boolean);
    process.stdout.write(parts.join(' · '));
  } finally {
    d.ledger.close();
  }
}

main().catch(() => process.stdout.write('yzzy'));
