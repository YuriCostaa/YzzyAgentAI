import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classify, parseOverride } from '../src/classifier.ts';
import { chainForTier, resolveChain, bucketOf, tierFor } from '../src/router.ts';
import { newAcc, parseClaudeLine } from '../src/adapters/claude.ts';
import { newAgyAcc, parseAgyLine } from '../src/adapters/agy.ts';
import { Ledger } from '../src/ledger.ts';
import { decide, runTask } from '../src/orchestrator.ts';
import { loadConfig } from '../src/config.ts';
import type { Adapter, Availability, Cfg, Provider, RunReq, RunResult } from '../src/types.ts';

const cfg = (profile = 'plus'): Cfg => loadConfig({ profile });
const avail: Availability = {
  installed: { claude: true, agy: true, 'gemini-api': false },
  agyModels: new Set(['gemini-4-hydrogen-low', 'gemini-4-hydrogen-medium', 'gemini-4-hydrogen-high', 'gemini-4-hydrogen-xhigh']),
};
const P = () => cfg().policy;
const A = () => cfg().catalog.aliases;

test('classificador: categorias e complexidade (regras do policy.json)', () => {
  assert.equal(classify('onde fica a função de login?', P()).category, 'search');
  assert.equal(classify('tem um bug, dá erro 500', P()).category, 'debug');
  assert.equal(classify('planeje a arquitetura', P()).category, 'plan');
  assert.equal(classify('renomeie essa variável (typo)', P()).complexity, 1);
  const heavy = classify('refatore todo o sistema de autenticação em produção', P());
  assert.ok(heavy.complexity >= 4);
  assert.equal(heavy.risk, 'high');
  assert.equal(classify('pesquise na web a última versão do node', P()).category, 'web');
});

test('roteamento: edição trivial (typo/rename) vai para light; implementação normal continua medium', () => {
  for (const p of ['plus', 'pro']) {
    const c = cfg(p);
    const triv = classify('renomeie essa variável (typo)', c.policy);
    assert.deepEqual([triv.category, triv.complexity], ['implement', 1]);
    assert.equal(tierFor(triv.category, triv.complexity, c), 'light', p);
    const impl = classify('implemente o endpoint de cadastro com validação', c.policy);
    assert.deepEqual([impl.category, impl.complexity], ['implement', 2]);
    assert.equal(tierFor(impl.category, impl.complexity, c), 'medium', p);
  }
  // categoria sem 'trivial' mantém o comportamento antigo (complexidade 1 usa 'low')
  assert.equal(tierFor('debug', 1, cfg()), cfg().policy.categories.debug.tiers.low);
});

test('override @modelo usa aliases do catálogo', () => {
  assert.deepEqual(parseOverride('@opus faça X', A()), { key: 'claude:opus', prompt: 'faça X' });
  assert.deepEqual(parseOverride('@hydrogen faça X', A()), { key: 'agy:hydrogen', prompt: 'faça X' });
  assert.deepEqual(parseOverride('@agy faça X', A()), { key: 'agy:hydrogen', prompt: 'faça X' });
  assert.equal(parseOverride('sem override', A()).key, undefined);
  assert.equal(parseOverride('@fulano oi', A()).key, undefined);
});

test('buckets', () => {
  assert.deepEqual([1, 2, 3, 4, 5].map(bucketOf), ['low', 'low', 'mid', 'high', 'high']);
});

test('perfil plus esconde Neon/Carbon; pro libera e prefere o Gemini forte no medium', () => {
  const plus = cfg('plus');
  const r1 = resolveChain(chainForTier('medium', plus), { cfg: plus, avail, cooling: new Map(), tier: 'medium' });
  assert.equal(r1.usable[0].key, 'agy:hydrogen');
  const pro = cfg('pro');
  const availPro = { ...avail, agyModels: new Set([...avail.agyModels!, 'gemini-4-neon-medium', 'gemini-4-carbon-high']) };
  const r2 = resolveChain(chainForTier('medium', pro), { cfg: pro, avail: availPro, cooling: new Map(), tier: 'medium' });
  assert.equal(r2.usable[0].key, 'agy:neon');
  // sem o modelo listado no agy, um placeholder é descartado com motivo claro (catálogo clonado em memória)
  const ph: Cfg = { ...pro, catalog: structuredClone(pro.catalog) };
  ph.catalog.models['agy:neon'].placeholder = true;
  const r3 = resolveChain(chainForTier('medium', ph), { cfg: ph, avail, cooling: new Map(), tier: 'medium' });
  assert.ok(r3.skipped.some((s) => s.step.key === 'agy:neon' && /placeholder/.test(s.reason)));
  assert.equal(r3.usable[0].key, 'agy:hydrogen');
});

