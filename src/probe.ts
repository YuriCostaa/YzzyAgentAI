import type { Availability, Cfg } from './types.ts';
import type { Ledger } from './ledger.ts';
import { binCmd, capture } from './proc.ts';

async function exists(name: string): Promise<{ ok: boolean; version?: string }> {
  try {
    const r = await capture(binCmd(name), ['--version'], 15000);
    return { ok: r.code === 0, version: r.out.trim().split(/\s+/).find((x) => /^\d+\.\d+/.test(x)) };
  } catch {
    return { ok: false };
  }
}

/** `agy models` → ids (linha "id<TAB>rótulo"; ignora "Fetching available models..."). */
export function parseAgyModels(out: string): string[] {
  return out
    .split(/\r?\n/)
    .map((l) => l.split('\t')[0].trim())
    .filter((id) => /^[a-z0-9][a-z0-9._-]+$/i.test(id) && !/^fetching/i.test(id));
}

/** Descobre o que realmente existe na máquina: CLIs, versões e modelos listados pelo `agy models`. */
export async function probe(cfg?: Cfg): Promise<Availability & { versions: Record<string, string | undefined> }> {
  const [claude, agy] = await Promise.all([exists('claude'), exists('agy')]);
  let agyModels: Set<string> | null = null;
  if (agy.ok) {
    try {
      const r = await capture(binCmd('agy'), ['models'], 30000);
      if (r.code === 0) {
        const ids = parseAgyModels(r.out);
        if (ids.length) agyModels = new Set(ids);
      }
    } catch {
      /* mantém null: não filtra por modelo */
    }
  }
  const gem = cfg?.catalog.providers['gemini-api'];
  const gemini = !!gem && gem.enabled !== false && !!gem.envKey && !!process.env[gem.envKey];
  return { installed: { claude: claude.ok, agy: agy.ok, 'gemini-api': gemini }, agyModels, versions: { claude: claude.version, agy: agy.version } };
}

const PROBE_TTL = 6 * 3600_000;

/** Versão com cache no ledger (hooks e statusline precisam ser rápidos). */
export async function probeCached(cfg: Cfg, ledger: Ledger, opts: { force?: boolean; noSpawn?: boolean } = {}): Promise<Availability> {
  const raw = ledger.get('probe');
  if (raw && !opts.force) {
    try {
      const p = JSON.parse(raw);
      if (opts.noSpawn || Date.now() - p.ts < PROBE_TTL) {
        const gem = cfg.catalog.providers['gemini-api'];
        return {
          installed: { ...p.installed, 'gemini-api': !!gem && gem.enabled !== false && !!gem.envKey && !!process.env[gem.envKey] },
          agyModels: p.agyModels ? new Set(p.agyModels) : null,
        };
      }
    } catch {
      /* refaz */
    }
  }
  if (opts.noSpawn) return { installed: { claude: true, agy: true, 'gemini-api': false }, agyModels: null };
  const p = await probe(cfg);
  ledger.set('probe', JSON.stringify({ ts: Date.now(), installed: p.installed, agyModels: p.agyModels ? [...p.agyModels] : null, versions: p.versions }));
  return p;
}

/** `agy usage`: texto cru (cota semanal restante) para exibir. */
export async function agyUsage(): Promise<string | null> {
  try {
    const r = await capture(binCmd('agy'), ['usage'], 20000);
    return r.code === 0 ? r.out.trim() : null;
  } catch {
    return null;
  }
}
