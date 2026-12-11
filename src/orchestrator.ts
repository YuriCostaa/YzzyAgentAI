// Modo "yzzy run": executa a tarefa inteira fora do Claude Code (headless), usando o mesmo núcleo do MCP.
import { spawn } from 'node:child_process';
import { killTree } from './proc.ts';
import type { Adapter, Availability, Cfg, Classification, Ev, Provider, QuotaInfo, RunResult, Step, Tier } from './types.ts';
import { classify, parseOverride } from './classifier.ts';
import { chainForTier, ladderAbove, label, modelArg, parseStep, resolveChain, tierFor, unavailableReason } from './router.ts';
import type { Ctx, Skip } from './router.ts';
import type { Ledger } from './ledger.ts';

export interface Deps {
  cfg: Cfg;
  avail: Availability;
  ledger: Ledger;
  adapters: Partial<Record<Provider, Adapter>>;
}

export interface RunOpts {
  cwd: string;
  verify?: string;
  force?: string;
  allowConfirm?: boolean;
  onEvent?: (step: Step, e: Ev) => void;
  onStatus?: (message: string) => void;
}

export interface Attempt {
  phase: 'plan' | 'exec';
  step: Step;
  ok: boolean;
  kind?: string;
  message?: string;
  tokens: number;
  costUsd?: number;
}

export interface Outcome {
  ok: boolean;
  text: string;
  classification: Classification;
  plan?: string;
  attempts: Attempt[];
  error?: string;
}

export interface Decision {
  classification: Classification;
  prompt: string;
  execTier?: Tier;
  planTier?: Tier;
  plan?: { usable: Step[]; skipped: Skip[] };
  exec?: { usable: Step[]; skipped: Skip[] };
  forced?: Step;
}

function ctxOf(d: Deps, tier: Tier | undefined, allowConfirm?: boolean, quota?: Map<string, QuotaInfo>): Ctx {
  return { cfg: d.cfg, avail: d.avail, cooling: d.ledger.cooling(), quota: quota ?? d.ledger.quota(), tier, allowConfirm };
}

/** Decide sem executar nada (custo zero). */
export function decide(rawPrompt: string, d: Deps, o: { force?: string; allowConfirm?: boolean } = {}): Decision {
  const ov = parseOverride(rawPrompt, d.cfg.catalog.aliases);
  const classification = classify(ov.prompt, d.cfg.policy);
  const forceKey = ov.key ?? o.force;
  if (forceKey) {
    const parts = forceKey.split(':');
    if (parts.length < 2 || parts.length > 3 || !d.cfg.catalog.models[`${parts[0]}:${parts[1]}`])
      throw new Error(`--force inválido: "${forceKey}". Use provedor:modelo[:esforço], aliases/chaves em config/catalog.json`);
    const forced = parseStep(parts.length === 2 ? `${forceKey}:high` : forceKey, d.cfg);
    return { classification, prompt: ov.prompt, forced };
  }
  const { category, complexity } = classification;
  const prefer = d.cfg.policy.categories[category].prefer;
  if (category === 'plan') {
    const planTier = tierFor('plan', complexity, d.cfg);
    return { classification, prompt: ov.prompt, planTier, plan: resolveChain(chainForTier(planTier, d.cfg), ctxOf(d, planTier, o.allowConfirm), { prefer }) };
  }
  const minPlan = d.cfg.policy.limits.planMinComplexity;
  const execTier = tierFor(category, complexity >= minPlan ? 3 : complexity, d.cfg);
  const decision: Decision = { classification, prompt: ov.prompt, execTier, exec: resolveChain(chainForTier(execTier, d.cfg), ctxOf(d, execTier, o.allowConfirm), { prefer }) };
  if (complexity >= minPlan) {
    const planTier = tierFor('plan', complexity, d.cfg);
    decision.planTier = planTier;
    decision.plan = resolveChain(chainForTier(planTier, d.cfg), ctxOf(d, planTier, o.allowConfirm));
  }
  return decision;
}

function runVerify(cmd: string, cwd: string, timeoutMs: number): Promise<{ ok: boolean; tail: string }> {
  return new Promise((resolve) => {
    const child = spawn(cmd, { cwd, shell: true, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    const timer = setTimeout(() => {
      out += `\n[verificação interrompida: passou de ${Math.round(timeoutMs / 60000)} min]`;
      killTree(child.pid);
    }, timeoutMs);
    const add = (b: Buffer) => {
      out += b;
      if (out.length > 30000) out = out.slice(-30000);
    };
    child.stdout.on('data', add);
    child.stderr.on('data', add);
    child.on('error', (e) => {
      clearTimeout(timer);
      resolve({ ok: false, tail: String(e) });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ ok: code === 0, tail: out.split(/\r?\n/).slice(-40).join('\n') });
    });
  });
}

