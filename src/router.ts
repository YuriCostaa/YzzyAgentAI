import type { Availability, Bucket, Category, Provider, RoutingConfig, Step } from './types.ts';

export function bucketOf(complexity: number): Bucket {
  return complexity <= 2 ? 'low' : complexity === 3 ? 'mid' : 'high';
}

export function parseStep(spec: string, cfg: RoutingConfig): Step {
  const [p, m, effort = 'medium'] = spec.split(':');
  const key = `${p}:${m}`;
  const def = cfg.models[key];
  if (!def) throw new Error(`Modelo desconhecido na config: ${key}`);
  return { key, provider: def.provider, effort };
}

export function chainFor(category: Category, complexity: number, cfg: RoutingConfig): Step[] {
  const specs = cfg.categories[category]?.[bucketOf(complexity)];
  if (!specs) throw new Error(`Sem cadeia para ${category}/${bucketOf(complexity)}`);
  return specs.map((s) => parseStep(s, cfg));
}

/** Argumento final de --model para o CLI. */
export function modelArg(step: Step, cfg: RoutingConfig): string {
  return cfg.models[step.key].arg.replace('{effort}', step.effort);
}

export interface Skip {
  step: Step;
  reason: string;
}

export interface Ctx {
  cfg: RoutingConfig;
  avail: Availability;
  cooling: Map<Provider, { until: number; reason: string }>;
  allowConfirm?: boolean;
}

export function unavailableReason(step: Step, ctx: Ctx): string | null {
  const def = ctx.cfg.models[step.key];
  const plan = ctx.cfg.plans[step.provider];
  if (!ctx.avail.installed[step.provider]) return `CLI ${step.provider} não instalado`;
  if (!def.plans.includes(plan)) return `exige plano ${def.plans.join('/')} (você: ${plan})`;
  if (def.confirm && !ctx.allowConfirm) return 'pode gastar créditos extras: use --yes para permitir';
  const cd = ctx.cooling.get(step.provider);
  if (cd) return `em pausa até ${new Date(cd.until).toLocaleTimeString('pt-BR')} (${cd.reason})`;
  if (step.provider === 'agy' && ctx.avail.agyModels && !ctx.avail.agyModels.has(modelArg(step, ctx.cfg)))
    return `modelo ${modelArg(step, ctx.cfg)} não aparece em 'agy models'`;
  return null;
}

/** Filtra a cadeia pelo que realmente está disponível; devolve também o motivo de cada descarte. */
export function resolveChain(chain: Step[], ctx: Ctx, opts: { avoidProvider?: Provider } = {}): { usable: Step[]; skipped: Skip[] } {
  const usable: Step[] = [];
  const skipped: Skip[] = [];
  for (const s of chain) {
    const why = unavailableReason(s, ctx);
    if (why) skipped.push({ step: s, reason: why });
    else usable.push(s);
  }
  if (opts.avoidProvider) {
    // revisão cruzada: prefere outro provedor que o autor, mas mantém o resto como reserva
    usable.sort((a, b) => Number(a.provider === opts.avoidProvider) - Number(b.provider === opts.avoidProvider));
  }
  return { usable, skipped };
}

/** Passos acima do último modelo Claude da cadeia, para escalonar quando a qualidade falha. */
export function ladderAbove(chain: Step[], cfg: RoutingConfig): Step[] {
  let top = -1;
  for (const s of chain) top = Math.max(top, cfg.ladder.indexOf(s.key));
  return cfg.ladder.slice(top + 1).map((key) => ({ key, provider: cfg.models[key].provider, effort: 'high' }));
}

export const label = (s: Step) => `${s.key}@${s.effort}`;
