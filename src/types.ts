export type Provider = 'claude' | 'agy' | 'gemini-api';
export type Category =
  | 'search' | 'web' | 'boilerplate' | 'docs' | 'ui' | 'implement'
  | 'plan' | 'debug' | 'review' | 'longcontext' | 'consult';
export type Bucket = 'low' | 'mid' | 'high';
export type Tier = 'light' | 'web' | 'medium' | 'review' | 'heavy';
export type Mode = 'read' | 'write';

export interface Step {
  /** chave do catálogo, ex.: "provedor:modelo" */
  key: string;
  provider: Provider;
  effort: string;
}

export interface Classification {
  category: Category;
  complexity: 1 | 2 | 3 | 4 | 5;
  risk: 'low' | 'high';
  reasons: string[];
  /** id da regra que decidiu a categoria (motivo registrado no log) */
  policyId: string;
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

export type FailKind = 'rate_limit' | 'error' | 'unavailable' | 'bad_model' | 'timeout' | 'auth';

export interface RunReq {
  prompt: string;
  /** argumento final de --model */
  model: string;
  effort: string;
  /** 'plan' = só planejar (claude); 'edit' = pode editar; 'read' = somente leitura */
  mode: 'plan' | 'edit' | 'read';
  cwd: string;
  sessionId?: string;
  /** lista de ferramentas do Claude (--tools), separada por vírgula; vazio = nenhuma */
  tools?: string;
  /** tarefa só de leitura: o adapter reduz permissões / avisa o modelo */
  readOnly?: boolean;
  timeoutMs?: number;
  /** JSON schema para saída estruturada (agy --json-schema) */
  schema?: object;
  /** settings efêmeros do agy (--settings) */
  settings?: object;
  /** diretórios extras visíveis ao agy (--add-dir) */
  addDirs?: string[];
  signal?: AbortSignal;
  onSpawn?: (pid: number | undefined) => void;
}

export interface RunResult {
  ok: boolean;
  text: string;
  usage: Usage;
  kind?: FailKind;
  message?: string;
  sessionId?: string;
  durationMs: number;
  structured?: any;
  denied?: string[];
  /** ms até o reset, quando a mensagem de cota informa */
  resetInMs?: number;
}

export interface Adapter {
  provider: Provider;
  run(req: RunReq, onEvent: (e: Ev) => void): Promise<RunResult>;
}

// ---------- configuração ----------
export interface ProviderDef {
  kind: 'cli' | 'claude-code' | 'http';
  bin?: string;
  minVersion?: string;
  enabled?: boolean;
  envKey?: string;
  baseUrl?: string;
}

export interface ModelDef {
  provider: Provider;
  quotaGroup: string;
  arg: string;
  match?: string;
  plans: string[];
  efforts?: string[];
  strength: number;
  costWeight: number;
  confirm?: boolean;
  placeholder?: boolean;
  enabled?: boolean;
  subagent?: string;
}

export interface Catalog {
  efforts: string[];
  providers: Record<Provider, ProviderDef>;
  quotaGroups: Record<string, { provider: Provider; usageGroup?: string; label: string }>;
  models: Record<string, ModelDef>;
  aliases: Record<string, string>;
  tiers: Record<Tier, string[]>;
  ladder: string[];
  claudeFallback: Record<Tier, string>;
}

export interface Profile {
  description: string;
  plans: Record<Provider, string>;
  maxParallelAgy: number;
  delegateTiers: Tier[];
  reserve: Record<Tier, number>;
  effortCap: string;
  printTimeoutSec: Record<Mode, number>;
  syncWaitSec: number;
  cooldownMinutes: Record<Provider, number>;
  claudeBusyPct: number;
  tierOverrides: Partial<Record<Tier, string[]>>;
}

export interface Policy {
  classifier: {
    rules: Array<{ id: string; cat: Category; re: string; why: string }>;
    defaultCategory: Category;
    baseComplexity: Record<Category, number>;
    modifiers: Array<{ id: string; re: string; delta: number; why: string; risk?: 'high' }>;
    longPromptChars: number;
  };
  categories: Record<Category, { mode: Mode; tiers: Record<Bucket, Tier> & { trivial?: Tier }; prefer?: Provider }>;
  neverDelegate: { re: string; why: string };
  hints: { mode: 'off' | 'hint' | 'strict'; minPromptChars: number; maxChars: number };
  guard?: {
    enabled: boolean;
    windowSec: number;
    nudgeAfterReads: number;
    blockReadsWhenBusyAfter: number;
    maxVerifyReadLines: number;
    blockNativeAgent: boolean;
    blockWebTools: boolean;
  };
  outputBudget: { maxReturnChars: number; headRatio: number; charsPerToken: number };
  limits: { maxRetries: number; maxEscalations: number; planMinComplexity: number };
  timeoutMinutes: { run: number; verify: number };
  toolProfiles: Record<string, string>;
  agySettings: { read: object; write: object; writeAllowCommands: string[] };
  protectedPaths: string[];
  digestSchema: object;
  consultSchema: object;
  brief: { readRules: string; writeRules: string; outputContract: string; consultRules: string };
}

export interface Cfg {
  catalog: Catalog;
  profile: Profile;
  profileName: string;
  policy: Policy;
  /** raiz do projeto yzzy (config/, data/) */
  home: string;
}

export interface QuotaInfo {
  /** fração restante 0..1 */
  remaining: number;
  resetAt?: string;
  ts: number;
}

export interface Availability {
  /** ids realmente listados por `agy models` (null = não verificado) */
  agyModels: Set<string> | null;
  /** provedores utilizáveis (CLI instalado / chave presente) */
  installed: Record<Provider, boolean>;
}
