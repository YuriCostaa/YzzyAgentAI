# yzzy: setup numa máquina nova (guia para o Claude Code)

Este repositório é o **yzzy**, um roteador que junta o Claude Code (Opus planeja e revisa) com o Antigravity CLI
(`agy`, modelos Gemini). Visão geral em [README.md](README.md).

Quando o usuário pedir para "instalar o yzzy" nesta máquina, siga os passos **na ordem**. Rode os comandos no
PowerShell, a partir da raiz do repositório. Se um pré-requisito falhar, **pare** e explique ao usuário o que falta.
Não tente contornar login ou permissões.

## 1. Pré-requisitos (checar antes de tudo)
| Comando | Esperado | Se falhar |
|---|---|---|
| `node -v` | **>= 24** (roda `.ts` direto e usa `node:sqlite`; **não precisa de `npm install`**, não há dependências) | instalar o Node 24+ (nodejs.org ou `winget install OpenJS.NodeJS`) |
| `git --version` | qualquer versão recente | instalar o Git for Windows |
| `claude --version` | instalado e **logado** na assinatura | o usuário roda `claude` e faz login |
| `agy --version` | **>= 1.5.22** | instalar/atualizar o Antigravity CLI |
| `agy usage --json` | JSON com `groups` (ex.: "Gemini Models") | o usuário roda `agy` e faz login com a conta Google |
| `agy models` | lista de ids (`gemini-4-hydrogen-*` etc.) | o mesmo: login no `agy` |

## 2. Conferir o plano da conta
O perfil ativo no repositório é **`pro`** (`config/profiles.json → active`). Compare com o que o `agy models` lista:
- **Pro:** aparecem `gemini-4-neon-*`, `gemini-4-carbon-*`, `gemini-pro-orchestrator*` e `claude-*-5-5-*`. Mantenha `pro`.
- **Plus:** só `gemini-4-hydrogen-*`. Rode `npm run yzzy -- profile plus`.
- **Sem assinatura Google:** rode `npm run yzzy -- profile free`.

O comando `profile` grava em `config/profiles.json`, que é versionado. Isso deixa o arquivo modificado no git desta
máquina, o que é esperado. Antes de um `git pull`, rode `git stash` e depois `git stash pop`.

## 3. Instalação
```powershell
npm test                           # suíte inteira com um agy falso: não gasta cota. Tem que passar 100%.
npm run install:claude             # instala o plugin no Claude Code (detalhes abaixo)
npm run yzzy -- probe --refresh    # detecta CLIs, versão do agy e modelos disponíveis
npm run yzzy -- status             # perfil, cotas (Gemini/Claude), pausas
```
O `install:claude`:
- gera `plugin/yzzy/` (ignorado pelo git) com os **caminhos absolutos desta máquina** (MCP, hooks e statusline
  apontam para este clone);
- faz backup de `~/.claude/settings.json` e `~/.claude.json` em `~/.claude/backups/yzzy-<data>/`;
- registra o marketplace local `yzzy-local` e instala `yzzy@yzzy-local` (escopo usuário) pela CLI oficial `claude plugin`;
- **preserva** hooks, permissões, `model` e `env` existentes (aborta se algum deles mudar) e só cria a `statusLine`
  se não houver nenhuma. Se já houver uma, ela é mantida, e nesse caso a cota do Claude não é lida automaticamente.

Não mova a pasta do clone depois de instalar. Se mover, rode `npm run install:claude` de novo.

## 4. Pós-instalação (o usuário faz)
1. Reiniciar o Claude Code (ou `/reload-plugins` e depois `/mcp`).
2. Testar `/yzzy:status` (deve mostrar o perfil e as cotas).
3. Testar `/yzzy:route "onde fica X"` (dry-run, 0 token; deve indicar tier `light` e um modelo `agy`).

## 5. Atualizar depois (`git pull`)
| O que mudou | O que fazer |
|---|---|
| `plugin/src/` (comandos, skills, agentes), `scripts/render-plugin.ts`, ou `subagent` de algum modelo no `catalog.json` | `npm run install:claude` e reiniciar o Claude Code |
| `src/` (servidor MCP, roteador, adaptadores) | `/mcp` → reconectar `plugin:yzzy:yzzy` (os hooks já pegam o código novo na próxima mensagem) |
| `config/` (catálogo, política, perfis) | vale na próxima chamada: o MCP relê os arquivos |

