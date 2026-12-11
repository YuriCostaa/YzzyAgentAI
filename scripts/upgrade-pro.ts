// "Já assinei o Gemini Pro": confere cota e modelos reais, compara roteamento plus × pro e (com --apply) troca o perfil.
//   npm run upgrade:pro                 relatório (não muda nada)
//   npm run upgrade:pro -- --smoke      + 1 chamada mínima por modelo novo do catálogo encontrado no agy
//   npm run upgrade:pro -- --apply      + backup e perfil ativo = pro
import { join } from 'node:path';
import { loadConfig, dataDir, setActiveProfile } from '../src/config.ts';
import { Ledger } from '../src/ledger.ts';
import { probe } from '../src/probe.ts';
import { parseAgyUsage } from '../src/quota.ts';
import { capture, binCmd } from '../src/proc.ts';
import { decideDelegation } from '../src/service.ts';
import { label } from '../src/router.ts';
import { agyAdapter } from '../src/adapters/agy.ts';

const flags = new Set(process.argv.slice(2));
const TASKS = [
  'onde fica a função que grava cooldowns?',
  'pesquise na web o changelog da última versão do node',
  'gere um script de exemplo para popular o banco local',
  'escreva a documentação do módulo de quota',
  'implemente o endpoint de cadastro com validação',
  'crie um componente de tela de login com css',
  'tem um bug: o teste de worktree falha às vezes',
  'revise o diff atual procurando bugs',
  'planeje a arquitetura do sistema de plugins',
  'refatore todo o sistema de autenticação em produção',
  'leia todos os arquivos de src e resuma a arquitetura (contexto enorme)',
  'renomeie essa variável (typo)',
];

async function main() {
  const base = loadConfig();
  console.log('== 1. agy usage --json ==');
  const u = await capture(binCmd('agy'), ['usage', '--json'], 30_000);
  const groups = parseAgyUsage(u.out);
  if (!groups.length) console.log('  (sem dados — rode `agy` e faça login, ou a assinatura ainda não propagou)');
  for (const g of groups) for (const b of g.buckets) console.log(`  ${g.name} · ${b.window ?? b.id}: ${Math.round(b.remaining * 100)}% (reset ${b.resetAt ?? '?'})`);
  const known = new Set(Object.values(base.catalog.quotaGroups).map((q) => q.usageGroup?.toLowerCase()).filter(Boolean));
  const newGroups = groups.filter((g) => !known.has(g.name.toLowerCase()));
  if (newGroups.length) console.log(`  ! grupos novos sem mapeamento em catalog.json quotaGroups: ${newGroups.map((g) => g.name).join(', ')}`);

  console.log('\n== 2. agy models × catálogo ==');
  const av = await probe(base);
  const ids = [...(av.agyModels ?? [])];
  console.log(`  agy lista: ${ids.join(', ') || '(nada)'}`);
  const mapped = new Set<string>();
  const found: string[] = [];
  for (const [key, m] of Object.entries(base.catalog.models)) {
    if (m.provider !== 'agy' || !m.match) continue;
    const hits = ids.filter((id) => base.catalog.efforts.some((e) => new RegExp(m.match!.replace('{effort}', e)).test(id)));
    hits.forEach((h) => mapped.add(h));
    console.log(`  ${key.padEnd(14)} ${hits.length ? `✔ ${hits.join(', ')}` : m.placeholder ? '… placeholder ainda não listado' : '✘ não encontrado'}`);
    if (hits.length && m.placeholder) found.push(key);
  }
  const unmapped = ids.filter((id) => !mapped.has(id));
  if (unmapped.length) console.log(`  ! ids sem entrada no catálogo (adicione em config/catalog.json → models): ${unmapped.join(', ')}`);

  console.log('\n== 3. roteamento plus × pro (dry-run, 0 token) ==');
  const ledger = new Ledger(':memory:');
  const quota = new Map(groups.length ? [['agy:gemini', { remaining: groups[0].buckets[0].remaining, ts: Date.now() }]] : []);
  for (const t of TASKS) {
    const row = ['plus', 'pro'].map((p) => {
      const d = { cfg: loadConfig({ profile: p }), ledger, avail: av, adapters: {} };
      const dec = decideDelegation({ task: t }, d as any, quota as any);
      return `${dec.tier}→${dec.usable[0] ? label(dec.usable[0]) : 'Opus'}`;
    });
    console.log(`  ${t.slice(0, 48).padEnd(48)} | plus: ${row[0].padEnd(26)} | pro: ${row[1]}${row[0] !== row[1] ? '  ◀' : ''}`);
  }
  ledger.close();

  if (flags.has('--smoke')) {
    console.log('\n== 4. smoke (1 chamada mínima por modelo novo) ==');
    for (const key of found) {
      const m = base.catalog.models[key];
      const id = ids.find((x) => new RegExp(m.match!.replace('{effort}', 'low')).test(x)) ?? ids.find((x) => new RegExp(m.match!.replace('{effort}', '\\w+')).test(x));
      if (!id) continue;
      const r = await agyAdapter.run({ prompt: 'Responda apenas: ok', model: id, effort: 'low', mode: 'read', cwd: process.cwd(), settings: base.policy.agySettings.read, timeoutMs: 120_000 }, () => {});
      console.log(`  ${id}: ${r.ok ? '✔' : `✘ ${r.kind} ${r.message?.slice(0, 100)}`} (${r.usage.in}+${r.usage.out} tok)`);
    }
    if (!found.length) console.log('  nenhum modelo novo do catálogo apareceu no agy ainda');
  }

  if (flags.has('--apply')) {
    const r = setActiveProfile('pro');
    const l = new Ledger(process.env.YZZY_DB ?? join(dataDir(base.home), 'ledger.sqlite'));
    l.set('probe', null); // força nova sondagem com o plano novo
    l.close();
    console.log(`\n✔ perfil ativo: ${r.from} → pro (backup ${r.backup}). Vale na próxima chamada (o MCP relê a config).`);
  } else console.log('\nNada foi alterado. Para ativar: npm run upgrade:pro -- --apply');
}

main().catch((e) => {
  console.error(e?.stack ?? e);
  process.exit(1);
});
