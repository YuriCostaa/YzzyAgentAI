import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

export interface ProcResult {
  code: number | null;
  stderr: string;
  timedOut: boolean;
  aborted: boolean;
}

export interface ProcOpts {
  cwd?: string;
  /** texto enviado ao stdin; sem isso o stdin fica fechado ('ignore'): o agy pendura com stdin aberto */
  stdin?: string;
  timeoutMs?: number;
  onLine?: (line: string) => void;
  signal?: AbortSignal;
  onSpawn?: (pid: number | undefined) => void;
  env?: NodeJS.ProcessEnv;
}

/** Comando base de cada CLI; pode ser sobrescrito por env (JSON array) para testes. */
export function binCmd(name: string): string[] {
  const env = process.env[`YZZY_${name.toUpperCase().replace(/-/g, '_')}_CMD`];
  if (env) {
    const parsed = JSON.parse(env);
    if (Array.isArray(parsed) && parsed.every((x) => typeof x === 'string')) return parsed;
  }
  return [name];
}

/** Mata o processo e os filhos (no Windows `child.kill()` deixa netos órfãos gastando cota). */
export function killTree(pid?: number): void {
  if (!pid) return;
  try {
    if (process.platform === 'win32') spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    else process.kill(pid, 'SIGKILL');
  } catch {
    /* já terminou */
  }
}

/**
 * Executa sem shell (sem problemas de aspas no Windows), entregando stdout linha a linha.
 * Resolve no 'exit' + 2 s de tolerância: um neto que herde o pipe não pendura a chamada.
 */
export function runProcess(cmd: string[], args: string[], o: ProcOpts = {}): Promise<ProcResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd[0], [...cmd.slice(1), ...args], {
      cwd: o.cwd,
      stdio: [o.stdin !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      windowsHide: true,
      env: o.env ?? process.env,
    });
    o.onSpawn?.(child.pid);
    let stderr = '';
    let timedOut = false;
    let aborted = false;
    let settled = false;
    let exitCode: number | null = null;
    let grace: NodeJS.Timeout | null = null;
    child.stderr!.on('data', (d) => {
      stderr += d;
      if (stderr.length > 20000) stderr = stderr.slice(-20000);
    });
    const rl = createInterface({ input: child.stdout! });
    if (o.onLine) rl.on('line', o.onLine);
    const finish = () => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (grace) clearTimeout(grace);
      o.signal?.removeEventListener('abort', onAbort);
      resolve({ code: exitCode, stderr, timedOut, aborted });
    };
    const timer = o.timeoutMs
      ? setTimeout(() => {
          timedOut = true;
          killTree(child.pid);
        }, o.timeoutMs)
      : null;
    const onAbort = () => {
      aborted = true;
      killTree(child.pid);
    };
    if (o.signal) {
      if (o.signal.aborted) onAbort();
      else o.signal.addEventListener('abort', onAbort, { once: true });
    }
    child.on('error', (e) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      reject(e);
    });
    child.on('exit', (code) => {
      exitCode = code;
      grace = setTimeout(() => {
        rl.close();
        finish();
      }, 2000);
    });
    child.on('close', (code) => {
      if (exitCode === null) exitCode = code;
      finish();
    });
    if (o.stdin !== undefined && child.stdin) {
      child.stdin.on('error', () => {});
      child.stdin.end(o.stdin);
    }
  });
}

/** Roda um comando curto e devolve stdout inteiro. */
export async function capture(cmd: string[], args: string[], timeoutMs = 20000, cwd?: string): Promise<{ code: number | null; out: string; err: string }> {
  const lines: string[] = [];
  const r = await runProcess(cmd, args, { timeoutMs, cwd, onLine: (l) => lines.push(l) });
  return { code: r.code, out: lines.join('\n'), err: r.stderr };
}

/** Cota esgotada de verdade (pausa até o reset). Limitação por minuto o agy reexecuta sozinho: não entra aqui. */
export const RATE_LIMIT_RE =
  /(usage limit|limit reached|you(?:'|’)ve hit|weekly limit|individual quota reached|exhausted your quota|quota (?:exceeded|exhausted|reached)|credits balance is too low|prepaid balance is insufficient)/i;
/** Sobrecarga transitória do servidor: tentar de novo, sem pausar o provedor. */
export const OVERLOADED_RE = /(overloaded|\b529\b|temporarily unavailable|service unavailable|model_capacity_exhausted)/i;
/** "Resets in 127h10m26s" → ms */
export function parseResetIn(text: string): number | undefined {
  const m = text.match(/resets? in\s+(?:(\d+)d)?\s*(?:(\d+)h)?\s*(?:(\d+)m)?\s*(?:(\d+)s)?/i);
  if (!m || !m.slice(1).some(Boolean)) return undefined;
  const [d, h, mi, s] = m.slice(1).map((x) => Number(x ?? 0));
  return ((d * 24 + h) * 60 + mi) * 60_000 + s * 1000;
}
