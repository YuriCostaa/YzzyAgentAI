// agy falso para testes (não gasta cota). Cenário via FAKE_AGY ou FAKE_AGY_BY_MODEL='{"modelo":"cenario"}'.
// Registra argv em FAKE_AGY_ARGV (um JSON por linha) quando definido.
import { appendFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const args = process.argv.slice(2);
if (process.env.FAKE_AGY_ARGV) appendFileSync(process.env.FAKE_AGY_ARGV, JSON.stringify(args) + '\n');
const get = (f) => (args.indexOf(f) >= 0 ? args[args.indexOf(f) + 1] : undefined);
const out = (o) => process.stdout.write(JSON.stringify(o) + '\n');

if (args[0] === '--version') {
  console.log('agy 1.5.25');
  process.exit(0);
}
if (args[0] === 'models') {
  console.log('Fetching available models...');
  for (const e of ['low', 'medium', 'high', 'xhigh']) console.log(`gemini-4-hydrogen-${e}\tGemini 4 Hydrogen (${e})`);
  process.exit(0);
}
if (args[0] === 'usage') {
  const rem = Number(process.env.FAKE_AGY_REMAINING ?? 0.6);
  out({ status: 'SUCCESS', command: { name: 'usage', data: { groups: [{ name: 'Gemini Models', buckets: [{ id: 'gemini-weekly', window: 'weekly', remaining_fraction: rem, reset_time: '2026-12-14T13:28:38Z' }] }] } } });
  process.exit(0);
}

const model = get('--model');
const byModel = process.env.FAKE_AGY_BY_MODEL ? JSON.parse(process.env.FAKE_AGY_BY_MODEL) : {};
const scenario = byModel[model] ?? process.env.FAKE_AGY ?? 'ok';
const conv = `conv-${model}-${process.pid}`;
const usage = { input_tokens: 12000, output_tokens: 300, thinking_tokens: 100, cache_read_tokens: 0, total_tokens: 12400 };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

out({ event: 'init', conversation_id: conv, init: { model, cwd: process.cwd() } });

if (scenario === 'quota_log') {
  writeFileSync(get('--log-file'), 'E1207 RESOURCE_EXHAUSTED (code 429): Individual quota reached. Resets in 2h3m4s.\n');
  await sleep(20000); // deve ser morto antes pelo poll do log
  process.exit(3);
}
if (scenario === 'quota_result') {
  out({ event: 'result', result: { conversation_id: conv, status: 'ERROR', response: '', error: 'You have exhausted your quota on this model. Resets in 1h.', usage } });
  process.exit(3);
}
if (scenario === 'badmodel') {
  out({ event: 'result', result: { conversation_id: '', status: 'ERROR', response: '', error: `invalid model selection (--model "${model}"): model ${model} is not recognized as a known model` } });
  process.exit(1);
}
if (scenario === 'error') {
  out({ event: 'result', result: { conversation_id: conv, status: 'ERROR', response: 'parcial', error: 'internal error', usage } });
  process.exit(3);
}
if (scenario === 'slow') await sleep(Number(process.env.FAKE_AGY_SLOW_MS ?? 3000));
if (scenario === 'write') writeFileSync(join(process.cwd(), 'novo.txt'), 'criado pelo fake agy\n');
if (scenario === 'violate') writeFileSync(join(process.cwd(), 'intruso.txt'), 'não devia\n');

out({ event: 'step_update', step_update: { conversation_id: conv, step_index: 1, state: 'ACTIVE', step_type: 'tool', tool_name: 'read_file' } });
out({ event: 'step_update', step_update: { conversation_id: conv, step_index: 2, state: 'ACTIVE', step_type: 'agent_response', text_delta: 'ok' } });
const structured = get('--json-schema')
  ? { summary: `feito por ${model} (${scenario})`, findings: ['src/a.ts:10 — achado 1', 'src/b.ts:20 — achado 2'], files_changed: scenario === 'write' ? ['novo.txt'] : [], confidence: 'high', stance: 'agreed', points: ['p1'], remaining_changes: [] }
  : undefined;
out({ event: 'result', result: { conversation_id: conv, status: 'SUCCESS', response: 'RELATORIO LONGO '.repeat(400), structured_output: structured, usage } });
process.exit(0);
