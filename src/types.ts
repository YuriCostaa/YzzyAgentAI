export type Provider = 'claude' | 'agy';
export type Category =
  | 'search' | 'boilerplate' | 'docs' | 'ui' | 'implement'
  | 'plan' | 'debug' | 'review' | 'longcontext';
export type Bucket = 'low' | 'mid' | 'high';

export interface Step {
  /** chave do registro de modelos, ex.: "claude:sonnet" */
  key: string;
  provider: Provider;
  effort: string;
}

export interface Classification {
  category: Category;
  complexity: 1 | 2 | 3 | 4 | 5;
  risk: 'low' | 'high';
  reasons: string[];
}

export interface Usage {
  in: number;
  out: number;
  cost?: number;
  estimated?: boolean;
}

export type Ev =
  | { t: 'text'; text: string }
  | { t: 'tool'; name: string }
  | { t: 'info'; message: string };

export interface RunReq {
  prompt: string;
  /** argumento final de --model */
  model: string;
  effort: string;
  mode: 'plan' | 'edit';
  cwd: string;
  sessionId?: string;
  /** lista de ferramentas do Claude (--tools), separada por vírgula; vazio = nenhuma */
  tools?: string;
  /** tarefa só de leitura: o adapter reduz permissões / avisa o modelo */
  readOnly?: boolean;
  timeoutMs?: number;
}

export interface RunResult {
  ok: boolean;
  text: string;
  usage: Usage;
  kind?: 'rate_limit' | 'error' | 'unavailable';
  message?: string;
  sessionId?: string;
  durationMs: number;
}

export interface Adapter {
  provider: Provider;
  run(req: RunReq, onEvent: (e: Ev) => void): Promise<RunResult>;
}

export interface ModelDef {
  provider: Provider;
  arg: string;
  plans: string[];
  confirm?: boolean;
}

export interface RoutingConfig {
  plans: Record<Provider, string>;
  cooldownMinutes: Record<Provider, number>;
  limits: { maxRetries: number; maxEscalations: number; planMinComplexity: number };
  timeoutMinutes: { run: number; verify: number };
  models: Record<string, ModelDef>;
  ladder: string[];
  categories: Record<Category, Record<Bucket, string[]>>;
  toolProfiles: Record<string, string>;
  categoryTools: Record<Category, string>;
}

export interface Availability {
  /** modelos agy realmente listados por `agy models` (null = não verificado) */
  agyModels: Set<string> | null;
  /** provedores com CLI instalado */
  installed: Record<Provider, boolean>;
}