test('parser claude stream-json', () => {
  const acc = newAcc();
  const ev: any[] = [];
  parseClaudeLine(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'oi' }, { type: 'tool_use', name: 'Read' }] } }), acc, (e) => ev.push(e));
  parseClaudeLine(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'oi', total_cost_usd: 0.01, usage: { input_tokens: 10, cache_read_input_tokens: 5, output_tokens: 3 }, session_id: 's1' }), acc, () => {});
  assert.deepEqual(ev.map((e) => e.t), ['text', 'tool']);
  assert.equal(acc.ok, true);
  assert.deepEqual(acc.usage, { in: 15, out: 3, cost: 0.01 });
  assert.equal(acc.sessionId, 's1');
});

test('parser claude detecta rate limit', () => {
  const acc = newAcc();
  parseClaudeLine(JSON.stringify({ type: 'result', subtype: 'success', is_error: true, result: 'Claude usage limit reached. Resets at 5pm' }), acc, () => {});
  assert.equal(acc.ok, false);
  assert.equal(acc.isRateLimit, true);
});

test('parser agy stream-json (formato real v1.5.25)', () => {
  const acc = newAgyAcc();
  const ev: any[] = [];
  const L = (o: unknown) => parseAgyLine(JSON.stringify(o), acc, (e) => ev.push(e));
  L({ event: 'init', conversation_id: 'c1', init: {} });
  L({ event: 'step_update', step_update: { conversation_id: 'c1', step_type: 'agent_response', state: 'ACTIVE', text_delta: 'ok' } });
  L({ event: 'step_update', step_update: { step_type: 'tool', tool_name: 'run_command', state: 'ACTIVE' } });
  L({ event: 'result', result: { status: 'SUCCESS', response: 'ok\n', usage: { input_tokens: 11291, output_tokens: 21, thinking_tokens: 19 } } });
  assert.deepEqual(ev.map((e) => e.t), ['text', 'tool']);
  assert.equal(acc.status, 'SUCCESS');
  assert.deepEqual(acc.usage, { in: 11291, out: 40 });
});

test('ledger: cooldown expira e resumo soma', () => {
  const l = new Ledger(':memory:');
  l.setCooldown('claude', 60, 'limite');
  assert.ok(l.cooling().has('claude'));
  assert.ok(!l.cooling(Date.now() + 61 * 60_000).has('claude'));
  l.record({ task: 't', phase: 'exec', category: 'search', complexity: 1, provider: 'agy', model: 'agy:hydrogen', effort: 'low', tokensIn: 10, tokensOut: 2, costUsd: null, status: 'ok', durationMs: 5, estimated: false, savedEst: 7 });
  assert.equal(l.summary(0)[0].tin, 10);
  assert.equal(l.savedSince(0), 7);
  l.close();
});

// ---- orquestrador (modo yzzy run) com adaptadores falsos ----
function fake(provider: Provider, script: Array<Partial<RunResult>>, calls: string[]): Adapter {
  let i = 0;
  return {
    provider,
    async run(req: RunReq): Promise<RunResult> {
      calls.push(`${provider}:${req.model}:${req.mode}`);
      const s = script[Math.min(i++, script.length - 1)];
      return { ok: true, text: 'feito', usage: { in: 100, out: 10 }, durationMs: 1, ...s } as RunResult;
    },
  };
}
const mk = (claude: Adapter, agy: Adapter, profile = 'plus') => ({ cfg: cfg(profile), avail, ledger: new Ledger(':memory:'), adapters: { claude, agy } });

test('tarefa simples vai para Hydrogen-low em modo leitura (poupa a cota do Claude)', async () => {
  const calls: string[] = [];
  const d = mk(fake('claude', [{}], calls), fake('agy', [{}], calls));
  const out = await runTask('onde fica o login?', d, { cwd: '.' });
  assert.ok(out.ok);
  assert.deepEqual(calls, ['agy:gemini-4-hydrogen-low:read']);
});

test('cota do Gemini esgotada: pausa o grupo e cai para o próximo; segunda tarefa nem tenta', async () => {
  const calls: string[] = [];
  const d = mk(fake('claude', [{}], calls), fake('agy', [{ ok: false, kind: 'rate_limit', message: 'weekly limit' }], calls));
  const out = await runTask('onde fica o login?', d, { cwd: '.' });
  assert.ok(out.ok);
  assert.deepEqual(calls, ['agy:gemini-4-hydrogen-low:read', 'claude:haiku:edit']);
  assert.ok(d.ledger.cooling().has('agy:gemini'));
  calls.length = 0;
  await runTask('onde fica o logout?', d, { cwd: '.' });
  assert.deepEqual(calls, ['claude:haiku:edit']);
});

