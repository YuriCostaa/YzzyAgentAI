import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import type { Adapter, Availability, Category, Cfg, Mode, Provider, QuotaInfo, RunResult, Step, Tier } from './types.ts';
import type { JobRow, Ledger } from './ledger.ts';
import { classify, neverDelegate, parseOverride } from './classifier.ts';
import { chainForTier, claudeFallbackFor, label, modelArg, parseStep, resolveChain, tierFor } from './router.ts';
import type { Ctx, Skip } from './router.ts';
import { refreshQuota } from './quota.ts';
import { buildBrief, digestBody, estTokens, estimateSaved, nonce, redact, render } from './digest.ts';
import { applyPatch, createWorktree, fingerprint, protectedTouched, removeWorktree, repoRoot, worktreeDiff } from './git.ts';
import { dataDir } from './config.ts';

export interface Deps {
  cfg: Cfg;
  ledger: Ledger;
  avail: Availability;
  adapters: Partial<Record<Provider, Adapter>>;
}

export interface ToolOut {
  text: string;
  isError?: boolean;
  data: Record<string, any>;
}

export interface DelegateIn {
  task: string;
  kind?: Category;
  tier?: Tier;
  mode?: Mode;
  paths?: string[];
  constraints?: string[];
  cwd?: string;
  /** chave/alias do catálogo para forçar o modelo */
  model?: string;
  effort?: string;
  wait_s?: number;
  /** retomar conversa do agy registrada pelo yzzy */
  conversation?: string;
}

interface LiveJob {
  promise: Promise<ToolOut>;
  ctl: AbortController;
}
const live = new Map<string, LiveJob>();

// ---------- semáforo de paralelismo do agy (por processo) ----------
let running = 0;
const waiters: Array<() => void> = [];
async function acquire(max: number): Promise<() => void> {
  while (running >= Math.max(1, max)) await new Promise<void>((r) => waiters.push(r));
  running++;
  return () => {
    running--;
    waiters.shift()?.();
  };
}

const today = () => new Date().toISOString().slice(0, 10).replace(/-/g, '');
const newId = () => `${new Date().toISOString().replace(/[-:T]/g, '').slice(2, 14)}-${randomBytes(3).toString('hex')}`;

export function debugOn(ledger: Ledger): boolean {
  return process.env.YZZY_DEBUG === '1' || ledger.get('debug') === 'on';
}

/** Trace JSONL de cada decisão/tentativa (modo debug). */
export function trace(cfg: Cfg, ledger: Ledger, ev: Record<string, any>): void {
  if (!debugOn(ledger)) return;
  try {
    const dir = join(dataDir(cfg.home), 'logs');
    mkdirSync(dir, { recursive: true });
    appendFileSync(join(dir, `yzzy-${today()}.jsonl`), JSON.stringify({ ts: new Date().toISOString(), ...ev }) + '\n', 'utf8');
  } catch {
    /* log nunca derruba a tarefa */
  }
}

const runsDir = (cfg: Cfg) => join(dataDir(cfg.home), 'runs');

function ctxFor(d: Deps, tier: Tier, quota: Map<string, QuotaInfo>, forced = false): Ctx {
  return { cfg: d.cfg, avail: d.avail, cooling: d.ledger.cooling(), quota, tier, forced };
}

function resolveModel(name: string, d: Deps, effort?: string): Step {
  const key = d.cfg.catalog.aliases[name.toLowerCase()] ?? name;
  const parts = key.split(':');
  const base = `${parts[0]}:${parts[1]}`;
  if (!d.cfg.catalog.models[base]) throw new Error(`modelo "${name}" não existe no catálogo (aliases: ${Object.keys(d.cfg.catalog.aliases).join(', ')})`);
  return parseStep(`${base}:${parts[2] ?? effort ?? 'medium'}`, d.cfg);
}

export interface Decision {
  category: Category;
  complexity: number;
  tier: Tier;
  mode: Mode;
  policyId: string;
  reasons: string[];
  usable: Step[];
  skipped: Skip[];
  never?: string | null;
  forced?: boolean;
}

