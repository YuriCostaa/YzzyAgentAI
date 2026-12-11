import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

export interface ProcResult {
  code: number | null;
  stderr: string;
  timedOut: boolean;
}

export interface ProcOpts {
  cwd?: string;
  stdin?: string;
  timeoutMs?: number;
  onLine?: (line: string) => void;
}

/** Comando base de cada CLI; pode ser sobrescrito por env (JSON array) para testes. */
export function binCmd(name: 'claude' | 'agy'): string[] {
  const env = process.env[`YZZY_${name.toUpperCase()}_CMD`];
  if (env) {
    const parsed = JSON.parse(env);
    if (Array.isArray(parsed) && parsed.every((x) => typeof x === 'string')) return parsed;
  }
  return [name];
}

/** Mata o processo e os filhos (no Windows `child.kill()` deixa netos órfãos). */
export function killTree(pid?: number): void {
  if (!pid) return;
  try {
    if (process.platform === 'win32') spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    else process.kill(pid, 'SIGKILL');
  } catch {
    /* já terminou */
  }
}

/** Executa sem shell (sem problemas de aspas no Windows), entregando stdout linha a linha. */
export function runProcess(cmd: string[], args: string[], o: ProcOpts = {}): Promise<ProcResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd[0], [...cmd.slice(1), ...args], {
      cwd: o.cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stderr = '';
    let timedOut = false;
    child.stderr.on('data', (d) => {
      stderr += d;
      if (stderr.length > 20000) stderr = stderr.slice(-20000);
    });
    if (o.onLine) createInterface({ input: child.stdout }).on('line', o.onLine);
    else child.stdout.resume();
    const timer = o.timeoutMs
      ? setTimeout(() => {
          timedOut = true;
          child.kill();
        }, o.timeoutMs)
      : null;
    child.on('error', (e) => {
      if (timer) clearTimeout(timer);
      reject(e);
    });
    child.on('close', (code) => {
      if (timer) clearTimeout(timer);
      resolve({ code, stderr, timedOut });
    });
    child.stdin.on('error', () => {});
    child.stdin.end(o.stdin ?? '');
  });
}

/** Roda um comando curto e devolve stdout inteiro. */
export async function capture(cmd: string[], args: string[], timeoutMs = 20000): Promise<{ code: number | null; out: string }> {
  const lines: string[] = [];
  const r = await runProcess(cmd, args, { timeoutMs, onLine: (l) => lines.push(l) });
  return { code: r.code, out: lines.join('\n') };
}

/** Limite de cota/uso de verdade (pausa longa). */
export const RATE_LIMIT_RE =
  /(usage limit|limit reached|you(?:'|’)ve hit|rate.?limit|weekly limit|too many requests|resource.?exhausted|quota (?:exceeded|exhausted|reached))/i;
/** Sobrecarga transitória do servidor: tentar de novo, sem pausar o provedor. */
export const OVERLOADED_RE = /(overloaded|\b529\b|temporarily unavailable|service unavailable)/i;
