import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Adapter, Ev, RunReq, RunResult } from '../types.ts';
import { OVERLOADED_RE, RATE_LIMIT_RE, binCmd, runProcess } from '../proc.ts';

export interface AgyAcc {
  text: string;
  final?: string;
  status?: string;
  conversationId?: string;
  usage: { in: number; out: number; estimated?: boolean };
  isRateLimit: boolean;
  message?: string;
}

export function newAgyAcc(): AgyAcc {
  return { text: '', usage: { in: 0, out: 0 }, isRateLimit: false };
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
    acc.conversationId = o.conversation_id;
  } else if (o.event === 'step_update') {
    const s = o.step_update ?? {};
    if (s.conversation_id) acc.conversationId = s.conversation_id;
    if (s.step_type === 'agent_response' && s.text_delta) {
      acc.text += s.text_delta;
      emit({ t: 'text', text: s.text_delta });
    } else if (s.step_type && !QUIET_STEPS.has(s.step_type) && s.state === 'ACTIVE') {
      emit({ t: 'tool', name: s.step_type });
    }
  } else if (o.event === 'result') {
    const r = o.result ?? {};
    acc.status = r.status;
    acc.final = typeof r.response === 'string' ? r.response : acc.text;
    const u = r.usage ?? {};
    acc.usage = { in: u.input_tokens ?? 0, out: (u.output_tokens ?? 0) + (u.thinking_tokens ?? 0) };
    if (r.status !== 'SUCCESS') {
      acc.message = r.error || r.message || r.status || 'erro';
      if (RATE_LIMIT_RE.test(String(acc.message))) acc.isRateLimit = true;
    }
  }
}

const MAX_ARG = 20000;

const READ_ONLY_GUARD =
  'REGRAS: esta tarefa é SOMENTE LEITURA. Não crie, edite, apague nem renomeie arquivos e não execute comandos que alterem algo. Apenas leia e responda.\n\n';

export const agyAdapter: Adapter = {
  provider: 'agy',
  async run(req: RunReq, onEvent): Promise<RunResult> {
    const t0 = performance.now();
    let prompt = (req.readOnly ? READ_ONLY_GUARD : '') + req.prompt;
    let tmpDir: string | undefined;
    if (prompt.length > MAX_ARG) {
      // limite de linha de comando do Windows: entrega via arquivo (apagado no finally)
      tmpDir = mkdtempSync(join(tmpdir(), 'yzzy-'));
      const f = join(tmpDir, 'prompt.md');
      writeFileSync(f, prompt, 'utf8');
      prompt = `Leia o arquivo ${f} e execute exatamente o que ele pede.`;
    }
    // O agy não tem modo somente leitura: 'plan' nega até a leitura (resposta vazia) e o padrão ainda
    // permite editar arquivos. Em tarefas de leitura usamos o padrão (nega comandos) + instrução explícita.
    const args = ['-p', prompt, '--model', req.model, '--output-format', 'stream-json'];
    if (!req.readOnly && req.mode !== 'plan') args.push('--mode', 'accept-edits');
    if (req.sessionId) args.push('--conversation', req.sessionId);
    const acc = newAgyAcc();
    let r;
    try {
      r = await runProcess(binCmd('agy'), args, {
        cwd: req.cwd,
        timeoutMs: req.timeoutMs,
        onLine: (l) => parseAgyLine(l, acc, onEvent),
      });
    } catch (e: any) {
      return { ok: false, text: '', usage: { in: 0, out: 0 }, kind: 'unavailable', message: String(e?.message ?? e), durationMs: performance.now() - t0 };
    } finally {
      if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
    }
    const durationMs = performance.now() - t0;
    const text = acc.final ?? acc.text;
    if (acc.status === 'SUCCESS') return { ok: true, text, usage: acc.usage, sessionId: acc.conversationId, durationMs };
    const msg = acc.message || r.stderr.trim().slice(-500) || `agy saiu com código ${r.code}`;
    if (r.timedOut) return { ok: false, text, usage: acc.usage, kind: 'error', message: 'timeout: o agy não terminou a tempo', sessionId: acc.conversationId, durationMs };
    const transient = OVERLOADED_RE.test(msg) && !acc.isRateLimit;
    const kind = !transient && (acc.isRateLimit || RATE_LIMIT_RE.test(r.stderr)) ? 'rate_limit' : 'error';
    return { ok: false, text, usage: acc.usage, kind, message: msg, sessionId: acc.conversationId, durationMs };
  },
};