/** Decide sem executar nada (0 token). */
export function decideDelegation(input: DelegateIn, d: Deps, quota: Map<string, QuotaInfo>): Decision {
  const ov = parseOverride(input.task, d.cfg.catalog.aliases);
  const cl = classify(ov.prompt, d.cfg.policy);
  const category = input.kind ?? cl.category;
  if (!d.cfg.policy.categories[category]) throw new Error(`kind inválido: ${category} (use: ${Object.keys(d.cfg.policy.categories).join(', ')})`);
  const tier = input.tier ?? tierFor(category, cl.complexity, d.cfg);
  const mode = input.mode ?? d.cfg.policy.categories[category].mode;
  const forcedName = input.model ?? ov.key;
  const forced = forcedName ? resolveModel(forcedName, d, input.effort) : undefined;
  const ctx = ctxFor(d, tier, quota, !!forced);
  const chain = forced ? [forced] : chainForTier(tier, d.cfg);
  const { usable, skipped } = resolveChain(chain, ctx, { prefer: d.cfg.policy.categories[category].prefer });
  return {
    category, complexity: cl.complexity, tier, mode, policyId: input.kind ? `kind:${input.kind}` : cl.policyId, reasons: cl.reasons,
    usable, skipped, never: forced ? null : neverDelegate(ov.prompt, d.cfg.policy), forced: !!forced,
  };
}

function fallbackInstruction(dec: Decision, d: Deps, why: string): ToolOut {
  const fb = claudeFallbackFor(dec.tier, d.cfg);
  const keep = dec.tier === 'heavy' || !fb.subagent;
  const instruction = keep
    ? `Roteador: ${why}. Tarefa ${dec.tier}: mantenha no modelo principal (Opus) — planeje e execute você mesmo.`
    : `Roteador: ${why}. Faça com a ferramenta Agent: subagent_type="${fb.subagent}", model="${fb.alias}", repassando a tarefa e pedindo resposta compacta (caminho:linha). Não faça a leitura pesada no contexto principal.`;
  d.ledger.record({
    task: why, phase: 'route', category: dec.category, complexity: dec.complexity, provider: 'claude', model: fb.key, effort: '-',
    tokensIn: 0, tokensOut: 0, costUsd: null, status: keep ? 'keep_opus' : 'routed_claude', durationMs: 0, estimated: true,
    profile: d.cfg.profileName, tier: dec.tier, policyId: dec.policyId, source: 'mcp',
  });
  trace(d.cfg, d.ledger, { type: 'route', result: keep ? 'keep_opus' : 'fallback_claude', why, tier: dec.tier, category: dec.category, skipped: dec.skipped.map((s) => `${label(s.step)}: ${s.reason}`) });
  const n = nonce();
  const status = keep ? 'keep_in_claude' : 'fallback_claude';
  return {
    text: render({ nonce: n, header: { perfil: d.cfg.profileName, tier: dec.tier, categoria: dec.category, motivo: dec.policyId }, status, instruction, body: dec.skipped.length ? `descartados:\n${dec.skipped.map((s) => `- ${label(s.step)}: ${s.reason}`).join('\n')}` : undefined }),
    data: { status, tier: dec.tier, subagent: fb.subagent, model: fb.alias },
  };
}

