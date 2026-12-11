import type { Category, Classification, Policy } from './types.ts';

// \b do JS é ASCII-only ('está'/'não' quebravam): nas pontas vira lookaround Unicode.
export const rx = (src: string) =>
  new RegExp(src.replace(/^\\b/, '(?<![\\p{L}\\p{N}_])').replace(/\\b$/, '(?![\\p{L}\\p{N}_])'), 'iu');

interface Compiled {
  rules: Array<{ id: string; cat: Category; re: RegExp; why: string }>;
  mods: Array<{ id: string; re: RegExp; delta: number; why: string; risk?: 'high' }>;
  never: RegExp;
}
const cache = new WeakMap<Policy, Compiled>();

function compiled(p: Policy): Compiled {
  let c = cache.get(p);
  if (!c) {
    c = {
      rules: p.classifier.rules.map((r) => ({ ...r, re: rx(r.re) })),
      mods: p.classifier.modifiers.map((m) => ({ ...m, re: rx(m.re) })),
      never: rx(p.neverDelegate.re),
    };
    cache.set(p, c);
  }
  return c;
}

/** Classificação determinística por regras do policy.json (custo zero de token). */
export function classify(prompt: string, policy: Policy): Classification {
  const c = compiled(policy);
  const reasons: string[] = [];
  let category: Category = policy.classifier.defaultCategory;
  let policyId = 'default';
  const hit = c.rules.find((r) => r.re.test(prompt));
  if (hit) {
    category = hit.cat;
    policyId = hit.id;
    reasons.push(hit.why);
  } else reasons.push('sem regra específica: implementação padrão');

  let cx = policy.classifier.baseComplexity[category] ?? 2;
  let risk: 'low' | 'high' = 'low';
  for (const m of c.mods) {
    if (!m.re.test(prompt)) continue;
    cx += m.delta;
    reasons.push(m.why);
    if (m.risk === 'high') risk = 'high';
  }
  if (prompt.length > policy.classifier.longPromptChars) {
    cx += 1;
    reasons.push('prompt longo (+1)');
  }
  const complexity = Math.min(5, Math.max(1, cx)) as Classification['complexity'];
  return { category, complexity, risk, reasons, policyId };
}

/** Tarefa que nunca deve sair do Claude (segredos, deploy, ação irreversível). */
export function neverDelegate(prompt: string, policy: Policy): string | null {
  return compiled(policy).never.test(prompt) ? policy.neverDelegate.why : null;
}

/** Override manual no início do texto: "@<alias> faça X". Aliases vêm do catálogo. */
export function parseOverride(prompt: string, aliases: Record<string, string>): { key?: string; prompt: string } {
  const m = prompt.match(/^@([a-z][\w-]*)\b\s*/i);
  if (!m) return { prompt };
  const key = aliases[m[1].toLowerCase()];
  if (!key) return { prompt };
  return { key, prompt: prompt.slice(m[0].length) };
}
