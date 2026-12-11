import type { Availability, Bucket, Category, Cfg, Provider, QuotaInfo, Step, Tier } from './types.ts';

export function bucketOf(complexity: number): Bucket {
  return complexity <= 2 ? 'low' : complexity === 3 ? 'mid' : 'high';
}

export function tierFor(category: Category, complexity: number, cfg: Cfg): Tier {
  const def = cfg.policy.categories[category];
  if (!def) throw new Error(`categoria sem política: ${category}`);
  // 'trivial' (opcional) separa complexidade 1 (typo/rename) do resto do bucket low
  if (complexity <= 1 && def.tiers.trivial) return def.tiers.trivial;
  return def.tiers[bucketOf(complexity)];
}

export function parseStep(spec: string, cfg: Cfg): Step {
  const [p, m, effort = 'medium'] = spec.split(':');
  const key = `${p}:${m}`;
  const def = cfg.catalog.models[key];
  if (!def) throw new Error(`Modelo desconhecido no catálogo: ${key}`);
  return { key, provider: def.provider, effort };
}

/** Cadeia de prioridade do tier: override do perfil ativo ou a do catálogo. */
export function chainForTier(tier: Tier, cfg: Cfg): Step[] {
  const specs = cfg.profile.tierOverrides?.[tier] ?? cfg.catalog.tiers[tier];
  return specs.map((s) => parseStep(s, cfg));
}

const effortRank = (cfg: Cfg, e: string) => cfg.catalog.efforts.indexOf(e);

/** Compara versões capturadas no 'match' ("4", "4.5", "5-5"): por partes numéricas. */
export function cmpVersion(a: string, b: string): number {
  const pa = a.split(/[.-]/).map(Number);
  const pb = b.split(/[.-]/).map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d;
  }
  return 0;
}

/** Escolhe o id real: o template do catálogo ou, se houver 'match', a versão mais nova listada em `agy models`. */
export function modelArg(step: Step, cfg: Cfg, avail?: Availability | null): string {
  const def = cfg.catalog.models[step.key];
  const fallback = def.arg.replace('{effort}', step.effort);
  if (step.provider !== 'agy' || !def.match || !avail?.agyModels) return fallback;
  const re = new RegExp(def.match.replace('{effort}', step.effort.replace(/[^\w-]/g, '')));
  let best: { id: string; ver: string } | null = null;
  for (const id of avail.agyModels) {
    const m = id.match(re);
    if (!m) continue;
    const ver = m[1] ?? '0'; // match sem grupo de versão (id fixo) casa uma vez só
    if (!best || cmpVersion(ver, best.ver) > 0) best = { id, ver };
  }
  return best?.id ?? fallback;
}

export interface Skip {
  step: Step;
  reason: string;
}

export interface Ctx {
  cfg: Cfg;
  avail: Availability;
  /** pausas por provedor, grupo de cota ou modelo */
  cooling: Map<string, { until: number; reason: string }>;
  /** cota restante por grupo (chave do catálogo) */
  quota?: Map<string, QuotaInfo>;
  tier?: Tier;
  allowConfirm?: boolean;
  /** override manual: ignora reserva/cap/pausa, nunca plano */
  forced?: boolean;
}

const pct = (x: number) => `${Math.round(x * 100)}%`;