/** Delegação principal: roteia, executa no agy (com failover por cota) e devolve só o digest. */
export async function delegate(input: DelegateIn, d: Deps, opts: { signal?: AbortSignal; onProgress?: (msg: string) => void } = {}): Promise<ToolOut> {
  if (!input.task?.trim()) return { text: 'task vazia', isError: true, data: { status: 'error' } };
  if (Number(process.env.YZZY_DEPTH ?? 0) >= 1) return { text: 'yzzy recusou: delegação aninhada (agy → yzzy → agy) bloqueada', isError: true, data: { status: 'error' } };
  const quota = await refreshQuota(d.cfg, d.ledger, { agyInstalled: d.avail.installed.agy });
  const dec = decideDelegation(input, d, quota);
  trace(d.cfg, d.ledger, { type: 'decision', task: input.task.slice(0, 200), ...dec, usable: dec.usable.map(label), skipped: dec.skipped.map((s) => `${label(s.step)}: ${s.reason}`) });
  if (dec.never) return fallbackInstruction({ ...dec, tier: 'heavy' }, d, dec.never);
  const head = dec.usable[0];
  if (!head) return fallbackInstruction(dec, d, 'nenhum modelo externo disponível agora');
  if (head.provider === 'claude') return fallbackInstruction(dec, d, `a cadeia do tier ${dec.tier} prefere ${label(head)}`);
  const agySteps = dec.usable.filter((s) => s.provider !== 'claude');

  const cwd = resolve(input.cwd ?? process.cwd());
  let mode = dec.mode;
  const repo = await repoRoot(cwd);
  const notes: string[] = [];
  if (mode === 'write' && !repo) {
    mode = 'read';
    notes.push('pasta sem git: a escrita foi rebaixada para leitura (o agy devolve a proposta; aplique você)');
  }
  if (mode === 'write' && repo) {
    const busy = d.ledger.runningWriteJob(repo);
    if (busy) return { text: render({ nonce: nonce(), header: { job: busy.id }, status: 'busy', instruction: `Já existe um job de escrita rodando neste repositório (${busy.id}). Aguarde com yzzy_job action=wait ou cancele.` }), data: { status: 'busy', job_id: busy.id } };
  }
  const id = newId();
  const job: JobRow = { id, status: 'running', kind: dec.category, mode, cwd, repo, started: Date.now() };
  d.ledger.upsertJob(job);
  const ctl = new AbortController();
  opts.signal?.addEventListener('abort', () => ctl.abort(), { once: true });
  const promise = runJob({ input, d, dec, agySteps, mode, cwd, repo, id, ctl, notes, onProgress: opts.onProgress }).catch((e) => {
    const out: ToolOut = { text: render({ nonce: nonce(), header: { job: id }, status: 'failed', instruction: `erro interno do yzzy: ${String(e?.message ?? e).slice(0, 300)}` }), isError: true, data: { status: 'failed', job_id: id } };
    d.ledger.upsertJob({ ...job, status: 'error', finished: Date.now(), result: out.text });
    return out;
  });
  live.set(id, { promise, ctl });
  promise.finally(() => setTimeout(() => live.delete(id), 30 * 60_000).unref());
  return waitFor(id, input.wait_s ?? d.cfg.profile.syncWaitSec, d);
}

async function waitFor(id: string, waitS: number, d: Deps): Promise<ToolOut> {
  const lj = live.get(id);
  if (!lj) {
    const j = d.ledger.job(id);
    if (!j) return { text: `job ${id} não encontrado`, isError: true, data: { status: 'error' } };
    if (j.status === 'running') return runningOut(id, 'job rodando em outro processo/sessão');
    return { text: j.result ?? `job ${id}: ${j.status}`, data: { status: j.status, job_id: id } };
  }
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<null>((r) => (timer = setTimeout(() => r(null), Math.max(1, waitS) * 1000)));
  const r = await Promise.race([lj.promise, timeout]);
  clearTimeout(timer);
  return r ?? runningOut(id, `ainda executando após ${waitS}s`);
}

const runningOut = (id: string, why: string): ToolOut => ({
  text: render({ nonce: nonce(), header: { job: id }, status: 'running', instruction: `${why}. Continue outro trabalho e depois chame yzzy_job action=wait job_id=${id} (ou action=cancel).` }),
  data: { status: 'running', job_id: id },
});

interface JobArgs {
  input: DelegateIn;
  d: Deps;
  dec: Decision;
  agySteps: Step[];
  mode: Mode;
  cwd: string;
  repo: string | null;
  id: string;
  ctl: AbortController;
  notes: string[];
  onProgress?: (msg: string) => void;
}

