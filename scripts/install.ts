// Instala o yzzy no Claude Code SEM tocar nas suas configs existentes:
// backup → gera plugin → valida → marketplace local + plugin (CLI oficial) → statusLine só se ausente → confere hooks antigos.
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { renderPlugin, ROOT } from './render-plugin.ts';

const CLAUDE_DIR = process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude');
const SETTINGS = join(CLAUDE_DIR, 'settings.json');
const CLAUDE_JSON = join(homedir(), '.claude.json');
const MARKER = 'src/statusline.ts';

export function claude(args: string[], allowFail = false): string {
  const r = spawnSync('claude', args, { encoding: 'utf8', shell: process.platform === 'win32', windowsHide: true, timeout: 180_000 });
  const out = `${r.stdout ?? ''}${r.stderr ?? ''}`.trim();
  if (r.status !== 0 && !allowFail) throw new Error(`claude ${args.join(' ')} falhou:\n${out}`);
  return out;
}
const readSettings = () => (existsSync(SETTINGS) ? JSON.parse(readFileSync(SETTINGS, 'utf8').replace(/^﻿/, '')) : {});

function backup(): string {
  const dir = join(CLAUDE_DIR, 'backups', `yzzy-${new Date().toISOString().replace(/[:.]/g, '-')}`);
  mkdirSync(dir, { recursive: true });
  for (const f of [SETTINGS, CLAUDE_JSON]) if (existsSync(f)) copyFileSync(f, join(dir, f === SETTINGS ? 'settings.json' : '.claude.json'));
  return dir;
}

function main() {
  const before = readSettings();
  const bdir = backup();
  console.log(`1/5 backup em ${bdir}`);

  const out = renderPlugin();
  console.log(`2/5 plugin gerado em ${out}`);
  claude(['plugin', 'validate', out]);
  claude(['plugin', 'validate', ROOT]);
  console.log('3/5 manifests válidos');

  const mk = claude(['plugin', 'marketplace', 'list'], true);
  if (/yzzy-local/.test(mk)) claude(['plugin', 'marketplace', 'update', 'yzzy-local'], true);
  else claude(['plugin', 'marketplace', 'add', ROOT]);
  const pl = claude(['plugin', 'list'], true);
  if (/yzzy@yzzy-local/.test(pl)) claude(['plugin', 'uninstall', 'yzzy@yzzy-local', '--scope', 'user'], true); // reinstala com o render novo (modo cópia)
  claude(['plugin', 'install', 'yzzy@yzzy-local', '--scope', 'user']);
  console.log('4/5 plugin yzzy@yzzy-local instalado (escopo usuário)');

  const s = readSettings();
  if (!s.statusLine) {
    s.statusLine = { type: 'command', command: `"${process.execPath}" "${join(ROOT, MARKER).replace(/\\/g, '/')}"`, padding: 0 };
    writeFileSync(SETTINGS, JSON.stringify(s, null, 2) + '\n', 'utf8');
    console.log('5/5 statusLine do yzzy configurada (não havia nenhuma)');
  } else console.log('5/5 statusLine existente mantida (a do yzzy não foi instalada; a cota do Claude não será lida automaticamente)');

  // não-regressão: hooks e permissões anteriores intactos
  const after = readSettings();
  for (const k of ['hooks', 'permissions', 'model', 'env']) {
    if (JSON.stringify(before[k]) !== JSON.stringify(after[k])) throw new Error(`ATENÇÃO: "${k}" mudou no settings.json! Restaure de ${bdir}`);
  }
  const changed = Object.keys({ ...before, ...after }).filter((k) => JSON.stringify(before[k]) !== JSON.stringify(after[k]));
  console.log(`\nOK. Chaves alteradas no settings.json: ${changed.join(', ') || 'nenhuma'}. Hooks/permissões anteriores preservados.`);
  console.log('Reinicie o Claude Code (ou /reload-plugins). Teste: /yzzy:status  ·  /yzzy:route "onde fica X"');
}

if (process.argv[1]?.endsWith('install.ts')) main();