Depois de qualquer pull, rode `npm test`.

**Desinstalar:** `npm run uninstall:claude`. Remove o plugin, o marketplace e a `statusLine` (só se for a do yzzy).
Os dados em `data/` ficam.

## Aliases para forçar um modelo
Use `@alias` no começo da tarefa (`/yzzy:delegate @neon ...`) ou `model="alias"` no `yzzy_delegate`. O esforço
padrão é `medium`; para outro esforço, passe `chave:esforço` (ex.: `agy:neon:high`).

| Alias | Modelo | Observação |
|---|---|---|
| `@agy`, `@gemini`, `@hydrogen` | `gemini-4-hydrogen-*` | todos os planos |
| `@neon` | `gemini-4-neon-*` | Pro |
| `@carbon` | `gemini-4-carbon-*` (low/medium/high) | Pro |
| `@agy-sonnet` | `claude-sonnet-5-5-*` via agy | Pro; cota "Claude/GPT via agy" |
| `@agy-opus` | `claude-opus-5-5-*` via agy | Pro; cota "Claude/GPT via agy" |
| `@orchestrator`, `@pro-orchestrator` | `gemini-pro-orchestrator` (Carbon) | Pro; sem variantes de esforço |
| `@pro-neon` | `gemini-pro-orchestrator-neon` | Pro; sem variantes de esforço |
| `@argon`, `@pro-argon` | `gemini-pro-orchestrator-argon` | Pro; sem variantes de esforço |
| `@haiku`, `@sonnet`, `@opus`, `@fable` | Claude Code direto | `@fable` exige confirmação (`--yes`) |

Um alias força o modelo: ignora pausas e reservas de cota, mas nunca o plano. Também pula a checagem de
segredo/deploy, então não use alias em tarefas com credenciais.

## Regras para mexer no código
- Nenhum nome de modelo em `src/`: tudo fica em `config/catalog.json` (há um teste que garante isso).
- Novos modelos no `agy models`: rode `npm run upgrade:pro`, que aponta os ids sem entrada no catálogo.
- Mudanças de roteamento: `npm run yzzy -- route "<tarefa>"` mostra a decisão sem gastar token.
# yzzy: setup numa máquina nova (guia para o Claude Code)

Este repositório é o **yzzy**, um roteador que junta o Claude Code (Opus planeja e revisa) com o Antigravity CLI
(`agy`, modelos Gemini). Visão geral em [docs/README.md](docs/README.md).

Quando o usuário pedir para "instalar o yzzy" nesta máquina, siga os passos **na ordem**. Rode os comandos no
PowerShell, a partir da raiz do repositório. Se um pré-requisito falhar, **pare** e explique ao usuário o que falta.
Não tente contornar login ou permissões.

## 1. Pré-requisitos (checar antes de tudo)
| Comando | Esperado | Se falhar |
|---|---|---|
| `node -v` | **>= 24** (roda `.ts` direto e usa `node:sqlite`; **não precisa de `npm install`**, não há dependências) | instalar o Node 24+ (nodejs.org ou `winget install OpenJS.NodeJS`) |
| `git --version` | qualquer versão recente | instalar o Git for Windows |
| `claude --version` | instalado e **logado** na assinatura | o usuário roda `claude` e faz login |
| `agy --version` | **>= 1.5.22** | instalar/atualizar o Antigravity CLI |
| `agy usage --json` | JSON com `groups` (ex.: "Gemini Models") | o usuário roda `agy` e faz login com a conta Google |
| `agy models` | lista de ids (`gemini-4-hydrogen-*` etc.) | o mesmo: login no `agy` |

## 2. Conferir o plano da conta
O perfil ativo no repositório é **`pro`** (`config/profiles.json → active`). Compare com o que o `agy models` lista:
- **Pro:** aparecem `gemini-4-neon-*`, `gemini-4-carbon-*`, `gemini-pro-orchestrator*` e `claude-*-5-5-*`. Mantenha `pro`.
- **Plus:** só `gemini-4-hydrogen-*`. Rode `npm run yzzy -- profile plus`.
- **Sem assinatura Google:** rode `npm run yzzy -- profile free`.

O comando `profile` grava em `config/profiles.json`, que é versionado. Isso deixa o arquivo modificado no git desta
máquina, o que é esperado. Antes de um `git pull`, rode `git stash` e depois `git stash pop`.

