<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./assets/banner-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="./assets/banner-light.svg">
  <img alt="yzzy — Claude Code (Opus) + Antigravity (agy) num só orquestrador" src="./assets/banner-dark.svg" width="100%">
</picture>

O Opus planeja, decide e revisa; subtarefas delimitadas vão para o Gemini via `agy -p` (CLI oficial, autenticado), com
roteamento por cota, failover e economia de contexto. Sem proxy, sem credenciais lidas, sem `--dangerously-skip-permissions`.

**Requisitos:** Windows com PowerShell, Node.js 24+ (sem `npm install`, não há dependências), Claude Code logado na assinatura e Antigravity CLI (`agy`) logado com a conta Google.

## Instalar / remover
```powershell
npm test                    # suíte completa com agy falso (0 cota)
npm run install:claude      # backup de ~/.claude/settings.json + plugin yzzy@yzzy-local (escopo usuário) + statusLine se ausente
npm run uninstall:claude
```
Reinicie o Claude Code. Teste: `/yzzy:status`, `/yzzy:route "onde fica X"`.

Máquina nova: pré-requisitos, conferência do plano, atualização e aliases estão em [CLAUDE.md](CLAUDE.md). Num clone novo, basta pedir ao Claude Code "instale o yzzy".

## Como funciona
- **Hooks** (somam-se aos seus): SessionStart injeta a política + cota (~150 tok); UserPromptSubmit classifica localmente (0 token) e injeta uma dica curta. Nunca bloqueia.
- **MCP `yzzy`** (4 ferramentas): `yzzy_delegate` (read em modo somente leitura via `--settings` deny; write em git worktree), `yzzy_job` (wait/read/land/discard/cancel/follow_up), `yzzy_route` (dry-run), `yzzy_status`.
- **Proteção de contexto**: digest estruturado (`--json-schema`) volta; relatório completo em `data/runs/<id>.md`, paginável.
- **Failover**: só esgotamento de cota troca de modelo (pausa até o reset informado); sem cota no Gemini → instrução para o subagente `yzzy:scout` (Haiku) / `yzzy:builder` (Sonnet). Erros comuns nunca são reexecutados.
- **Cotas**: Gemini via `agy usage --json` (cache 5 min); Claude via statusline (`rate_limits`) → o roteador vê as duas.

## Configuração (sem nomes de modelo no código)
| Arquivo | Conteúdo |
|---|---|
| `config/catalog.json` | provedores, modelos, grupos de cota, aliases (`@haiku`, `@agy`…), cadeias por tier, fallback Claude |
| `config/profiles.json` | `active` + perfis `free`/`plus`/`pro` (paralelismo, tiers delegáveis, reservas de cota, effortCap, timeouts) |
| `config/policy.json` | regras do classificador, categoria→tier/modo, "nunca delegar", dicas, orçamento de saída, permissões do agy |
Edições valem na próxima chamada (o MCP relê os arquivos). Perfil temporário: `YZZY_PROFILE=pro`.

## Debug e economia
```powershell
npm run yzzy -- status            # perfil, cotas, pausas, economia hoje/semana
npm run yzzy -- log --tail 20     # decisões: modelo escolhido, motivo, tokens, ~poupado, failover
npm run yzzy -- usage --savings   # por modelo, 7 dias
npm run yzzy -- debug on          # trace JSONL em data/logs/
npm run yzzy -- route "<tarefa>"  # para onde iria (0 token)
```
"Poupado" é estimativa: tokens que o agy consumiu menos o que voltou ao contexto do Claude.

Upgrade de plano: veja [docs/UPGRADE-PRO.md](docs/UPGRADE-PRO.md).

## Licença

MIT. Veja [LICENSE](LICENSE).
