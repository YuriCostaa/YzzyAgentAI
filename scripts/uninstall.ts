// Remove o plugin e o marketplace do yzzy e a statusLine SÓ se for a do yzzy. Dados (data/) ficam.
import { existsSync, readFileSync, writeFileSync, copyFileSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { claude } from './install.ts';

const CLAUDE_DIR = process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude');
const SETTINGS = join(CLAUDE_DIR, 'settings.json');

claude(['plugin', 'uninstall', 'yzzy@yzzy-local', '--scope', 'user'], true);
claude(['plugin', 'marketplace', 'remove', 'yzzy-local'], true);
if (existsSync(SETTINGS)) {
  const s = JSON.parse(readFileSync(SETTINGS, 'utf8').replace(/^﻿/, ''));
  if (String(s.statusLine?.command ?? '').includes('src/statusline.ts')) {
    const dir = join(CLAUDE_DIR, 'backups', `yzzy-uninstall-${Date.now()}`);
    mkdirSync(dir, { recursive: true });
    copyFileSync(SETTINGS, join(dir, 'settings.json'));
    delete s.statusLine;
    writeFileSync(SETTINGS, JSON.stringify(s, null, 2) + '\n', 'utf8');
    console.log(`statusLine do yzzy removida (backup em ${dir})`);
  }
}
console.log('yzzy desinstalado. Reinicie o Claude Code.');