export async function runTask(rawPrompt: string, d: Deps, o: RunOpts): Promise<Outcome> {
  const status = o.onStatus ?? (() => {});
  const dec = decide(rawPrompt, d, o);
  const { classification: cl } = dec;
  const pol = d.cfg.policy;
  const attempts: Attempt[] = [];
  status(`perfil ${d.cfg.profileName} · classificação: ${cl.category} · complexidade ${cl.complexity} · risco ${cl.risk} (${cl.reasons.join('; ')})`);

  async function callStep(step: Step, prompt: string, mode: 'plan' | 'edit', phase: 'plan' | 'exec', tier?: Tier): Promise<RunResult> {
    const profile = phase === 'plan' ? 'read' : (pol.categories[cl.category].mode === 'read' ? 'read' : 'code');
    const readOnly = profile === 'read';
    status(`→ ${phase === 'plan' ? 'planejando' : 'executando'} com ${label(step)}`);
    const adapter = d.adapters[step.provider];
    if (!adapter) return { ok: false, text: '', usage: { in: 0, out: 0 }, kind: 'unavailable', message: `sem adapter para ${step.provider}`, durationMs: 0 };
    const res = await adapter.run(
      {
        prompt, model: modelArg(step, d.cfg, d.avail), effort: step.effort, mode: readOnly && step.provider !== 'claude' ? 'read' : mode, cwd: o.cwd,
        tools: pol.toolProfiles[profile],
        readOnly,
        settings: step.provider === 'agy' ? (readOnly ? pol.agySettings.read : pol.agySettings.write) : undefined,
        timeoutMs: pol.timeoutMinutes.run * 60_000,
      },
      (e) => o.onEvent?.(step, e),
    );
    const def = d.cfg.catalog.models[step.key];
    d.ledger.record({
      task: prompt, phase, category: cl.category, complexity: cl.complexity,
      provider: step.provider, model: step.key, effort: step.effort,
      tokensIn: res.usage.in, tokensOut: res.usage.out, costUsd: res.usage.cost ?? null,
      status: res.ok ? 'ok' : (res.kind ?? 'error'), durationMs: res.durationMs, estimated: !!res.usage.estimated,
      profile: d.cfg.profileName, tier, policyId: cl.policyId, quotaGroup: def.quotaGroup, source: 'cli',
    });
    attempts.push({ phase, step, ok: res.ok, kind: res.kind, message: res.message, tokens: res.usage.in + res.usage.out, costUsd: res.usage.cost });
    if (res.kind === 'rate_limit' || res.kind === 'unavailable' || res.kind === 'auth') {
      const mins = res.kind === 'rate_limit' ? d.cfg.profile.cooldownMinutes[step.provider] : 10;
      const key = res.kind === 'rate_limit' ? def.quotaGroup : step.provider;
      d.ledger.setCooldown(key, mins, res.message ?? res.kind, res.resetInMs ? Date.now() + res.resetInMs : undefined);
      status(`! ${step.provider} indisponível (${res.kind}); pausa de ${key}. Tentando o próximo da cadeia.`);
    }
    return res;
  }

  /** Percorre a fila: cota → próximo; erro → retry; verificação falha → escalona. */
  async function runQueue(queue: Step[], prompt: string, mode: 'plan' | 'edit', phase: 'plan' | 'exec', tier: Tier | undefined, verify?: string): Promise<RunResult | null> {
    let feedback = '';
    let quality = 0;
    for (const step of queue) {
      const ctx = ctxOf(d, tier, o.allowConfirm);
      if (dec.forced) {
        ctx.cooling = new Map(); // override manual pode ignorar a pausa, nunca plano/--yes
        ctx.forced = true;
      }
      const why = unavailableReason(step, ctx);
      if (why) {
        status(`  pulando ${label(step)}: ${why}`);
        continue;
      }
      let res: RunResult;
      let retries = 0;
      for (;;) {
        res = await callStep(step, prompt + feedback, mode, phase, tier);
        if (res.ok || res.kind === 'rate_limit' || res.kind === 'unavailable' || res.kind === 'auth' || res.kind === 'bad_model') break;
        if (retries++ >= pol.limits.maxRetries) break;
        status(`  erro (${res.message?.slice(0, 120)}); nova tentativa`);
      }
      if (!res.ok) continue;
      if (!verify || mode === 'plan') return res;
      const v = await runVerify(verify, o.cwd, pol.timeoutMinutes.verify * 60_000);
      if (v.ok) return res;
      if (++quality > pol.limits.maxEscalations) {
        status('! verificação continua falhando; limite de escalonamentos atingido');
        return null;
      }
      feedback = `\n\n[A verificação "${verify}" falhou. Últimas linhas:\n${v.tail}\nCorrija o problema.]`;
      status(`  verificação falhou; escalonando (${quality}/${pol.limits.maxEscalations})`);
    }
    return null;
  }

  let planText: string | undefined;
  let prompt = dec.prompt;

  if (dec.forced) {
    const res = await runQueue([dec.forced], prompt, 'edit', 'exec', undefined, o.verify);
    return finish(res);
  }

  if (cl.category === 'plan') {
    const res = await runQueue(dec.plan!.usable, prompt, 'plan', 'plan', dec.planTier);
    return { ok: !!res, text: res?.text ?? '', classification: cl, plan: res?.text, attempts, error: res ? undefined : 'nenhum modelo de planejamento disponível' };
  }

  if (dec.plan) {
    const res = await runQueue(dec.plan.usable, prompt, 'plan', 'plan', dec.planTier);
    if (res) {
      planText = res.text;
      prompt = `Plano aprovado (siga-o):\n${planText}\n\nTarefa original:\n${dec.prompt}`;
    } else status('! sem modelo de planejamento; executando direto');
  }

  const queue = [...dec.exec!.usable, ...ladderAbove(chainForTier(dec.execTier!, d.cfg), d.cfg)];
  const res = await runQueue(queue, prompt, 'edit', 'exec', dec.execTier, o.verify);
  return finish(res);

  function finish(res: RunResult | null): Outcome {
    return {
      ok: !!res, text: res?.text ?? '', classification: cl, plan: planText, attempts,
      error: res ? undefined : 'todos os candidatos falharam ou estão indisponíveis',
    };
  }
}