## 3. Instalação
```powershell
npm test                           # suíte inteira com um agy falso: não gasta cota. Tem que passar 100%.
npm run install:claude             # instala o plugin no Claude Code (detalhes abaixo)
npm run yzzy -- probe --refresh    # detecta CLIs, versão do agy e modelos disponíveis
npm run yzzy -- status             # perfil, cotas (Gemini/Claude), pausas
```
O `install:claude`:
- gera `plugin/yzzy/` (ignorado pelo git) com os **caminhos absolutos desta máquina** (MCP, hooks e statusline
  apontam para este clone);
- faz backup de `~/.claude/settings.json` e `~/.claude.json` em `~/.claude/backups/yzzy-<data>/`;
- registra o marketplace local `yzzy-local` e instala `yzzy@yzzy-local` (escopo usuário) pela CLI oficial `claude plugin`;
- **preserva** hooks, permissões, `model` e `env` existentes (aborta se algum deles mudar) e só cria a `statusLine`
  se não houver nenhuma. Se já houver uma, ela é mantida, e nesse caso a cota do Claude não é lida automaticamente.

Não mova a pasta do clone depois de instalar. Se mover, rode `npm run install:claude` de novo.

## 4. Pós-instalação (o usuário faz)
1. Reiniciar o Claude Code (ou `/reload-plugins` e depois `/mcp`).
2. Testar `/yzzy:status` (deve mostrar o perfil e as cotas).
3. Testar `/yzzy:route "onde fica X"` (dry-run, 0 token; deve indicar tier `light` e um modelo `agy`).

## 5. Atualizar depois (`git pull`)
| O que mudou | O que fazer |
|---|---|
| `plugin/src/` (comandos, skills, agentes), `scripts/render-plugin.ts`, ou `subagent` de algum modelo no `catalog.json` | `npm run install:claude` e reiniciar o Claude Code |
| `src/` (servidor MCP, roteador, adaptadores) | `/mcp` → reconectar `plugin:yzzy:yzzy` (os hooks já pegam o código novo na próxima mensagem) |
| `config/` (catálogo, política, perfis) | vale na próxima chamada: o MCP relê os arquivos |

Depois de qualquer pull, rode `npm test`.

**Desinstalar:** `npm run uninstall:claude`. Remove o plugin, o marketplace e a `statusLine` (só se for a do yzzy).
Os dados em `data/` ficam.

## Aliases para forçar um modelo
Use `@alias` no começo da tarefa (`/yzzy:delegate @neon ...`) ou `model="alias"` no `yzzy_delegate`. O esforço
padrão é `medium`; para outro esforço, passe `chave:esforço` (ex.: `agy:neon:high`).

| Alias | Modelo | Observação |
|---|---|---|
| `@agy`, `@gemini`, `@hydrogen` | `gemini-4-hydrogen-*` | todos os planos |
| `@neon` | `gemini-4-neon-*` | Pro |
| `@carbon` | `gemini-4-carbon-*` (low/medium/high) | Pro |
| `@agy-sonnet` | `claude-sonnet-5-5-*` via agy | Pro; cota "Claude/GPT via agy" |
| `@agy-opus` | `claude-opus-5-5-*` via agy | Pro; cota "Claude/GPT via agy" |
| `@orchestrator`, `@pro-orchestrator` | `gemini-pro-orchestrator` (Carbon) | Pro; sem variantes de esforço |
| `@pro-neon` | `gemini-pro-orchestrator-neon` | Pro; sem variantes de esforço |
| `@argon`, `@pro-argon` | `gemini-pro-orchestrator-argon` | Pro; sem variantes de esforço |
| `@haiku`, `@sonnet`, `@opus`, `@fable` | Claude Code direto | `@fable` exige confirmação (`--yes`) |

Um alias força o modelo: ignora pausas e reservas de cota, mas nunca o plano. Também pula a checagem de
segredo/deploy, então não use alias em tarefas com credenciais.

## Regras para mexer no código
- Nenhum nome de modelo em `src/`: tudo fica em `config/catalog.json` (há um teste que garante isso).
- Novos modelos no `agy models`: rode `npm run upgrade:pro`, que aponta os ids sem entrada no catálogo.
- Mudanças de roteamento: `npm run yzzy -- route "<tarefa>"` mostra a decisão sem gastar token.