async function runJob(a: JobArgs): Promise<ToolOut> {
  const { d, dec, id } = a;
  const { cfg, ledger } = d;
  const pol = cfg.policy;
  const job: JobRow = { id, status: 'running', kind: dec.category, mode: a.mode, cwd: a.cwd, repo: a.repo, started: Date.now() };
  let runCwd = a.cwd;
  let fp0: string | null = null;
  if (a.mode === 'write' && a.repo) {
    const prev = a.input.conversation ? ledger.jobByConversation(a.input.conversation) : null;
    if (prev?.worktree && existsSync(prev.worktree)) {
      job.worktree = prev.worktree;
      job.base = prev.base;
    } else {
      job.worktree = join(dataDir(cfg.home), 'worktrees', id);
      const wt = await createWorktree(a.repo, job.worktree);
      job.base = wt.base;
      if (wt.note) a.notes.push(wt.note);
    }
    runCwd = job.worktree;
    try {
      const rel = relative(realpathSync.native(a.repo), realpathSync.native(a.cwd));
      if (rel && !rel.startsWith('..') && !isAbsolute(rel)) runCwd = join(job.worktree, rel);
    } catch {
      /* caminho não resolvível: fica na raiz do worktree (nunca fora dele) */
    }
    ledger.upsertJob(job);
  } else if (a.repo) {
    try {
      fp0 = await fingerprint(a.repo);
    } catch (e: any) {
      a.notes.push(`checagem de somente leitura desativada (${e?.message ?? e})`);
    }
  }

  const schema = dec.category === 'consult' ? pol.consultSchema : pol.digestSchema;
  const brief = buildBrief({ task: parseOverride(a.input.task, cfg.catalog.aliases).prompt, kind: dec.category, mode: a.mode, paths: a.input.paths, constraints: a.input.constraints }, pol);
  const writeSettings: any = pol.agySettings.writeAllowCommands?.length
    ? { ...pol.agySettings.write, permissions: { allow: pol.agySettings.writeAllowCommands.map((c) => `command(${c})`), deny: [] } }
    : pol.agySettings.write;
  const settings = a.mode === 'write' ? writeSettings : pol.agySettings.read;
  const timeoutMs = cfg.profile.printTimeoutSec[a.mode] * 1000;
  const prevConv = a.input.conversation && ledger.jobByConversation(a.input.conversation) ? a.input.conversation : undefined;

  let res: RunResult | null = null;
  let used: Step | null = null;
  const attempts: string[] = [];
  for (const step of a.agySteps) {
    if (a.ctl.signal.aborted) break;
    const adapter = d.adapters[step.provider];
    if (!adapter) {
      attempts.push(`${label(step)}: sem adapter`);
      continue;
    }
    const release = await acquire(cfg.profile.maxParallelAgy);
    const model = modelArg(step, cfg, d.avail);
    a.onProgress?.(`executando ${model}`);
    let r: RunResult;
    try {
      r = await adapter.run(
        { prompt: brief, model, effort: step.effort, mode: a.mode === 'write' ? 'edit' : 'read', cwd: runCwd, schema, settings, timeoutMs, sessionId: prevConv, signal: a.ctl.signal, onSpawn: (pid) => ledger.upsertJob({ ...job, pid: pid ?? null, model }) },
        (e) => {
          if (e.t === 'tool') a.onProgress?.(`${model}: ${e.name}`);
        },
      );
    } finally {
      release();
    }
    const def = cfg.catalog.models[step.key];
    ledger.record({
      task: a.input.task, phase: 'exec', category: dec.category, complexity: dec.complexity, provider: step.provider, model: step.key, effort: step.effort,
      tokensIn: r.usage.in, tokensOut: r.usage.out, costUsd: r.usage.cost ?? null, status: r.ok ? 'ok' : (r.kind ?? 'error'), durationMs: r.durationMs, estimated: !!r.usage.estimated,
      runId: id, profile: cfg.profileName, tier: dec.tier, policyId: dec.policyId, quotaGroup: def.quotaGroup, fallbackFrom: used ? label(used) : undefined, source: 'mcp',
    });
    trace(cfg, ledger, { type: 'attempt', job: id, step: label(step), model, ok: r.ok, kind: r.kind, message: r.message?.slice(0, 300), tokensIn: r.usage.in, tokensOut: r.usage.out, ms: Math.round(r.durationMs) });
    attempts.push(`${label(step)}: ${r.ok ? 'ok' : `${r.kind} (${(r.message ?? '').slice(0, 120)})`}`);
    used = step;
    res = r;
    if (r.ok) break;
    if (r.kind === 'rate_limit') {
      const until = r.resetInMs ? Date.now() + r.resetInMs : undefined;
      ledger.setCooldown(def.quotaGroup, cfg.profile.cooldownMinutes[step.provider] ?? 60, r.message ?? 'cota esgotada', until);
      continue; // única falha com failover: a próxima requisição é independente
    }
    if (r.kind === 'bad_model') {
      ledger.set('probe', null); // lista de modelos desatualizada
      continue;
    }
    if (r.kind === 'auth' || r.kind === 'unavailable') {
      ledger.setCooldown(step.provider, 10, r.message ?? r.kind);
    }
    break; // timeout/erro: nunca reexecuta o turno automaticamente
  }

  const n = nonce();
  const fullPath = join(runsDir(cfg), `${id}.md`);
  mkdirSync(runsDir(cfg), { recursive: true });
  const header: Record<string, any> = {
    job: id, modelo: used ? modelArg(used, cfg, d.avail) : '-', perfil: cfg.profileName, tier: dec.tier, categoria: dec.category, motivo: dec.policyId, modo: a.mode,
  };
  let violation = false;
  if (fp0 && a.repo) {
    try {
      violation = fp0 !== (await fingerprint(a.repo));
    } catch (e: any) {
      a.notes.push(`não foi possível conferir a árvore após a tarefa (${e?.message ?? e}); rode git status`);
    }
  }
  let diffInfo: { files: string[]; stat: string; bytes: number } | null = null;
  let touched: string[] = [];
  let diffFailed = false;
  if (a.mode === 'write' && job.worktree && job.base) {
    try {
      diffInfo = await worktreeDiff(job.worktree, job.base, join(runsDir(cfg), `${id}.patch`));
      touched = protectedTouched(diffInfo.files, pol.protectedPaths);
    } catch (e: any) {
      diffFailed = true; // NÃO descartar o worktree: o trabalho do agy pode estar lá
      a.notes.push(`não foi possível gerar o diff do worktree (${e?.message ?? e}); confira manualmente: git -C "${job.worktree}" status`);
    }
  }
  const cancelled = a.ctl.signal.aborted;

  const full = [
    `# yzzy job ${id}`, `tarefa: ${redact(a.input.task).text}`, `decisão: ${JSON.stringify({ tier: dec.tier, categoria: dec.category, motivo: dec.policyId, razões: dec.reasons })}`,
    `tentativas:\n${attempts.map((x) => `- ${x}`).join('\n')}`, a.notes.length ? `notas:\n${a.notes.map((x) => `- ${x}`).join('\n')}` : '',
    res?.denied?.length ? `ações negadas pelo agy:\n${res.denied.map((x) => `- ${x}`).join('\n')}` : '',
    diffInfo ? `## diff (worktree ${job.worktree})\n${diffInfo.stat}` : '',
    res?.structured ? `## saída estruturada\n\`\`\`json\n${JSON.stringify(res.structured, null, 2)}\n\`\`\`` : '',
    `## resposta completa\n${res?.text ?? ''}`,
  ].filter(Boolean).join('\n\n');
  writeFileSync(fullPath, redact(full).text, 'utf8');

  if (!res?.ok) {
    const allQuota = res?.kind === 'rate_limit';
    const out = allQuota || !res
      ? fallbackInstruction(dec, d, `agy indisponível (${attempts.join(' | ').slice(0, 200)})`)
      : {
          text: render({
            nonce: n, header: { ...header, erro: res.kind }, status: 'failed', body: res.text ? digestBody(res.structured, res.text, 1500, pol.outputBudget.headRatio) : undefined,
            instruction: `O agy falhou (${res.kind}: ${(res.message ?? '').slice(0, 200)}). NÃO refaça a tarefa inteira automaticamente: decida entre reformular e delegar de novo (yzzy_delegate), usar o subagente ${claudeFallbackFor(dec.tier, cfg).subagent ?? 'adequado'} ou fazer no Opus. Detalhes: yzzy_job action=read job_id=${id}.`,
          }),
          isError: true,
          data: { status: 'failed', job_id: id, kind: res.kind },
        };
    if (job.worktree && a.repo && !diffFailed && !(a.mode === 'write' && diffInfo?.files.length)) await removeWorktree(a.repo, job.worktree).catch(() => {});
    ledger.upsertJob({ ...job, status: cancelled ? 'cancelled' : 'error', finished: Date.now(), conversation: res?.sessionId ?? null, result: out.text });
    return out;
  }

  let body = digestBody(res.structured, res.text, pol.outputBudget.maxReturnChars, pol.outputBudget.headRatio);
  if (diffInfo) body += `\n\ndiff real (git):\n${diffInfo.stat || '(nenhuma mudança)'}`;
  if (touched.length) body += `\n\n⚠ arquivos protegidos alterados (tooling/testes): ${touched.join(', ')}`;
  if (violation) body += `\n\n⚠ READ-ONLY VIOLATION: a árvore mudou durante uma tarefa somente leitura. Rode git status/diff e reverta o que não pediu.`;
  if (res.denied?.length) body += `\n\nações negadas: ${res.denied.length} (detalhes no relatório)`;
  if (a.notes.length) body += `\n\nnotas: ${a.notes.join('; ')}`;
  const saved = estimateSaved(res.usage.in, res.usage.out, body.length, pol.outputBudget.charsPerToken);
  header['tokens agy'] = `${res.usage.in}+${res.usage.out}`;
  header['~poupado'] = `${saved} tok`;
  header['volta'] = `~${estTokens(body.length, pol.outputBudget.charsPerToken)} tok`;
  ledger.record({
    task: a.input.task, phase: 'result', category: dec.category, complexity: dec.complexity, provider: used!.provider, model: used!.key, effort: used!.effort,
    tokensIn: 0, tokensOut: 0, costUsd: null, status: 'ok', durationMs: 0, estimated: true, runId: id, profile: cfg.profileName, tier: dec.tier,
    policyId: dec.policyId, returnedChars: body.length, savedEst: saved, outputPath: fullPath, readonlyViolation: violation, source: 'mcp',
  });
  trace(cfg, ledger, { type: 'result', job: id, model: header.modelo, saved, returnedChars: body.length, violation, files: diffInfo?.files });

  const consult = dec.category === 'consult';
  const emptyWrite = a.mode === 'write' && !diffFailed && !!diffInfo && !diffInfo.files.length;
  if (emptyWrite && job.worktree && a.repo) {
    // nada mudou: o worktree não serve para nada (e não há o que aplicar)
    try {
      await removeWorktree(a.repo, job.worktree);
      job.worktree = null as any;
    } catch (e: any) {
      a.notes.push(`worktree vazio não pôde ser removido (${e?.message ?? e})`);
    }
  }
  const instruction = emptyWrite
    ? `Nenhum arquivo foi alterado (worktree descartado). Use o digest; relatório completo: yzzy_job action=read job_id=${id}.`
    : a.mode === 'write' && diffFailed
    ? `O diff do worktree falhou: inspecione "${job.worktree}" com git status/diff antes de decidir. land não está disponível para este job.`
    : a.mode === 'write'
    ? `Revise o patch (yzzy_job action=read job_id=${id} part=patch, ou git -C "${job.worktree}" diff), rode os testes no worktree "${job.worktree}". Depois: yzzy_job action=land job_id=${id} (aplica na sua árvore SEM commit) ou action=discard. Para pedir ajustes: yzzy_job action=follow_up job_id=${id} message="...".`
    : consult
      ? `Compare com sua própria análise ponto a ponto. Se discordar, responda com yzzy_job action=follow_up job_id=${id} message="<sua crítica>". Convergiu quando stance=agreed e sem mudanças pendentes.`
      : `Use este digest; confira só os trechos citados antes de agir. Relatório completo: yzzy_job action=read job_id=${id}.`;
  const out: ToolOut = { text: render({ nonce: n, header, status: 'done', instruction, body }), data: { status: 'done', job_id: id, saved, files: diffInfo?.files, violation } };
  if (cancelled) {
    ledger.upsertJob({ ...job, status: 'cancelled', finished: Date.now(), conversation: res.sessionId ?? null, model: header.modelo, result: out.text });
    return { ...out, data: { ...out.data, status: 'cancelled' } };
  }
  ledger.upsertJob({ ...job, status: diffFailed ? 'error' : 'done', finished: Date.now(), conversation: res.sessionId ?? null, model: header.modelo, result: out.text });
  return out;
}

