import type { Availability } from './types.ts';
import { binCmd, capture } from './proc.ts';

async function exists(name: 'claude' | 'agy'): Promise<boolean> {
  try {
    const r = await capture(binCmd(name), ['--version'], 15000);
    return r.code === 0;
  } catch {
    return false;
  }
}

/** Descobre o que realmente existe na máquina: CLIs instalados e modelos listados pelo `agy models`. */
export async function probe(): Promise<Availability> {
  const [claude, agy] = await Promise.all([exists('claude'), exists('agy')]);
  let agyModels: Set<string> | null = null;
  if (agy) {
    try {
      const r = await capture(binCmd('agy'), ['models'], 30000);
      if (r.code === 0) {
        const ids = r.out
          .split(/\r?\n/)
          .map((l) => l.split('\t')[0].trim())
          .filter((id) => /^[a-z0-9][a-z0-9._-]+$/i.test(id));
        if (ids.length) agyModels = new Set(ids);
      }
    } catch {
      /* mantém null: não filtra por modelo */
    }
  }
  return { installed: { claude, agy }, agyModels };
}

/** `agy usage`: devolve o texto cru (cota semanal restante) para exibir na UI. */
export async function agyUsage(): Promise<string | null> {
  try {
    const r = await capture(binCmd('agy'), ['usage'], 20000);
    return r.code === 0 ? r.out.trim() : null;
  } catch {
    return null;
  }
}
