// Hook PreToolUse: impede que o Claude Code queime cota com subagentes nativos, buscas web ou
// varreduras amplas quando o Antigravity (agy) tem cota livre. Sempre libera Read curto para conferir digest/patch.
import { neverDelegate } from '../classifier.ts';
import type { Deps } from '../service.ts';
import { emitPreTool, hasExternalStep, hookDeps, quotaSnap, readStdin } from './common.ts';
import type { PreToolDecision } from './common.ts';

const READ_TOOLS = new Set(['Read', 'Grep', 'Glob']);
const WEB_TOOLS = new Set(['WebSearch', 'WebFetch']);
const AGENT_TOOLS = new Set(['Agent', 'Task']);

function bumpWindow(d: Deps, sessionId: string, windowMs: number, now: number): number {
  const key = `guard:reads:${sessionId || 'default'}`;
  let ts: number[] = [];
  try {
    const raw = d.ledger.get(key);
    if (raw) ts = JSON.parse(raw);
  } catch {
    ts = [];
  }
  const cutoff = now - windowMs;
  const fresh = ts.filter((t) => typeof t === 'number' && t >= cutoff);
  fresh.push(now);
  d.ledger.set(key, JSON.stringify(fresh.slice(-50)));
  return fresh.length;
}

export function evaluateToolGuard(input: any, d: Deps, now = Date.now()): PreToolDecision | null {
  const pol = d.cfg.policy;
  const g = pol.guard;
  if (!g?.enabled || pol.hints.mode === 'off') return null;

  const tool = String(input?.tool_name ?? '');
  const ti = input?.tool_input ?? {};
  const sessionId = String(input?.session_id ?? 'default');
  const snap = quotaSnap(d);

  // 1) Subagentes nativos do Claude: redirecionar para yzzy_delegate enquanto o agy tiver cota utilizável.
  if (AGENT_TOOLS.has(tool) && g.blockNativeAgent) {
    const prompt = String(ti?.prompt ?? ti?.description ?? '');
    if (prompt && neverDelegate(prompt, pol)) return null; // segredos/deploy ficam no Claude
    if (!hasExternalStep(d, ['light', 'medium'])) return null; // agy sem cota → fallback_claude livre
    const sub = String(ti?.subagent_type ?? 'subagente');
    return {
      permissionDecision: 'deny',
      permissionDecisionReason: `[yzzy] Antigravity disponível (${snap.text}). Não gaste cota da assinatura Claude com ${tool} (${sub}): use mcp__plugin_yzzy_yzzy__yzzy_delegate (kind=search/implement/review) para executar fora do contexto Claude e receber só o digest.`,
    };
  }

  // 2) Pesquisa web: delegar ao agy (kind=web) para não poluir o contexto Claude.
  if (WEB_TOOLS.has(tool) && g.blockWebTools) {
    if (!hasExternalStep(d, ['web', 'light'])) return null;
    if (pol.hints.mode === 'strict' || snap.busy) {
      return {
        permissionDecision: 'deny',
        permissionDecisionReason: `[yzzy] Antigravity disponível (${snap.text}). Delegue pesquisas/leituras web com mcp__plugin_yzzy_yzzy__yzzy_delegate kind=web para não gastar tokens da assinatura Claude.`,
      };
    }
    return {
      additionalContext: `[yzzy] Prefira mcp__plugin_yzzy_yzzy__yzzy_delegate kind=web (${snap.text}) para pesquisas web.`,
    };
  }

  // 3) Leituras/varreduras amplas: libera verificação pontual (Read com limit curto); alerta ou freia rajadas.
  if (READ_TOOLS.has(tool)) {
    if (tool === 'Read') {
      const lim = Number(ti?.limit);
      if (Number.isFinite(lim) && lim > 0 && lim <= g.maxVerifyReadLines) return null; // conferir trecho file:line sempre livre
    }
    if (!hasExternalStep(d, ['light', 'medium'])) return null;
    const count = bumpWindow(d, sessionId, g.windowSec * 1000, now);
    if (snap.busy && count > g.blockReadsWhenBusyAfter) {
      return {
        permissionDecision: 'deny',
        permissionDecisionReason: `[yzzy] Cota Claude em conservação (${snap.text}) após ${count} leituras/varreduras em ${g.windowSec}s. Delegue a busca/leitura para mcp__plugin_yzzy_yzzy__yzzy_delegate kind=search (Read pontual com limit<=${g.maxVerifyReadLines} continua livre para verificar trechos citados).`,
      };
    }
    if (count > g.nudgeAfterReads) {
      return {
        additionalContext: `[yzzy] ${count} leituras/varreduras diretas em ${g.windowSec}s (${snap.text}). Pare de explorar no contexto do Claude e delegue o resto com mcp__plugin_yzzy_yzzy__yzzy_delegate kind=search para economizar cota.`,
      };
    }
  }

  return null;
}

async function main() {
  const input = await readStdin(2000);
  const d = await hookDeps();
  try {
    emitPreTool(evaluateToolGuard(input, d));
  } finally {
    d.ledger.close();
  }
}

if (process.argv[1]?.endsWith('pre-tool-guard.ts')) {
  main().catch((e) => {
    process.stderr.write(`[yzzy guard] ${e?.message ?? e}\n`);
    process.exit(0); // hook nunca derruba a sessão
  });
}