export interface JobIn {
  job_id: string;
  action: 'wait' | 'read' | 'land' | 'discard' | 'cancel' | 'follow_up';
  part?: 'report' | 'patch';
  offset?: number;
  limit?: number;
  message?: string;
  wait_s?: number;
}

export async function jobAction(input: JobIn, d: Deps, opts: { signal?: AbortSignal; onProgress?: (m: string) => void } = {}): Promise<ToolOut> {
  const j = d.ledger.job(input.job_id);
  if (!j) return { text: `job ${input.job_id} não encontrado`, isError: true, data: { status: 'error' } };
  const n = nonce();
  switch (input.action) {
    case 'wait':
      return waitFor(j.id, input.wait_s ?? d.cfg.profile.syncWaitSec, d);
    case 'read': {
      const f = join(runsDir(d.cfg), `${j.id}.${input.part === 'patch' ? 'patch' : 'md'}`);
      if (!existsSync(f)) return { text: `sem ${input.part ?? 'report'} para o job ${j.id}`, isError: true, data: { status: 'error' } };
      const all = readFileSync(f, 'utf8');
      const off = Math.max(0, input.offset ?? 0);
      const lim = Math.min(Math.max(500, input.limit ?? d.cfg.policy.outputBudget.maxReturnChars), 40000);
      const chunk = all.slice(off, off + lim);
      const next = off + lim < all.length ? off + lim : null;
      return { text: render({ nonce: n, header: { job: j.id, parte: input.part ?? 'report', offset: off, total: all.length }, status: 'ok', body: chunk, instruction: next ? `Há mais: action=read offset=${next}` : 'fim do arquivo' }), data: { status: 'ok', next } };
    }
    case 'land': {
      if (j.mode !== 'write' || !j.worktree || !j.repo) return { text: 'land só vale para jobs de escrita com worktree', isError: true, data: { status: 'error' } };
      if (j.status !== 'done') return { text: `job está ${j.status}; só é possível aplicar jobs concluídos`, isError: true, data: { status: 'error' } };
      const r = await applyPatch(j.repo, join(runsDir(d.cfg), `${j.id}.patch`));
      let cleanup = '';
      if (r.ok) {
        await removeWorktree(j.repo, j.worktree).catch((e) => (cleanup = ` (aviso: worktree não removido: ${e?.message ?? e})`));
        d.ledger.upsertJob({ ...j, status: 'landed', finished: Date.now() });
      }
      return { text: render({ nonce: n, header: { job: j.id }, status: r.ok ? 'landed' : 'conflict', instruction: r.ok ? `${r.message}${cleanup}. Rode os testes na árvore principal e revise com git diff antes de commitar.` : `${r.message}. O worktree foi mantido em "${j.worktree}" para resolver manualmente.` }), isError: !r.ok, data: { status: r.ok ? 'landed' : 'conflict' } };
    }
    case 'discard': {
      if (j.worktree && j.repo) {
        try {
          await removeWorktree(j.repo, j.worktree);
        } catch (e: any) {
          return { text: render({ nonce: n, header: { job: j.id }, status: 'error', instruction: `não consegui remover o worktree "${j.worktree}" (${e?.message ?? e}). Feche processos que usem a pasta e tente discard de novo.` }), isError: true, data: { status: 'error' } };
        }
      }
      d.ledger.upsertJob({ ...j, status: 'discarded', finished: Date.now() });
      return { text: render({ nonce: n, header: { job: j.id }, status: 'discarded', instruction: 'worktree removido; nada foi aplicado.' }), data: { status: 'discarded' } };
    }
    case 'cancel': {
      live.get(j.id)?.ctl.abort();
      d.ledger.upsertJob({ ...j, status: 'cancelled', finished: Date.now() });
      return { text: render({ nonce: n, header: { job: j.id }, status: 'cancelled', instruction: 'processo do agy encerrado.' }), data: { status: 'cancelled' } };
    }
    case 'follow_up': {
      if (!j.conversation) return { text: 'este job não tem conversa do agy registrada para retomar', isError: true, data: { status: 'error' } };
      if (!input.message?.trim()) return { text: 'informe message', isError: true, data: { status: 'error' } };
      return delegate({ task: input.message, kind: j.kind as Category, mode: j.mode as Mode, cwd: j.cwd, conversation: j.conversation, model: stepSpecForId(j.model, d.cfg), wait_s: input.wait_s }, d, opts);
    }
  }
}

