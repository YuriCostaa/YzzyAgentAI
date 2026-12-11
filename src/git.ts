import { createHash } from 'node:crypto';
import { mkdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { runProcess } from './proc.ts';

export async function git(cwd: string, args: string[], stdin?: string): Promise<{ code: number | null; out: string; err: string }> {
  const lines: string[] = [];
  const r = await runProcess(['git'], ['-c', 'core.quotepath=off', ...args], { cwd, stdin, timeoutMs: 60_000, onLine: (l) => lines.push(l) });
  return { code: r.code, out: lines.join('\n'), err: r.stderr };
}

export async function repoRoot(cwd: string): Promise<string | null> {
  try {
    const r = await git(cwd, ['rev-parse', '--show-toplevel']);
    return r.code === 0 && r.out.trim() ? r.out.trim() : null;
  } catch {
    return null;
  }
}

/** Impressão digital da árvore (HEAD + status + diff + tamanho/mtime dos não rastreados) para detectar escrita em tarefa read-only. */
export async function fingerprint(repo: string): Promise<string> {
  const head = (await git(repo, ['rev-parse', 'HEAD'])).out.trim();
  const status = (await git(repo, ['status', '--porcelain=v1', '-uall'])).out;
  const diff = (await git(repo, ['diff', 'HEAD'])).out;
  const h = createHash('sha1').update(head).update('\0').update(status).update('\0').update(diff);
  for (const line of status.split('\n')) {
    if (!line.startsWith('??')) continue;
    try {
      const st = statSync(join(repo, line.slice(3).trim()));
      h.update(`${line}:${st.size}:${st.mtimeMs}`);
    } catch {
      /* sumiu */
    }
  }
  return h.digest('hex');
}

/** Cria um worktree isolado a partir do estado ATUAL (inclui mudanças não commitadas rastreadas via `git stash create`). */
export async function createWorktree(repo: string, dir: string): Promise<{ base: string; note?: string }> {
  const stash = (await git(repo, ['stash', 'create'])).out.trim();
  const base = stash || (await git(repo, ['rev-parse', 'HEAD'])).out.trim();
  if (!base) throw new Error('repositório sem commits: faça um commit antes de delegar escrita');
  mkdirSync(dirname(dir), { recursive: true });
  const r = await git(repo, ['worktree', 'add', '--detach', dir, base]);
  if (r.code !== 0) throw new Error(`git worktree add falhou: ${r.err.trim().slice(0, 300)}`);
  const untracked = (await git(repo, ['ls-files', '--others', '--exclude-standard'])).out.trim();
  return { base, note: untracked ? 'arquivos não rastreados da árvore principal NÃO foram copiados para o worktree' : undefined };
}

/** Diff do worktree contra a base (inclui arquivos novos), salvo em arquivo. */
export async function worktreeDiff(wt: string, base: string, patchPath: string): Promise<{ files: string[]; stat: string; bytes: number }> {
  await git(wt, ['add', '-A']);
  const patch = (await git(wt, ['diff', '--cached', '--binary', base])).out;
  const stat = (await git(wt, ['diff', '--cached', '--stat', base])).out.trim();
  const files = (await git(wt, ['diff', '--cached', '--name-only', base])).out.split('\n').map((s) => s.trim()).filter(Boolean);
  mkdirSync(dirname(patchPath), { recursive: true });
  writeFileSync(patchPath, patch ? patch + '\n' : '', 'utf8');
  return { files, stat, bytes: patch.length };
}

/** Aplica o patch na árvore principal SEM commit (o usuário/Opus decide o commit). */
export async function applyPatch(repo: string, patchPath: string): Promise<{ ok: boolean; message: string }> {
  const check = await git(repo, ['apply', '--check', '--whitespace=nowarn', patchPath]);
  if (check.code === 0) {
    const r = await git(repo, ['apply', '--whitespace=nowarn', patchPath]);
    return { ok: r.code === 0, message: r.code === 0 ? 'patch aplicado na árvore de trabalho (sem commit)' : r.err.trim() };
  }
  const r3 = await git(repo, ['apply', '--3way', '--whitespace=nowarn', patchPath]);
  return { ok: r3.code === 0, message: r3.code === 0 ? 'patch aplicado com --3way (confira conflitos/índice)' : `conflito ao aplicar: ${(check.err || r3.err).trim().slice(0, 400)}` };
}

export async function removeWorktree(repo: string, wt: string): Promise<void> {
  await git(repo, ['worktree', 'remove', '--force', wt]);
  await git(repo, ['worktree', 'prune']);
}

/** Glob simples (** e *) → RegExp, para caminhos protegidos (tooling/testes). */
export function globToRe(glob: string): RegExp {
  const s = glob
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*$/, '\u0001')
    .replace(/\*\*\//g, '\u0000')
    .replace(/\*/g, '[^/]*')
    .replace(/\u0000/g, '(?:.*/)?')
    .replace(/\u0001/g, '.*');
  return new RegExp(`^${s}$`, 'i');
}

export function protectedTouched(files: string[], globs: string[]): string[] {
  const res = globs.map(globToRe);
  return files.filter((f) => res.some((re) => re.test(f.replace(/\\/g, '/'))));
}
