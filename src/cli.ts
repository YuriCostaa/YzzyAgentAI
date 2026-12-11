import { join, resolve } from 'node:path';
import type { Step } from './types.ts';
import { loadConfig, dataDir, setActiveProfile } from './config.ts';
import { Ledger } from './ledger.ts';
import { probeCached, agyUsage } from './probe.ts';
import { refreshQuota } from './quota.ts';
import { claudeAdapter } from './adapters/claude.ts';
import { agyAdapter } from './adapters/agy.ts';
import { decide, runTask } from './orchestrator.ts';
import type { Deps } from './orchestrator.ts';
import { label } from './router.ts';
import { route, status as statusOf } from './service.ts';

const c = {
  dim: (s: string) => `\x1b[2m${s}\x1b[0m`,
  b: (s: string) => `\x1b[1m${s}\x1b[0m`,
  g: (s: string) => `\x1b[32m${s}\x1b[0m`,
  y: (s: string) => `\x1b[33m${s}\x1b[0m`,
  r: (s: string) => `\x1b[31m${s}\x1b[0m`,
  p: (s: string) => `\x1b[35m${s}\x1b[0m`,
};

const VALUE_FLAGS = ['verify', 'force', 'cwd', 'tail', 'kind'];
const BOOL_FLAGS = ['yes', 'clear', 'help', 'savings', 'refresh'];

function parseArgs(argv: string[]) {
  const flags: Record<string, string | boolean> = {};
  const rest: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const k = a.startsWith('--') ? a.slice(2) : '';
    if (VALUE_FLAGS.includes(k)) {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) throw new Error(`A opção --${k} precisa de um valor.`);
      flags[k] = next;
      i++;
    } else if (BOOL_FLAGS.includes(k)) flags[k] = true;
    else rest.push(a); // qualquer outro token faz parte do prompt
  }
  return { flags, rest };
}

async function deps(refresh = false): Promise<Deps> {
  const cfg = loadConfig();
  const ledger = new Ledger(process.env.YZZY_DB ?? join(dataDir(cfg.home), 'ledger.sqlite'));
  const avail = await probeCached(cfg, ledger, { force: refresh });
  return { cfg, avail, ledger, adapters: { claude: claudeAdapter, agy: agyAdapter } };
}

function fmtChain(title: string, ch: { usable: Step[]; skipped: { step: Step; reason: string }[] }) {
  console.log(c.b(title));
  ch.usable.forEach((s, i) => console.log(`  ${i === 0 ? c.g('▶') : ' '} ${label(s)}`));
  ch.skipped.forEach((s) => console.log(c.dim(`  ✗ ${label(s.step)} — ${s.reason}`)));
}

const HELP = `yzzy — roteador de agentes (Claude + Gemini/Antigravity)

  npm run yzzy -- probe [--refresh]           CLIs/modelos/planos/cotas detectados
  npm run yzzy -- route "<prompt>"            decisão de delegação SEM gastar token (igual ao MCP)
  npm run yzzy -- run "<prompt>" [opções]     classifica, roteia e executa tudo headless
  npm run yzzy -- status                      perfil, cotas, pausas, economia, últimas decisões
  npm run yzzy -- usage [--savings]           consumo e tokens poupados por modelo (7 dias)
  npm run yzzy -- log [--tail 20]             últimas decisões registradas
  npm run yzzy -- profile [free|plus|pro]     mostra/troca o perfil ativo
  npm run yzzy -- debug on|off                trace JSONL em data/logs/
  npm run yzzy -- cooldown [--clear]          pausas ativas / liberar

opções do run: --cwd <pasta>  --verify "<comando de teste>"  --force provedor:modelo[:esforço]  --yes
override no texto: "@<alias> ..." (aliases em config/catalog.json)`;