/** Id real do agy → 'chave:esforço' do catálogo. Ids sem sufixo de esforço (ex.: orchestrators) usam 'medium'. */
export function stepSpecForId(id: string | null | undefined, cfg: Cfg): string | undefined {
  if (!id) return undefined;
  const key = Object.entries(cfg.catalog.models).find(([, m]) => m.provider === 'agy' && m.match && new RegExp(m.match.replace('{effort}', '\\w+')).test(id))?.[0];
  if (!key) return undefined;
  const suffix = id.split('-').pop()!;
  return `${key}:${cfg.catalog.efforts.includes(suffix) ? suffix : 'medium'}`;
}

/** Roteamento a seco: mostra a decisão sem gastar token. */
export async function route(task: string, d: Deps, kind?: Category): Promise<ToolOut> {
  const quota = d.ledger.quota();
  const dec = decideDelegation({ task, kind }, d, quota);
  const fb = claudeFallbackFor(dec.tier, d.cfg);
  const head = dec.usable[0];
  const target = dec.never
    ? `fica no Claude (${dec.never})`
    : !head
      ? `fallback Claude: ${fb.subagent ?? 'modelo principal'} (${fb.alias})`
      : head.provider === 'claude'
        ? dec.tier === 'heavy' ? 'mantém no Opus' : `subagente ${fb.subagent} (${head.key})`
        : `${modelArg(head, d.cfg, d.avail)} via yzzy_delegate`;
  const lines = [
    `perfil ${d.cfg.profileName} · categoria ${dec.category} · complexidade ${dec.complexity} · tier ${dec.tier} · modo ${dec.mode} · regra ${dec.policyId}`,
    `razões: ${dec.reasons.join('; ')}`,
    `destino: ${target}`,
    `cadeia utilizável: ${dec.usable.map(label).join(' → ') || '(nenhuma)'}`,
    ...dec.skipped.map((s) => `  ✗ ${label(s.step)} — ${s.reason}`),
  ];
  return { text: lines.join('\n'), data: { ...dec, target, usable: dec.usable.map(label), skipped: dec.skipped.map((s) => ({ step: label(s.step), reason: s.reason })) } };
}

