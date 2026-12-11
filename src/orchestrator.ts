import { spawn } from 'node:child_process';
import { killTree } from './proc.ts';
import type { Adapter, Availability, Classification, Ev, Provider, RoutingConfig, RunResult, Step } from './types.ts';
import { classify, parseOverride } from './classifier.ts';
import { chainFor, ladderAbove, label, modelArg, parseStep, resolveChain, unavailableReason } from './router.ts';
import type { Ctx, Skip } from './router.ts';
import type { Ledger } from './ledger.ts';

export interface Deps {
  cfg: RoutingConfig;
  avail: Availability;
  ledger: Ledger;
  adapters: Record<Provider, Adapter>;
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
  plan?: { usable: Step[]; skipped: Skip[] };
  exec?: { usable: Step[]; skipped: Skip[] };
  forced?: Step;
}

function ctxOf(d: Deps, allowConfirm?: boolean): Ctx {
  return { cfg: d.cfg, avail: d.avail, cooling: d.ledger.cooling(), allowConfirm };
}

/** Decide sem executar nada (custo zero). */
export function decide(rawPrompt: string, d: Deps, o: { force?: string; allowConfirm?: boolean } = {}): Decision {
  const ov = parseOverride(rawPrompt);
  const classification = classify(ov.prompt);
  const ctx = ctxOf(d, o.allowConfirm);
  const forceKey = ov.key ?? (o.force ? o.force : undefined);
  if (forceKey) {
    const parts = forceKey.split(':');
    if (parts.length < 2 || parts.length > 3 || !d.cfg.models[`${parts[0]}:${parts[1]}`])
      throw new Error(`--force inválido: "${forceKey}". Use provedor:modelo[:esforço], ex.: claude:opus ou agy:hydrogen:high`);
    const forced = parseStep(parts.length === 2 ? `${forceKey}:high` : forceKey, d.cfg);
    return { classification, prompt: ov.prompt, forced };
  }
  const { category, complexity } = classification;
  if (category === 'plan') {
    return { classification, prompt: ov.prompt, plan: resolveChain(chainFor('plan', complexity, d.cfg), ctx) };
  }
  const decision: Decision = {
    classification,
    prompt: ov.prompt,
    exec: resolveChain(chainFor(category, complexity >= d.cfg.limits.planMinComplexity ? 3 : complexity, d.cfg), ctx),
  };
  if (complexity >= d.cfg.limits.planMinComplexity) decision.plan = resolveChain(chainFor('plan', complexity, d.cfg), ctx);
  return decision;
}

