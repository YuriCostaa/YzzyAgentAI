import { readFileSync, writeFileSync, copyFileSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Catalog, Cfg, Policy, Profile, Tier } from './types.ts';

export const HOME = process.env.YZZY_HOME ? resolve(process.env.YZZY_HOME) : resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const configDir = (home = HOME) => process.env.YZZY_CONFIG_DIR ?? join(home, 'config');
export const dataDir = (home = HOME) => process.env.YZZY_DATA_DIR ?? join(home, 'data');

const TIERS: Tier[] = ['light', 'web', 'medium', 'review', 'heavy'];

/** Lê JSON tolerando BOM (arquivos salvos pelo PowerShell). */
export function readJson<T = any>(path: string): T {
  let s = readFileSync(path, 'utf8');
  if (s.charCodeAt(0) === 0xfeff) s = s.slice(1);
  try {
    return JSON.parse(s) as T;
  } catch (e: any) {
    throw new Error(`JSON inválido em ${path}: ${e.message}`);
  }
}

/** Valida referências cruzadas: erros claros em vez de falhas no meio de uma tarefa. */
export function validate(catalog: Catalog, profiles: { active: string; profiles: Record<string, Profile> }, policy: Policy, active: string): string[] {
  const errs: string[] = [];
  const efforts = new Set(catalog.efforts);
  const checkSpec = (spec: string, where: string) => {
    const [p, m, e] = spec.split(':');
    const key = `${p}:${m}`;
    const def = catalog.models[key];
    if (!def) return errs.push(`${where}: modelo "${key}" não existe no catalog.json`);
    if (!e || !efforts.has(e)) errs.push(`${where}: esforço "${e}" inválido em "${spec}"`);
    if (def.efforts && e && !def.efforts.includes(e)) errs.push(`${where}: ${key} não aceita esforço "${e}"`);
  };
  for (const [k, def] of Object.entries(catalog.models)) {
    if (!catalog.providers[def.provider]) errs.push(`modelo ${k}: provedor "${def.provider}" desconhecido`);
    if (!catalog.quotaGroups[def.quotaGroup]) errs.push(`modelo ${k}: grupo de cota "${def.quotaGroup}" desconhecido`);
    if (!k.startsWith(`${def.provider}:`)) errs.push(`modelo ${k}: a chave deve começar com "${def.provider}:"`);
  }
  for (const t of TIERS) {
    if (!catalog.tiers[t]?.length) errs.push(`catalog.tiers.${t} vazio`);
    for (const s of catalog.tiers[t] ?? []) checkSpec(s, `catalog.tiers.${t}`);
    if (!catalog.models[catalog.claudeFallback?.[t]]) errs.push(`catalog.claudeFallback.${t} inválido`);
  }
  for (const [a, k] of Object.entries(catalog.aliases)) if (!catalog.models[k]) errs.push(`alias @${a} aponta para "${k}" inexistente`);
  for (const k of catalog.ladder) if (!catalog.models[k]) errs.push(`ladder: "${k}" inexistente`);
  if (!profiles.profiles[active]) errs.push(`perfil ativo "${active}" não existe (perfis: ${Object.keys(profiles.profiles).join(', ')})`);
  for (const [name, p] of Object.entries(profiles.profiles)) {
    for (const t of p.delegateTiers) if (!TIERS.includes(t)) errs.push(`perfil ${name}: tier "${t}" desconhecido`);
    if (!efforts.has(p.effortCap)) errs.push(`perfil ${name}: effortCap "${p.effortCap}" inválido`);
    for (const [t, chain] of Object.entries(p.tierOverrides ?? {})) for (const s of chain ?? []) checkSpec(s, `perfil ${name}.tierOverrides.${t}`);
    for (const t of TIERS) if (typeof p.reserve?.[t] !== 'number') errs.push(`perfil ${name}: reserve.${t} ausente`);
  }
  for (const r of policy.classifier.rules) {
    if (!policy.categories[r.cat]) errs.push(`policy: regra ${r.id} usa categoria "${r.cat}" sem entrada em categories`);
    try {
      new RegExp(r.re);
    } catch {
      errs.push(`policy: regex inválida na regra ${r.id}`);
    }
  }
  for (const [c, def] of Object.entries(policy.categories)) {
    for (const b of ['low', 'mid', 'high'] as const) if (!TIERS.includes(def.tiers?.[b])) errs.push(`policy.categories.${c}.tiers.${b} inválido`);
    if (def.tiers?.trivial !== undefined && !TIERS.includes(def.tiers.trivial)) errs.push(`policy.categories.${c}.tiers.trivial inválido`);
  }
  return errs;
}

export function loadConfig(opts: { home?: string; profile?: string } = {}): Cfg {
  const home = opts.home ?? HOME;
  const dir = configDir(home);
  const catalog = readJson<Catalog>(join(dir, 'catalog.json'));
  const profiles = readJson<{ active: string; profiles: Record<string, Profile> }>(join(dir, 'profiles.json'));
  const policy = readJson<Policy>(join(dir, 'policy.json'));
  const active = opts.profile ?? process.env.YZZY_PROFILE ?? profiles.active;
  const errs = validate(catalog, profiles, policy, active);
  if (errs.length) throw new Error(`Configuração inválida (${dir}):\n- ${errs.join('\n- ')}`);
  return { catalog, profile: profiles.profiles[active], profileName: active, policy, home };
}

/** Troca o perfil ativo gravando profiles.json (com backup). Valida antes de gravar. */
export function setActiveProfile(name: string, home = HOME): { from: string; to: string; backup: string } {
  const path = join(configDir(home), 'profiles.json');
  const data = readJson(path);
  if (!data.profiles?.[name]) throw new Error(`perfil "${name}" não existe (disponíveis: ${Object.keys(data.profiles ?? {}).join(', ')})`);
  loadConfig({ home, profile: name }); // valida a combinação
  const backup = `${path}.bak`;
  if (existsSync(path)) copyFileSync(path, backup);
  const from = data.active;
  data.active = name;
  writeFileSync(path, JSON.stringify(data, null, 2) + '\n', 'utf8');
  return { from, to: name, backup };
}