test('tarefa complexa: Opus planeja (modo plan) e a execução segue a cadeia heavy', async () => {
  const calls: string[] = [];
  const d = mk(fake('claude', [{ text: 'PLANO' }, { text: 'CODIGO' }], calls), fake('agy', [{}], calls));
  const out = await runTask('refatore todo o sistema de autenticação em produção', d, { cwd: '.' });
  assert.ok(out.ok);
  assert.equal(calls[0], 'claude:opus:plan');
  assert.equal(out.plan, 'PLANO');
});

test('erro repetido escala; Fable nunca sem --yes', async () => {
  const calls: string[] = [];
  const bad = { ok: false, kind: 'error' as const, message: 'x' };
  const d = mk(fake('claude', Array(10).fill(bad), calls), fake('agy', [bad], calls));
  const out = await runTask('@haiku faça X', d, { cwd: '.' });
  assert.equal(out.ok, false);
  assert.ok(!calls.some((c) => c.includes('fable')));
});

test('decide() é dry-run e não chama adaptadores', () => {
  const calls: string[] = [];
  const d = mk(fake('claude', [{}], calls), fake('agy', [{}], calls));
  const dec = decide('planeje a arquitetura', d);
  assert.equal(dec.classification.category, 'plan');
  assert.equal(calls.length, 0);
});

test('regressão: @fable e @carbon respeitam plano e --yes (não chamam o CLI)', async () => {
  const calls: string[] = [];
  const d = mk(fake('claude', [{}], calls), fake('agy', [{}], calls));
  const a = await runTask('@fable faça X', d, { cwd: '.', allowConfirm: true });
  const b = await runTask('@carbon faça X', d, { cwd: '.' });
  assert.equal(a.ok, false);
  assert.equal(b.ok, false);
  assert.deepEqual(calls, []);
});

test('regressão: override pode ignorar pausa, mas não o plano', async () => {
  const calls: string[] = [];
  const d = mk(fake('claude', [{}], calls), fake('agy', [{}], calls));
  d.ledger.setCooldown('claude', 60, 'teste');
  const out = await runTask('@sonnet faça X', d, { cwd: '.' });
  assert.ok(out.ok);
  assert.deepEqual(calls, ['claude:sonnet:edit']);
});

test('regressão: --force inválido gera erro claro', () => {
  const d = mk(fake('claude', [{}], []), fake('agy', [{}], []));
  assert.throws(() => decide('x', d, { force: 'opus' }), /--force inválido/);
  assert.throws(() => decide('x', d, { force: 'claude:naoexiste' }), /--force inválido/);
});

test('regressão: acentos no classificador ("onde está", "não funciona")', () => {
  assert.equal(classify('onde está o login?', P()).category, 'search');
  assert.equal(classify('o botão não funciona', P()).category, 'debug');
  assert.equal(classify('documentação do módulo', P()).category, 'docs');
});

test('regressão: setCooldown nunca encurta uma pausa maior', () => {
  const l = new Ledger(':memory:');
  const long = l.setCooldown('claude', 300, 'limite semanal');
  l.setCooldown('claude', 10, 'cli ausente');
  assert.equal(l.cooling().get('claude')!.until, long);
  assert.equal(l.cooling().get('claude')!.reason, 'limite semanal');
  l.close();
});

test('regressão: sobrecarga (529) e "quota" solta NÃO viram pausa longa', async () => {
  const { RATE_LIMIT_RE, OVERLOADED_RE } = await import('../src/proc.ts');
  assert.ok(!RATE_LIMIT_RE.test('overloaded_error 529'));
  assert.ok(!RATE_LIMIT_RE.test('MCP server quota plugin failed with 429 lines'));
  assert.ok(OVERLOADED_RE.test('overloaded_error'));
  assert.ok(RATE_LIMIT_RE.test('Claude usage limit reached. Resets at 5pm'));
  assert.ok(RATE_LIMIT_RE.test('You’ve hit your weekly limit'));
  assert.ok(RATE_LIMIT_RE.test('RESOURCE_EXHAUSTED (code 429): Individual quota reached. Resets in 127h10m26s.'));
});

test('tarefa de leitura marca readOnly, passa timeout e settings read-only ao agy', async () => {
  const seen: RunReq[] = [];
  const spy: Adapter = { provider: 'agy', async run(req) { seen.push(req); return { ok: true, text: 'x', usage: { in: 1, out: 1 }, durationMs: 1 }; } };
  const d = mk(fake('claude', [{}], []), spy);
  await runTask('onde está o login?', d, { cwd: '.' });
  assert.equal(seen[0].readOnly, true);
  assert.equal(seen[0].timeoutMs, 20 * 60_000);
  assert.deepEqual((seen[0].settings as any).permissions.deny.includes('command(*)'), true);
});