function runVerify(cmd: string, cwd: string, timeoutMs: number): Promise<{ ok: boolean; tail: string }> {
  return new Promise((resolve) => {
    const child = spawn(cmd, { cwd, shell: true, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    const timer = setTimeout(() => {
      out += `
[verificação interrompida: passou de ${Math.round(timeoutMs / 60000)} min]`;
      killTree(child.pid);
    }, timeoutMs);
    const add = (d: Buffer) => {
      out += d;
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
  const attempts: Attempt[] = [];
  status(`classificação: ${cl.category} · complexidade ${cl.complexity} · risco ${cl.risk} (${cl.reasons.join('; ')})`);

  async function callStep(step: Step, prompt: string, mode: 'plan' | 'edit', phase: 'plan' | 'exec'): Promise<RunResult> {
    const profile = phase === 'plan' ? 'read' : (d.cfg.categoryTools[cl.category] ?? 'code');
    status(`→ ${phase === 'plan' ? 'planejando' : 'executando'} com ${label(step)}`);
    const res = await d.adapters[step.provider].run(
      {
        prompt, model: modelArg(step, d.cfg), effort: step.effort, mode, cwd: o.cwd,
        tools: d.cfg.toolProfiles[profile],
        readOnly: profile === 'read',
        timeoutMs: d.cfg.timeoutMinutes.run * 60_000,
      },
      (e) => o.onEvent?.(step, e),
    );
    d.ledger.record({
      task: prompt, phase, category: cl.category, complexity: cl.complexity,
      provider: step.provider, model: step.key, effort: step.effort,
      tokensIn: res.usage.in, tokensOut: res.usage.out, costUsd: res.usage.cost ?? null,
      status: res.ok ? 'ok' : (res.kind ?? 'error'), durationMs: res.durationMs, estimated: !!res.usage.estimated,
    });
    attempts.push({ phase, step, ok: res.ok, kind: res.kind, message: res.message, tokens: res.usage.in + res.usage.out, costUsd: res.usage.cost });
    if (res.kind === 'rate_limit' || res.kind === 'unavailable') {
      const mins = res.kind === 'rate_limit' ? d.cfg.cooldownMinutes[step.provider] : 10;
      d.ledger.setCooldown(step.provider, mins, res.message ?? res.kind);
      status(`! ${step.provider} indisponível (${res.kind}); pausa de ${mins} min. Tentando o próximo da cadeia.`);
    }
    return res;
  }

  /** Percorre a fila: rate limit -> próximo; erro -> retry; verificação falha -> escalona. */
  async function runQueue(queue: Step[], prompt: string, mode: 'plan' | 'edit', phase: 'plan' | 'exec', verify?: string): Promise<RunResult | null> {
    let feedback = '';
    let quality = 0;
    for (const step of queue) {
      const ctx = ctxOf(d, o.allowConfirm);
      if (dec.forced) ctx.cooling = new Map(); // override manual pode ignorar a pausa, nunca plano/--yes
      const why = unavailableReason(step, ctx);
      if (why) {
        status(`  pulando ${label(step)}: ${why}`);
        continue;
      }
      let res: RunResult;
      let retries = 0;
      for (;;) {
        res = await callStep(step, prompt + feedback, mode, phase);
        if (res.ok || res.kind === 'rate_limit' || res.kind === 'unavailable') break;
        if (retries++ >= d.cfg.limits.maxRetries) break;
        status(`  erro (${res.message?.slice(0, 120)}); nova tentativa`);
      }
      if (!res.ok) continue;
      if (!verify || mode === 'plan') return res;
      const v = await runVerify(verify, o.cwd, d.cfg.timeoutMinutes.verify * 60_000);
      if (v.ok) return res;
      if (++quality > d.cfg.limits.maxEscalations) {
        status('! verificação continua falhando; limite de escalonamentos atingido');
        return null;
      }
      feedback = `\n\n[A verificação "${verify}" falhou. Últimas linhas:\n${v.tail}\nCorrija o problema.]`;
      status(`  verificação falhou; escalonando (${quality}/${d.cfg.limits.maxEscalations})`);
    }
    return null;
  }

  let planText: string | undefined;
  let prompt = dec.prompt;

  if (dec.forced) {
    const res = await runQueue([dec.forced], prompt, 'edit', 'exec', o.verify);
    return finish(res, 'edit');
  }

  if (cl.category === 'plan') {
    const res = await runQueue(dec.plan!.usable, prompt, 'plan', 'plan');
    return { ok: !!res, text: res?.text ?? '', classification: cl, plan: res?.text, attempts, error: res ? undefined : 'nenhum modelo de planejamento disponível' };
  }

  if (dec.plan) {
    const res = await runQueue(dec.plan.usable, prompt, 'plan', 'plan');
    if (res) {
      planText = res.text;
      prompt = `Plano aprovado (siga-o):\n${planText}\n\nTarefa original:\n${dec.prompt}`;
    } else {
      status('! sem modelo de planejamento; executando direto');
    }
  }

  const exec = dec.exec!.usable;
  const queue = [...exec, ...ladderAbove(chainFor(cl.category, cl.complexity >= d.cfg.limits.planMinComplexity ? 3 : cl.complexity, d.cfg), d.cfg)];
  const res = await runQueue(queue, prompt, 'edit', 'exec', o.verify);
  return finish(res, 'edit');

  function finish(res: RunResult | null, _m: string): Outcome {
    return {
      ok: !!res, text: res?.text ?? '', classification: cl, plan: planText, attempts,
      error: res ? undefined : 'todos os candidatos falharam ou estão indisponíveis',
    };
  }
}
