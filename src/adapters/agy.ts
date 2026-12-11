import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Adapter, Ev, FailKind, RunReq, RunResult } from '../types.ts';
import { OVERLOADED_RE, RATE_LIMIT_RE, binCmd, parseResetIn, runProcess } from '../proc.ts';

export interface AgyAcc {
  text: string;
  final?: string;
  status?: string;
  conversationId?: string;
  usage: { in: number; out: number; estimated?: boolean };
  isRateLimit: boolean;
  message?: string;
  structured?: any;
  denied: string[];
  finishedReason?: string;
}

export function newAgyAcc(): AgyAcc {
  return { text: '', usage: { in: 0, out: 0 }, isRateLimit: false, denied: [] };
}

const QUIET_STEPS = new Set(['user_input', 'agent_response']);

/** Interpreta uma linha do stream-json do `agy -p` (formato observado na v1.5.25). */
export function parseAgyLine(line: string, acc: AgyAcc, emit: (e: Ev) => void): void {
  let o: any;
  try {
    o = JSON.parse(line);
  } catch {
    return;
  }
  if (o.event === 'init') {
    acc.conversationId = o.conversation_id || acc.conversationId;
  } else if (o.event === 'step_update') {
    const s = o.step_update ?? {};
    if (s.conversation_id) acc.conversationId = s.conversation_id;
    if (s.step_type === 'agent_response' && s.text_delta) {
      acc.text += s.text_delta;
      emit({ t: 'text', text: s.text_delta });
    } else if (s.step_type === 'tool' && s.state === 'ERROR') {
      const msg = String(s.tool_info?.error?.message ?? '');
      if (/permission/i.test(msg)) acc.denied.push(`${s.tool_name}: ${msg.slice(0, 160)}`);
    } else if (s.step_type && !QUIET_STEPS.has(s.step_type) && s.state === 'ACTIVE') {
      emit({ t: 'tool', name: s.tool_name ?? s.step_type });
    }
  } else if (o.event === 'result') {
    const r = o.result ?? {};
    acc.status = r.status;
    if (r.conversation_id) acc.conversationId = r.conversation_id;
    acc.final = typeof r.response === 'string' ? r.response : acc.text;
    acc.structured = r.structured_output;
    acc.finishedReason = r.finished_reason;
    for (const d of r.denied_actions ?? []) acc.denied.push(`${d.action ?? '?'}${d.display_name ? ` (${d.display_name})` : ''}`);
    const u = r.usage ?? {};
    acc.usage = { in: u.input_tokens ?? 0, out: (u.output_tokens ?? 0) + (u.thinking_tokens ?? 0) };
    if (r.status !== 'SUCCESS') {
      acc.message = r.error || r.message || r.status || 'erro';
      if (RATE_LIMIT_RE.test(String(acc.message))) acc.isRateLimit = true;
    }
  }
}

/** Classifica a falha (função pura, testável). Só 'rate_limit' faz failover com pausa longa. */
export function classifyAgyFailure(msg: string, stderr: string, code: number | null, timedOut: boolean, finishedReason?: string): FailKind {
  const all = `${msg}\n${stderr}`;
  if (timedOut || finishedReason === 'print_timeout') return 'timeout';
  if (/invalid model selection|not recognized as a known model/i.test(all)) return 'bad_model';
  if (RATE_LIMIT_RE.test(all) && !OVERLOADED_RE.test(msg)) return 'rate_limit';
  if (/not logged in|please (sign|log) ?in|authenticat(e|ion) (required|failed)|login required/i.test(`${msg}\n${stderr}`)) return 'auth';
  if (code === 127 || /ENOENT/.test(all)) return 'unavailable';
  return 'error';
}

const MAX_ARG_BYTES = 16000;
const HARD_QUOTA_LOG = /(RESOURCE_EXHAUSTED[^\n]*(individual quota|weekly)|Individual quota reached|exhausted your quota|credits balance is too low)/i;

