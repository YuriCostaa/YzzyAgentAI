import type { Adapter, Ev, RunReq, RunResult } from '../types.ts';
import { OVERLOADED_RE, RATE_LIMIT_RE, binCmd, runProcess } from '../proc.ts';

export interface ClaudeAcc {
  text: string;
  final?: string;
  ok?: boolean;
  isRateLimit: boolean;
  message?: string;
  sessionId?: string;
  usage: { in: number; out: number; cost?: number };
}

export function newAcc(): ClaudeAcc {
  return { text: '', isRateLimit: false, usage: { in: 0, out: 0 } };
}

/** Interpreta uma linha do stream-json do `claude -p` (função pura, testável). */
export function parseClaudeLine(line: string, acc: ClaudeAcc, emit: (e: Ev) => void): void {
  let o: any;
  try {
    o = JSON.parse(line);
  } catch {
    return;
  }
  if (o.session_id) acc.sessionId = o.session_id;
  if (o.type === 'assistant' && Array.isArray(o.message?.content)) {
    for (const c of o.message.content) {
      if (c.type === 'text' && c.text) {
        acc.text += c.text;
        emit({ t: 'text', text: c.text });
      } else if (c.type === 'tool_use') {
        emit({ t: 'tool', name: c.name });
      }
    }
  } else if (o.type === 'rate_limit_event') {
    const st = o.rate_limit_info?.status;
    if (st && st !== 'allowed' && st !== 'allowed_warning') {
      acc.isRateLimit = true;
      acc.message = `rate limit: ${st}`;
    }
  } else if (o.type === 'result') {
    acc.ok = !o.is_error && o.subtype === 'success';
    acc.final = typeof o.result === 'string' ? o.result : acc.text;
    const u = o.usage ?? {};
    acc.usage = {
      in: (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0),
      out: u.output_tokens ?? 0,
      cost: typeof o.total_cost_usd === 'number' ? o.total_cost_usd : undefined,
    };
    if (!acc.ok) {
      acc.message = acc.final || o.subtype || 'erro';
      if (RATE_LIMIT_RE.test(String(acc.message))) acc.isRateLimit = true;
    }
  }
}

export const claudeAdapter: Adapter = {
  provider: 'claude',
  async run(req: RunReq, onEvent): Promise<RunResult> {
    const t0 = performance.now();
    const args = [
      '-p',
      '--model', req.model,
      '--effort', req.effort,
      '--output-format', 'stream-json',
      '--verbose',
      '--permission-mode', req.mode === 'plan' ? 'plan' : 'acceptEdits',
      // economia: sem MCP/skills do usuário (cada ferramenta carregada custa tokens em toda chamada)
      '--strict-mcp-config',
      '--disable-slash-commands',
    ];
    if (req.tools !== undefined) args.push('--tools', req.tools);
    if (req.sessionId) args.push('--resume', req.sessionId);
    const acc = newAcc();
    let r;
    try {
      // prompt via stdin: evita limite de tamanho e aspas no Windows
      r = await runProcess(binCmd('claude'), args, {
        cwd: req.cwd,
        stdin: req.prompt,
        timeoutMs: req.timeoutMs,
        onLine: (l) => parseClaudeLine(l, acc, onEvent),
      });
    } catch (e: any) {
      return { ok: false, text: '', usage: { in: 0, out: 0 }, kind: 'unavailable', message: String(e?.message ?? e), durationMs: performance.now() - t0 };
    }
    const durationMs = performance.now() - t0;
    const text = acc.final ?? acc.text;
    if (acc.ok) return { ok: true, text, usage: acc.usage, sessionId: acc.sessionId, durationMs };
    const msg = acc.message || r.stderr.trim().slice(-500) || `claude saiu com código ${r.code}`;
    if (r.timedOut) return { ok: false, text, usage: acc.usage, kind: 'error', message: 'timeout: o claude não terminou a tempo', sessionId: acc.sessionId, durationMs };
    const transient = OVERLOADED_RE.test(msg) && !acc.isRateLimit;
    const kind = !transient && (acc.isRateLimit || RATE_LIMIT_RE.test(r.stderr)) ? 'rate_limit' : 'error';
    return { ok: false, text, usage: acc.usage, kind, message: msg, sessionId: acc.sessionId, durationMs };
  },
};
