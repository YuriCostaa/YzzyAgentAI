// Schemas curtos de propósito: cada ferramenta custa tokens em TODA requisição do Opus.
const KINDS = ['search', 'web', 'boilerplate', 'docs', 'ui', 'implement', 'plan', 'debug', 'review', 'longcontext', 'consult'];

export const TOOLS = [
  {
    name: 'yzzy_delegate',
    description:
      'Ferramenta PADRÃO para delegar subtarefas ao Antigravity (cotas Gemini + Claude Pro via agy) e receber só um digest compacto (relatório completo em arquivo), preservando a cota da assinatura Claude. Use por padrão para: leitura/varredura de vários arquivos, grep amplo, busca web, arqueologia git, implementações, UI, debug, testes/boilerplate, docs, revisão cruzada (kind=review) e tarefas pesadas no perfil pro. Evite só segredos/deploy ou ajustes de 1-2 linhas. mode=write roda em git worktree isolado; revise e aplique com yzzy_job.',
    inputSchema: {
      type: 'object',
      properties: {
        task: { type: 'string', description: 'Brief autocontido: objetivo, critérios de pronto, formato desejado.' },
        kind: { type: 'string', enum: KINDS },
        tier: { type: 'string', enum: ['light', 'web', 'medium', 'review', 'heavy'], description: 'Sobrepõe o classificador.' },
        mode: { type: 'string', enum: ['read', 'write'] },
        paths: { type: 'array', items: { type: 'string' }, description: 'Arquivos/pastas onde olhar.' },
        constraints: { type: 'array', items: { type: 'string' } },
        cwd: { type: 'string', description: 'Raiz do projeto (padrão: projeto atual).' },
        model: { type: 'string', description: 'Força um modelo/alias do catálogo (config/catalog.json).' },
        effort: { type: 'string', enum: ['low', 'medium', 'high', 'xhigh'] },
        wait_s: { type: 'number', description: 'Espera síncrona máx. (padrão do perfil ~110s); depois vira job.' },
      },
      required: ['task'],
    },
  },
  {
    name: 'yzzy_job',
    description: 'Gerencia um job do yzzy: wait (resultado), read (relatório/patch completo paginado), land (aplica patch do worktree sem commit), discard, cancel, follow_up (continua a mesma conversa do agy).',
    inputSchema: {
      type: 'object',
      properties: {
        job_id: { type: 'string' },
        action: { type: 'string', enum: ['wait', 'read', 'land', 'discard', 'cancel', 'follow_up'] },
        part: { type: 'string', enum: ['report', 'patch'] },
        offset: { type: 'number' },
        limit: { type: 'number' },
        message: { type: 'string', description: 'Para follow_up.' },
        wait_s: { type: 'number' },
      },
      required: ['job_id', 'action'],
    },
  },
  {
    name: 'yzzy_route',
    description: 'Mostra (sem gastar token) para qual modelo/tier o roteador mandaria uma tarefa e por quê.',
    inputSchema: { type: 'object', properties: { task: { type: 'string' }, kind: { type: 'string', enum: KINDS } }, required: ['task'] },
  },
  {
    name: 'yzzy_status',
    description: 'Perfil ativo, cotas (agy e Claude), pausas, tokens poupados e últimas decisões. Também troca perfil (set_profile) e liga/desliga o debug.',
    inputSchema: {
      type: 'object',
      properties: {
        refresh: { type: 'boolean', description: 'Relê agy usage/models agora.' },
        set_profile: { type: 'string', enum: ['free', 'plus', 'pro'] },
        set_debug: { type: 'boolean' },
      },
    },
  },
];