export function unavailableReason(step: Step, ctx: Ctx): string | null {
  const { cfg } = ctx;
  const def = cfg.catalog.models[step.key];
  const prov = cfg.catalog.providers[step.provider];
  if (!prov || prov.enabled === false) return `provedor ${step.provider} desligado no catálogo`;
  if (def.enabled === false) return `modelo ${step.key} desligado no catálogo`;
  if (!ctx.avail.installed[step.provider])
    return step.provider === 'gemini-api' ? `variável ${prov.envKey} não definida` : `CLI ${step.provider} não instalado`;
  const plan = cfg.profile.plans[step.provider];
  if (!def.plans.includes('*') && !def.plans.includes(plan)) return `exige plano ${def.plans.join('/')} (perfil ${cfg.profileName}: ${plan})`;
  if (def.confirm && !ctx.allowConfirm) return 'pode gastar créditos extras: use --yes para permitir';
  if (step.provider !== 'claude' && ctx.tier && !ctx.forced && !cfg.profile.delegateTiers.includes(ctx.tier))
    return `perfil ${cfg.profileName} não delega o tier ${ctx.tier} para ${step.provider}`;
  if (step.provider === 'agy' && !ctx.forced && effortRank(cfg, step.effort) > effortRank(cfg, cfg.profile.effortCap))
    return `esforço ${step.effort} acima do teto do perfil (${cfg.profile.effortCap})`;
  if (!ctx.forced) {
    for (const k of [step.key, def.quotaGroup, step.provider]) {
      const cd = ctx.cooling.get(k);
      if (cd) return `em pausa até ${new Date(cd.until).toLocaleString('pt-BR')} (${cd.reason})`;
    }
    const q = ctx.quota?.get(def.quotaGroup);
    if (q && step.provider !== 'claude' && ctx.tier) {
      const min = cfg.profile.reserve[ctx.tier] ?? 0;
      if (q.remaining < min) return `cota ${cfg.catalog.quotaGroups[def.quotaGroup]?.label ?? def.quotaGroup} em ${pct(q.remaining)} < reserva ${pct(min)} do tier ${ctx.tier}`;
    }
  }
  if (step.provider === 'agy' && ctx.avail.agyModels) {
    const id = modelArg(step, cfg, ctx.avail);
    if (!ctx.avail.agyModels.has(id)) return `modelo ${id} não aparece em 'agy models'${def.placeholder ? ' (placeholder do catálogo)' : ''}`;
  }
  return null;
}

/** Claude perto do limite (dado vindo da statusline): preferir o agy. */
export function claudeBusy(ctx: Ctx): boolean {
  const q = ctx.quota?.get('claude:sub');
  return !!q && 1 - q.remaining >= ctx.cfg.profile.claudeBusyPct / 100;
}

/** Filtra a cadeia pelo que realmente está disponível e aplica preferências; devolve os descartes com motivo. */
export function resolveChain(chain: Step[], ctx: Ctx, opts: { prefer?: Provider; avoidProvider?: Provider } = {}): { usable: Step[]; skipped: Skip[] } {
  const usable: Step[] = [];
  const skipped: Skip[] = [];
  for (const s of chain) {
    const why = unavailableReason(s, ctx);
    if (why) skipped.push({ step: s, reason: why });
    else usable.push(s);
  }
  const prefer = claudeBusy(ctx) ? 'agy' : opts.prefer;
  const score = (s: Step) => (opts.avoidProvider && s.provider === opts.avoidProvider ? 2 : 0) + (prefer && s.provider !== prefer ? 1 : 0);
  usable.sort((a, b) => score(a) - score(b)); // sort estável: mantém a ordem do catálogo no empate
  return { usable, skipped };
}

/** Modelos Claude acima do mais forte da cadeia, para escalonar quando a qualidade falha. */
export function ladderAbove(chain: Step[], cfg: Cfg): Step[] {
  let top = -1;
  for (const s of chain) top = Math.max(top, cfg.catalog.ladder.indexOf(s.key));
  return cfg.catalog.ladder.slice(top + 1).map((key) => ({ key, provider: cfg.catalog.models[key].provider, effort: 'high' }));
}

/** Passo Claude de fallback para o tier (vira instrução de subagente no MCP). */
export function claudeFallbackFor(tier: Tier, cfg: Cfg): { key: string; alias: string; subagent?: string } {
  const key = cfg.catalog.claudeFallback[tier];
  const def = cfg.catalog.models[key];
  return { key, alias: def.arg, subagent: def.subagent };
}

export const label = (s: Step) => `${s.key}@${s.effort}`;