const pctTxt = (x?: number) => (x === undefined ? '?' : `${Math.round(x * 100)}%`);

export async function status(d: Deps, opts: { refresh?: boolean } = {}): Promise<ToolOut> {
  const quota = opts.refresh ? await refreshQuota(d.cfg, d.ledger, { force: true, agyInstalled: d.avail.installed.agy }) : d.ledger.quota();
  const cd = d.ledger.cooling();
  const dayStart = new Date();
  dayStart.setHours(0, 0, 0, 0);
  const savedToday = d.ledger.savedSince(dayStart.getTime());
  const savedWeek = d.ledger.savedSince(Date.now() - 7 * 86400_000);
  const recent = d.ledger.recent(8).filter((r) => r.source === 'mcp' && r.phase !== 'exec');
  const q = [...quota].map(([k, v]) => `${d.cfg.catalog.quotaGroups[k]?.label ?? k}: ${pctTxt(v.remaining)}${v.resetAt && fmtReset(v.resetAt) ? ` (reset ${fmtReset(v.resetAt)})` : ''}`);
  const lines = [
    `perfil: ${d.cfg.profileName} — ${d.cfg.profile.description}`,
    `cotas: ${q.join(' · ') || 'sem leitura ainda (use refresh)'}`,
    `pausas: ${[...cd].map(([k, v]) => `${k} até ${new Date(v.until).toLocaleString('pt-BR')} (${v.reason.slice(0, 60)})`).join('; ') || 'nenhuma'}`,
    `poupado (estimativa): hoje ~${savedToday} tok · 7 dias ~${savedWeek} tok`,
    `debug: ${debugOn(d.ledger) ? 'on' : 'off'} · agy modelos: ${d.avail.agyModels ? [...d.avail.agyModels].join(', ') : 'não verificado'}`,
    'últimas decisões:',
    ...recent.map((r) => `  ${new Date(r.ts).toLocaleTimeString('pt-BR')} ${r.category}/${r.tier} → ${r.model}${r.status !== 'ok' ? ` [${r.status}]` : ''}${r.saved_est ? ` ~${r.saved_est} tok poupados` : ''}`),
  ];
  return { text: lines.join('\n'), data: { profile: d.cfg.profileName, quota: Object.fromEntries(quota), savedToday, savedWeek } };
}

/** reset pode vir como ISO (agy) ou epoch em segundos (statusline do Claude). */
function fmtReset(r: string | number): string | undefined {
  const n = Number(r);
  const dt = Number.isFinite(n) && String(r).trim() !== '' ? new Date(n < 1e12 ? n * 1000 : n) : new Date(String(r));
  if (Number.isNaN(dt.getTime())) return String(r);
  if (dt.getUTCFullYear() < 2000) return undefined; // epoch/vazio: sem reset conhecido
  return dt.toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
}