export const agyAdapter: Adapter = {
  provider: 'agy',
  async run(req: RunReq, onEvent): Promise<RunResult> {
    const t0 = performance.now();
    const dir = mkdtempSync(join(tmpdir(), 'yzzy-agy-'));
    // prompt: começa com '-' seria lido como flag; NUL quebra o argv
    let prompt = req.prompt.replace(/\0/g, '');
    if (/^\s*-/.test(prompt)) prompt = `Tarefa: ${prompt}`;
    if (Buffer.byteLength(prompt, 'utf8') > MAX_ARG_BYTES) {
      // limite de linha de comando do Windows (~32 KB): entrega via arquivo dentro de um --add-dir
      const f = join(dir, 'brief.md');
      writeFileSync(f, prompt, 'utf8');
      prompt = `Leia o arquivo ${f} (é o seu briefing completo) e execute exatamente o que ele pede.`;
    }
    const logFile = join(dir, 'agy.log');
    const args = ['-p', prompt, '--model', req.model, '--output-format', 'stream-json', '--disable-slash-commands', '--log-file', logFile];
    if (req.timeoutMs) args.push('--print-timeout', `${Math.max(30, Math.round(req.timeoutMs / 1000))}s`);
    if (req.settings) {
      const f = join(dir, 'settings.json');
      writeFileSync(f, JSON.stringify(req.settings), 'utf8');
      args.push('--settings', f);
    }
    if (req.schema) {
      const f = join(dir, 'schema.json');
      writeFileSync(f, JSON.stringify(req.schema), 'utf8');
      args.push('--json-schema', f);
    }
    if (req.mode === 'edit') args.push('--mode', 'accept-edits');
    if (req.sessionId) args.push('--conversation', req.sessionId);
    args.push('--add-dir', dir);
    for (const d of req.addDirs ?? []) args.push('--add-dir', d);

    const acc = newAgyAcc();
    const ctl = new AbortController();
    const onOuterAbort = () => ctl.abort();
    req.signal?.addEventListener('abort', onOuterAbort, { once: true });
    // cota semanal esgotada aparece no log antes do fim: mata cedo para não esperar o print-timeout
    let quotaHit: string | undefined;
    let quotaLog = '';
    const poll = setInterval(() => {
      try {
        if (!existsSync(logFile)) return;
        const m = readFileSync(logFile, 'utf8').match(HARD_QUOTA_LOG);
        if (m) {
          quotaHit = m[0];
          quotaLog = readFileSync(logFile, 'utf8').slice(-4000);
          ctl.abort();
        }
      } catch {
        /* log ainda sendo escrito */
      }
    }, 1500);
    let r;
    try {
      r = await runProcess(binCmd('agy'), args, {
        cwd: req.cwd,
        timeoutMs: req.timeoutMs ? req.timeoutMs + 15_000 : undefined,
        signal: ctl.signal,
        onSpawn: req.onSpawn,
        env: { ...process.env, YZZY_DEPTH: String(Number(process.env.YZZY_DEPTH ?? 0) + 1) },
        onLine: (l) => parseAgyLine(l, acc, onEvent),
      });
    } catch (e: any) {
      return { ok: false, text: '', usage: { in: 0, out: 0 }, kind: 'unavailable', message: String(e?.message ?? e), durationMs: performance.now() - t0 };
    } finally {
      clearInterval(poll);
      req.signal?.removeEventListener('abort', onOuterAbort);
      rmSync(dir, { recursive: true, force: true });
    }
    const durationMs = performance.now() - t0;
    const text = acc.final ?? acc.text;
    const base = { text, usage: acc.usage, sessionId: acc.conversationId, durationMs, structured: acc.structured, denied: acc.denied };
    if (acc.status === 'SUCCESS' && !quotaHit) return { ok: true, ...base };
    if (r.aborted && !quotaHit) return { ok: false, ...base, kind: 'error', message: 'cancelado' };
    const msg = quotaHit || acc.message || r.stderr.trim().slice(-500) || `agy saiu com código ${r.code}`;
    const kind = quotaHit ? 'rate_limit' : classifyAgyFailure(msg, r.stderr, r.code, r.timedOut, acc.finishedReason);
    return { ok: false, ...base, kind, message: kind === 'timeout' ? `timeout: ${msg.slice(0, 200)}` : msg, resetInMs: parseResetIn(`${msg}\n${r.stderr}\n${quotaLog}`) };
  },
};
