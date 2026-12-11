# Upgrade para Google AI Pro ("Já assinei o Gemini Pro")

## Caminho rápido
```powershell
npm run upgrade:pro              # relatório: cotas, modelos novos, matriz plus × pro (não muda nada)
npm run upgrade:pro -- --smoke   # + 1 chamada mínima por modelo novo encontrado
npm run upgrade:pro -- --apply   # backup de config/profiles.json e perfil ativo = pro
```
Dentro do Claude Code: `/yzzy:upgrade-pro`. Para voltar: `npm run yzzy -- profile plus`.

## O que o perfil `pro` muda (config/profiles.json)
- `maxParallelAgy` 2 → 4, `delegateTiers` passa a incluir `heavy` (rascunho) e reservas de cota menores.
- `effortCap` high → xhigh.
- `tierOverrides`: medium/review preferem `agy:neon` / `agy:carbon` antes do Sonnet — **só se** o `agy models` listar esses modelos; senão continuam no Hydrogen (o roteador descarta placeholders com motivo).

## Se o relatório mostrar algo novo
- **ids sem entrada no catálogo** → em `config/catalog.json` → `models`, crie/ajuste uma entrada (`arg` com `{effort}`, `match` regex, `plans`, `quotaGroup`) e tire `placeholder: true`.
- **grupo de cota novo** (ex.: refresh de 5h) → em `quotaGroups`, aponte `usageGroup` para o nome exato mostrado.
- Prioridades por tier: `catalog.json → tiers` (padrão) ou `profiles.json → pro.tierOverrides`.

## Fallback extra via Gemini API key (opcional, oficial)
1. Crie a chave no Google AI Studio e defina `GEMINI_API_KEY` no ambiente do usuário.
2. Em `catalog.json`: `providers.gemini-api.enabled = true` e `models["gemini-api:flash"].enabled = true`.
3. `npm run yzzy -- probe --refresh` deve mostrar `gemini-api: true`.
