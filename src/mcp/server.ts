#!/usr/bin/env node
// Servidor MCP "yzzy" (stdio, JSON-RPC 2.0, sem dependências). Logs só no stderr.
import { createInterface } from 'node:readline';
import { join } from 'node:path';
import { statSync } from 'node:fs';
import { loadConfig, dataDir, setActiveProfile } from '../config.ts';
import { Ledger } from '../ledger.ts';
import { probeCached } from '../probe.ts';
import { agyAdapter } from '../adapters/agy.ts';
import { delegate, jobAction, route, status } from '../service.ts';
import type { Deps, ToolOut } from '../service.ts';
import { TOOLS } from './tools.ts';

const log = (...a: unknown[]) => process.stderr.write(`[yzzy-mcp] ${a.map(String).join(' ')}\n`);
const send = (o: unknown) => process.stdout.write(JSON.stringify(o) + '\n');

let depsP: Promise<Deps> | null = null;
function deps(): Promise<Deps> {
  depsP ??= (async () => {
    const cfg = loadConfig();
    const ledger = new Ledger(process.env.YZZY_DB ?? join(dataDir(cfg.home), 'ledger.sqlite'));
    const avail = await probeCached(cfg, ledger);
    return { cfg, ledger, avail, adapters: { agy: agyAdapter } };
  })();
  return depsP;
}
/** Recarrega config (perfil trocado/editado) mantendo o ledger. */
async function reloadDeps(): Promise<Deps> {
  const old = await deps();
  const cfg = loadConfig();
  const d = { ...old, cfg };
  depsP = Promise.resolve(d);
  return d;
}

/** Assinatura dos arquivos de config: editar config/*.json ou trocar perfil pelo terminal vale na próxima chamada. */
let cfgStamp = '';
function configStamp(dir: string): string {
  return ['catalog.json', 'profiles.json', 'policy.json'].map((f) => { try { return statSync(join(dir, f)).mtimeMs; } catch { return 0; } }).join('|');
}

const inflight = new Map<string | number, AbortController>();

async function callTool(name: string, args: any, id: string | number, progressToken?: string | number): Promise<ToolOut> {
  let d = await deps();
  const stamp = configStamp(process.env.YZZY_CONFIG_DIR ?? join(d.cfg.home, 'config'));
  if (cfgStamp && stamp !== cfgStamp) {
    try {
      d = await reloadDeps();
    } catch (e: any) {
      log(`config inválida, mantendo a anterior: ${e?.message ?? e}`);
    }
  }
  cfgStamp = stamp;
  const ctl = new AbortController();
  inflight.set(id, ctl);
  let tick = 0;
  const onProgress = (message: string) => {
    if (progressToken === undefined) return;
    send({ jsonrpc: '2.0', method: 'notifications/progress', params: { progressToken, progress: ++tick, message } });
  };
  // mantém vivo o timer de ociosidade do cliente durante esperas longas
  const hb = progressToken !== undefined ? setInterval(() => onProgress('aguardando o agy…'), 15000) : null;
  try {
    const cwd = args?.cwd || process.env.CLAUDE_PROJECT_DIR || process.cwd();
    switch (name) {
      case 'yzzy_delegate':
        return await delegate({ ...args, cwd }, d, { signal: ctl.signal, onProgress });
      case 'yzzy_job':
        return await jobAction(args, d, { signal: ctl.signal, onProgress });
      case 'yzzy_route':
        d = await reloadDeps();
        return await route(String(args?.task ?? ''), d, args?.kind);
      case 'yzzy_status': {
        const notes: string[] = [];
        if (args?.set_profile) {
          const r = setActiveProfile(String(args.set_profile), d.cfg.home);
          notes.push(`perfil: ${r.from} → ${r.to} (backup ${r.backup})`);
        }
        if (args?.set_debug !== undefined) {
          d.ledger.set('debug', args.set_debug ? 'on' : null);
          notes.push(`debug ${args.set_debug ? 'ligado: trace em data/logs/yzzy-AAAAMMDD.jsonl' : 'desligado'}`);
        }
        d = await reloadDeps();
        if (args?.refresh) d.avail = await probeCached(d.cfg, d.ledger, { force: true });
        const s = await status(d, { refresh: !!args?.refresh });
        return { ...s, text: [...notes, s.text].join('\n') };
      }
      default:
        return { text: `ferramenta desconhecida: ${name}`, isError: true, data: {} };
    }
  } finally {
    if (hb) clearInterval(hb);
    inflight.delete(id);
  }
}

async function handle(msg: any): Promise<void> {
  const { id, method, params } = msg;
  if (method === 'notifications/cancelled') {
    inflight.get(params?.requestId)?.abort();
    return;
  }
  if (id === undefined) return; // outras notificações
  try {
    switch (method) {
      case 'initialize':
        return send({
          jsonrpc: '2.0', id,
          result: {
            protocolVersion: params?.protocolVersion ?? '2025-06-18',
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name: 'yzzy', version: '2.0.0' },
            instructions: 'Roteador Claude+Antigravity em modo proativo. Delegue por padrão buscas, leituras amplas, web, implementações, UI, debug e revisão para yzzy_delegate (usa cotas Gemini + Claude Pro via agy e devolve digest curto), reservando o contexto principal para orquestrar, revisar e aprovar patches.',
          },
        });
      case 'ping':
        return send({ jsonrpc: '2.0', id, result: {} });
      case 'tools/list':
        return send({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
      case 'tools/call': {
        const out = await callTool(params?.name, params?.arguments ?? {}, id, params?._meta?.progressToken);
        return send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: out.text }], isError: !!out.isError } });
      }
      case 'resources/list':
        return send({ jsonrpc: '2.0', id, result: { resources: [] } });
      case 'prompts/list':
        return send({ jsonrpc: '2.0', id, result: { prompts: [] } });
      default:
        return send({ jsonrpc: '2.0', id, error: { code: -32601, message: `método não suportado: ${method}` } });
    }
  } catch (e: any) {
    log('erro', method, e?.stack ?? e);
    if (method === 'tools/call') return send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: `yzzy erro: ${e?.message ?? e}` }], isError: true } });
    send({ jsonrpc: '2.0', id, error: { code: -32603, message: String(e?.message ?? e) } });
  }
}

const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const s = line.trim();
  if (!s) return;
  let msg: any;
  try {
    msg = JSON.parse(s);
  } catch {
    return send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'JSON inválido' } });
  }
  void handle(msg);
});
// stdin fechado = cliente saiu: cancela agy em andamento e encerra
rl.on('close', () => {
  for (const c of inflight.values()) c.abort();
  setTimeout(() => process.exit(0), 300);
});
log('pronto');
