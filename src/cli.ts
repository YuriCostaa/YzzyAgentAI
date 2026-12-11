import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Provider, RoutingConfig, Step } from './types.ts';
import { Ledger } from './ledger.ts';
import { probe, agyUsage } from './probe.ts';
import { claudeAdapter } from './adapters/claude.ts';
import { agyAdapter } from './adapters/agy.ts';
import { decide, runTask } from './orchestrator.ts';
import type { Deps } from './orchestrator.ts';
import { label } from './router.ts';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CONFIG = process.env.YZZY_CONFIG ?? join(ROOT, 'config', 'routing.json');
const DB = process.env.YZZY_DB ?? join(ROOT, 'data', 'ledger.sqlite');

const c = {
  dim: (s: string) => `\x1b[2m${s}\x1b[0m`,
  b: (s: string) => `\x1b[1m${s}\x1b[0m`,
  g: (s: string) => `\x1b[32m${s}\x1b[0m`,
  y: (s: string) => `\x1b[33m${s}\x1b[0m`,
  r: (s: string) => `\x1b[31m${s}\x1b[0m`,
  p: (s: string) => `\x1b[35m${s}\x1b[0m`,
};

const VALUE_FLAGS = ['verify', 'force', 'cwd'];
const BOOL_FLAGS = ['yes', 'clear', 'help'];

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
    else rest.push(a); // qualquer outro token (inclusive "--verbose" dentro do texto) faz parte do prompt
  }
  return { flags, rest };
}

async function deps(): Promise<Deps> {
  const cfg = JSON.parse(readFileSync(CONFIG, 'utf8')) as RoutingConfig;
  const avail = await probe();
  return { cfg, avail, ledger: new Ledger(DB), adapters: { claude: claudeAdapter, agy: agyAdapter } };
}

function fmtChain(title: string, ch: { usable: Step[]; skipped: { step: Step; reason: string }[] }) {
  console.log(c.b(title));
  ch.usable.forEach((s, i) => console.log(`  ${i === 0 ? c.g('▶') : ' '} ${label(s)}`));
  ch.skipped.forEach((s) => console.log(c.dim(`  ✗ ${label(s.step)} — ${s.reason}`)));
}

const HELP = `yzzy — roteador de agentes (Claude + Gemini/Antigravity)

  node src/cli.ts probe                       mostra CLIs/modelos/planos detectados
  node src/cli.ts route "<prompt>"            mostra a decisão SEM gastar token
  node src/cli.ts run "<prompt>" [opções]     classifica, roteia e executa
  node src/cli.ts usage                       consumo registrado + cota do Gemini
  node src/cli.ts cooldown --clear            libera provedores em pausa

opções do run: --cwd <pasta>  --verify "<comando de teste>"  --force claude:opus[:esforço]  --yes
override no texto: "@opus ...", "@haiku ...", "@hydrogen ..."`;

async function main() {
  const { flags, rest } = parseArgs(process.argv.slice(2));
  const cmd = rest[0];
  if (!cmd || cmd === 'help' || flags.help) return console.log(HELP);

  const d = await deps();
  try {
    if (cmd === 'probe') {
      console.log(c.b('Planos (config/routing.json):'), d.cfg.plans);
      console.log(c.b('CLIs instalados:'), d.avail.installed);
      console.log(c.b("Modelos do 'agy models':"), d.avail.agyModels ? [...d.avail.agyModels].join(', ') : 'não verificado');
      const cd = d.ledger.cooling();
      console.log(c.b('Em pausa:'), cd.size ? [...cd].map(([p, v]) => `${p} até ${new Date(v.until).toLocaleTimeString('pt-BR')}`).join(', ') : 'nenhum');
      console.log(c.b('Cota Gemini:'), (await agyUsage()) ?? 'indisponível');
    } else if (cmd === 'route') {
      const prompt = rest.slice(1).join(' ');
      if (!prompt) return console.log('Informe o prompt.');
      const dec = decide(prompt, d, { force: flags.force as string | undefined, allowConfirm: !!flags.yes });
      const cl = dec.classification;
      console.log(`${c.b('categoria')} ${cl.category}  ${c.b('complexidade')} ${cl.complexity}  ${c.b('risco')} ${cl.risk}`);
      console.log(c.dim(cl.reasons.join(' · ')));
      if (dec.forced) console.log(c.y('forçado:'), label(dec.forced));
      if (dec.plan) fmtChain('Planejamento (modo plan):', dec.plan);
      if (dec.exec) fmtChain('Execução:', dec.exec);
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
    } else if (cmd === 'usage') {
      const week = d.ledger.summary(Date.now() - 7 * 86400_000);
      console.log(c.b('Últimos 7 dias (registrado pela IDE):'));
      if (!week.length) console.log(c.dim('  nada ainda'));
      for (const r of week)
        console.log(`  ${r.provider.padEnd(6)} ${r.model.padEnd(16)} ${String(r.runs).padStart(3)} chamadas  ${String(r.tin).padStart(8)} in  ${String(r.tout).padStart(7)} out  ${r.cost ? `US$ ${r.cost.toFixed(3)}  ` : ''}${r.failures ? c.y(`${r.failures} falha(s)`) : ''}`);
      console.log(c.b('Cota Gemini (agy usage):'), (await agyUsage()) ?? 'indisponível');
      console.log(c.dim('Claude Pro: veja /usage dentro do Claude Code (não há comando headless).'));
    } else if (cmd === 'cooldown') {
      if (flags.clear) {
        d.ledger.clearCooldown();
        console.log('pausas removidas');
      } else console.log([...d.ledger.cooling()].map(([p, v]) => `${p}: ${v.reason}`).join('\n') || 'nenhum provedor em pausa');
    } else console.log(HELP);
  } finally {
    d.ledger.close();
  }
}

main().catch((e) => {
  console.error(c.r(String(e?.stack ?? e)));
  process.exit(1);
});

export type { Provider };
