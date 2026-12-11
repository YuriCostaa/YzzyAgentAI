// Gera plugin/yzzy a partir de plugin/src + catálogo (modelos dos subagentes) + caminhos absolutos desta máquina.
import { cpSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../src/config.ts';

export const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
export const OUT = join(ROOT, 'plugin', 'yzzy');
const SRC = join(ROOT, 'plugin', 'src');
const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((f) => (statSync(join(dir, f)).isDirectory() ? walk(join(dir, f)).map((x) => join(f, x)) : [f]));
}

export function renderPlugin(): string {
  const cfg = loadConfig();
  const sub = (name: string) => Object.values(cfg.catalog.models).find((m) => m.subagent === `yzzy:${name}`)?.arg ?? 'inherit';
  const node = process.execPath;
  const vars: Record<string, string> = { SCOUT_MODEL: sub('scout'), BUILDER_MODEL: sub('builder'), HOME: ROOT.replace(/\\/g, '/') };

  rmSync(OUT, { recursive: true, force: true });
  for (const rel of walk(SRC)) {
    const dst = join(OUT, rel);
    mkdirSync(join(dst, '..'), { recursive: true });
    writeFileSync(dst, readFileSync(join(SRC, rel), 'utf8').replace(/\{\{(\w+)\}\}/g, (_, k) => vars[k] ?? `{{${k}}}`));
  }
  mkdirSync(join(OUT, '.claude-plugin'), { recursive: true });
  writeFileSync(join(OUT, '.claude-plugin', 'plugin.json'), JSON.stringify({
    name: 'yzzy',
    version: pkg.version,
    description: 'Orquestrador Claude Code + Antigravity (agy): delega subtarefas ao Gemini com roteamento por cota, failover e economia de contexto.',
    author: { name: 'yzzy (local)' },
  }, null, 2));

  const maxPrint = Math.max(...Object.values(cfg.catalog ? loadConfig({ profile: 'pro' }).profile.printTimeoutSec : {}), ...Object.values(cfg.profile.printTimeoutSec));
  writeFileSync(join(OUT, '.mcp.json'), JSON.stringify({
    mcpServers: {
      yzzy: {
        command: node,
        args: [join(ROOT, 'src', 'mcp', 'server.ts')],
        env: { YZZY_HOME: ROOT },
        timeout: (maxPrint + 120) * 1000,
      },
    },
  }, null, 2));

  const hook = (script: string, timeout: number) => ({ type: 'command', command: node, args: [join(ROOT, 'src', 'hooks', script)], timeout });
  mkdirSync(join(OUT, 'hooks'), { recursive: true });
  writeFileSync(join(OUT, 'hooks', 'hooks.json'), JSON.stringify({
    hooks: {
      SessionStart: [{ matcher: 'startup|resume|compact', hooks: [hook('session-start.ts', 10)] }],
      UserPromptSubmit: [{ hooks: [hook('prompt-hint.ts', 5)] }],
      PreToolUse: [{ matcher: 'Agent|Task|Grep|Glob|Read|WebSearch|WebFetch', hooks: [hook('pre-tool-guard.ts', 5)] }],
    },
  }, null, 2));
  return OUT;
}

if (process.argv[1]?.endsWith('render-plugin.ts')) console.log(`plugin gerado em ${renderPlugin()}`);