async function main() {
  const { flags, rest } = parseArgs(process.argv.slice(2));
  const cmd = rest[0];
  if (!cmd || cmd === 'help' || flags.help) return console.log(HELP);
  if (cmd === 'profile' && rest[1]) {
    const r = setActiveProfile(rest[1]);
    return console.log(`perfil ativo: ${r.from} → ${c.g(r.to)} (backup em ${r.backup})`);
  }

  const d = await deps(!!flags.refresh || cmd === 'probe');
  try {
    if (cmd === 'probe') {
      await refreshQuota(d.cfg, d.ledger, { force: true, agyInstalled: d.avail.installed.agy });
      console.log(c.b('Perfil ativo:'), d.cfg.profileName, c.dim(`— ${d.cfg.profile.description}`));
      console.log(c.b('Planos:'), d.cfg.profile.plans);
      console.log(c.b('Provedores utilizáveis:'), d.avail.installed);
      console.log(c.b("Modelos do 'agy models':"), d.avail.agyModels ? [...d.avail.agyModels].join(', ') : 'não verificado');
      console.log(c.b('Cotas:'), Object.fromEntries([...d.ledger.quota()].map(([k, v]) => [k, `${Math.round(v.remaining * 100)}%${v.resetAt ? ` (reset ${v.resetAt})` : ''}`])));
      const cd = d.ledger.cooling();
      console.log(c.b('Em pausa:'), cd.size ? [...cd].map(([p, v]) => `${p} até ${new Date(v.until).toLocaleString('pt-BR')}`).join(', ') : 'nenhum');
      console.log(c.b('agy usage:'), (await agyUsage()) ?? 'indisponível');
    } else if (cmd === 'route') {
      const prompt = rest.slice(1).join(' ');
      if (!prompt) return console.log('Informe o prompt.');
      console.log(c.b('Delegação (MCP / dentro do Claude Code):'));
      console.log((await route(prompt, { ...d, adapters: {} }, flags.kind as any)).text);
      const dec = decide(prompt, d, { force: flags.force as string | undefined, allowConfirm: !!flags.yes });
      console.log(c.b('\nModo yzzy run (headless):'));
      if (dec.forced) console.log(c.y('forçado:'), label(dec.forced));
      if (dec.plan) fmtChain(`Planejamento (tier ${dec.planTier}):`, dec.plan);
      if (dec.exec) fmtChain(`Execução (tier ${dec.execTier}):`, dec.exec);
    } else if (cmd === 'run') {
      const prompt = rest.slice(1).join(' ');
      if (!prompt) return console.log('Informe o prompt.');
      let lastStep = '';
      const out = await runTask(prompt, d, {
        cwd: resolve((flags.cwd as string) ?? process.cwd()),
        verify: flags.verify as string | undefined,
        force: flags.force as string | undefined,
        allowConfirm: !!flags.yes,
        onStatus: (m) => console.error(c.dim(m)),
        onEvent: (step, e) => {
          if (e.t === 'text') {
            if (lastStep !== step.key) {
              process.stdout.write(`\n${c.p(`[${label(step)}]`)} `);
              lastStep = step.key;
            }
            process.stdout.write(e.text);
          } else if (e.t === 'tool') console.error(c.dim(`  · ${step.key} usa ${e.name}`));
        },
      });
      console.log('\n');
      const tok = out.attempts.reduce((a, x) => a + x.tokens, 0);
      const cost = out.attempts.reduce((a, x) => a + (x.costUsd ?? 0), 0);
      console.log(out.ok ? c.g('✔ concluído') : c.r(`✘ ${out.error}`), c.dim(`· ${out.attempts.length} chamada(s) · ${tok} tokens${cost ? ` · US$ ${cost.toFixed(4)}` : ''}`));
      process.exitCode = out.ok ? 0 : 1;
    } else if (cmd === 'status') {
      console.log((await statusOf({ ...d, adapters: {} }, { refresh: !!flags.refresh })).text);
    } else if (cmd === 'usage') {
      const week = d.ledger.summary(Date.now() - 7 * 86400_000);
      console.log(c.b('Últimos 7 dias:'));
      if (!week.length) console.log(c.dim('  nada ainda'));
      for (const r of week)
        console.log(`  ${r.provider.padEnd(6)} ${r.model.padEnd(16)} ${String(r.runs).padStart(3)} reg.  ${String(r.tin ?? 0).padStart(8)} in  ${String(r.tout ?? 0).padStart(7)} out${flags.savings ? `  ~${r.saved} poupados` : ''}  ${r.cost ? `US$ ${r.cost.toFixed(3)}  ` : ''}${r.failures ? c.y(`${r.failures} não-ok`) : ''}`);
      console.log(c.b('Poupado (estimativa, 7 dias):'), `~${d.ledger.savedSince(Date.now() - 7 * 86400_000)} tokens do Claude`);
      console.log(c.b('Cota Gemini (agy usage):'), (await agyUsage()) ?? 'indisponível');
      console.log(c.dim('Cota do Claude: aparece na statusline (rate_limits) e em /usage dentro do Claude Code.'));
    } else if (cmd === 'log') {
      const n = Number(flags.tail ?? 20);
      for (const r of d.ledger.recent(n).reverse())
        console.log(`${new Date(r.ts).toLocaleString('pt-BR')}  ${String(r.source ?? '-').padEnd(4)} ${String(r.profile ?? '-').padEnd(5)} ${String(r.category).padEnd(11)} ${String(r.tier ?? '-').padEnd(7)} ${String(r.model).padEnd(14)} ${String(r.effort).padEnd(6)} ${String(r.status).padEnd(13)} ${r.tokens_in ?? 0}+${r.tokens_out ?? 0}${r.saved_est ? c.g(` ~${r.saved_est} poupados`) : ''}${r.fallback_from ? c.y(` (failover de ${r.fallback_from})`) : ''}  ${c.dim(String(r.task ?? '').slice(0, 60))}`);
    } else if (cmd === 'profile') {
      console.log(`perfil ativo: ${c.g(d.cfg.profileName)} — ${d.cfg.profile.description}`);
    } else if (cmd === 'debug') {
      const on = rest[1] === 'on';
      d.ledger.set('debug', on ? 'on' : null);
      console.log(`debug ${on ? 'ligado (data/logs/yzzy-AAAAMMDD.jsonl)' : 'desligado'}`);
    } else if (cmd === 'cooldown') {
      if (flags.clear) {
        d.ledger.clearCooldown();
        console.log('pausas removidas');
      } else console.log([...d.ledger.cooling()].map(([p, v]) => `${p}: até ${new Date(v.until).toLocaleString('pt-BR')} — ${v.reason}`).join('\n') || 'nenhum provedor em pausa');
    } else console.log(HELP);
  } finally {
    d.ledger.close();
  }
}

main().catch((e) => {
  console.error(c.r(String(e?.stack ?? e)));
  process.exit(1);
});
