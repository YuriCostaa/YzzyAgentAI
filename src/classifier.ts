import type { Category, Classification } from './types.ts';

// Regras determinísticas (custo zero de token). Ordem importa: a primeira que casar vence.
// \\b do JS é ASCII-only: 'está'/'não' quebravam. Usa lookarounds Unicode.
const rx = (src: string) =>
  new RegExp(src.replace(/^\\b/, '(?<![\\p{L}\\p{N}_])').replace(/\\b$/, '(?![\\p{L}\\p{N}_])'), 'iu');

const RULES: Array<{ cat: Category; re: RegExp; why: string }> = [
  { cat: 'review', re: /\b(revis(e|ar|ão)|review|code.?review|audite|auditoria)\b/i, why: 'pede revisão' },
  { cat: 'debug', re: /\b(bug|erro|error|exception|stack ?trace|n[ãa]o funciona|quebrou|falha|crash|debug|depur)/i, why: 'fala de erro/bug' },
  { cat: 'plan', re: /\b(planej|plano|arquitet|projete|design de sistema|estrat[ée]gia|roadmap|decis[ãa]o t[ée]cnica|trade-?off)/i, why: 'pede planejamento/arquitetura' },
  { cat: 'ui', re: /\b(ui|ux|interface|layout|tela|css|tailwind|componente visual|frontend|front-end|design|bot[ãa]o|tema)\b/i, why: 'trabalho de interface' },
  { cat: 'docs', re: /\b(document(e|a[çc][ãa]o)|readme|coment[áa]rios?|docstring|changelog)\b/i, why: 'documentação' },
  { cat: 'boilerplate', re: /\b(boilerplate|scaffold|esqueleto|template|teste.? unit[áa]rio|unit test|crie (um )?script|gere (um )?script)/i, why: 'boilerplate/testes/script' },
  { cat: 'search', re: /\b(onde (est[áa]|fica)|encontre|procure|busque|liste|localize|find|grep|search|explique (o )?(c[óo]digo|arquivo)|o que faz)\b/i, why: 'busca/leitura' },
  { cat: 'longcontext', re: /\b(todo o (projeto|reposit[óo]rio|c[óo]digo)|codebase inteira|repo inteiro|todos os arquivos|whole repo)\b/i, why: 'contexto muito grande' },
];

const TRIVIAL0 = /\b(renomei|formate|formata[çc]|typo|erro de digita|ajuste (simples|r[áa]pido)|pequen[oa]|uma linha|trivial)/i;
const HEAVY0 = /\b(refator|migra(r|[çc][ãa]o)|reescrev|arquitet|todo o (projeto|sistema)|sistema inteiro|performance|concorr[êe]ncia|seguran[çc]a|multi.?arquivo|end-to-end|do zero)/i;
const RISKY0 = /\b(produ[çc][ãa]o|deploy|apague|delete|drop table|rm -rf|segredo|senha|token|pagamento|auth|credencia)/i;

const TRIVIAL = rx(TRIVIAL0.source);
const HEAVY = rx(HEAVY0.source);
const RISKY = rx(RISKY0.source);
for (const r of RULES) r.re = rx(r.re.source);

export function classify(prompt: string): Classification {
  const reasons: string[] = [];
  let category: Category = 'implement';
  const hit = RULES.find((r) => r.re.test(prompt));
  if (hit) {
    category = hit.cat;
    reasons.push(hit.why);
  } else {
    reasons.push('sem regra específica: implementação padrão');
  }

  let c = ({ search: 1, boilerplate: 1, docs: 1, ui: 2, implement: 2, review: 3, debug: 3, plan: 3, longcontext: 3 } as Record<Category, number>)[category];
  if (TRIVIAL.test(prompt)) {
    c -= 1;
    reasons.push('tarefa trivial (-1)');
  }
  if (HEAVY.test(prompt)) {
    c += 1;
    reasons.push('escopo pesado (+1)');
  }
  if (prompt.length > 1500) {
    c += 1;
    reasons.push('prompt longo (+1)');
  }
  const risk = RISKY.test(prompt) ? 'high' : 'low';
  if (risk === 'high') {
    c += 1;
    reasons.push('risco alto (+1)');
  }
  const complexity = Math.min(5, Math.max(1, c)) as Classification['complexity'];
  return { category, complexity, risk, reasons };
}

/** Sintaxe de override manual: "@opus faça X", "@haiku ...", "@hydrogen ...". */
export function parseOverride(prompt: string): { key?: string; prompt: string } {
  const m = prompt.match(/^@(haiku|sonnet|opus|fable|hydrogen|neon|carbon)\b\s*/i);
  if (!m) return { prompt };
  const name = m[1].toLowerCase();
  const key = ['hydrogen', 'neon', 'carbon'].includes(name) ? `agy:${name}` : `claude:${name}`;
  return { key, prompt: prompt.slice(m[0].length) };
}
