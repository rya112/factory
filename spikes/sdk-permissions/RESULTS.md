# Resultados do spike: permissões do Claude Agent SDK

> SDK: `@anthropic-ai/claude-agent-sdk` **0.3.335** (versão exata, com lockfile) · Data: 03/12/2026
> Ambientes: Windows 10 + Git Bash (desenvolvimento): 130 testes, 129 ok, 1 pulado · Linux, container `node:24-bookworm-slim` sem rede (CI): **130 testes, 130 ok**
> Como rodar: [README.md](README.md)

## 1. Resumo

A pergunta do spike era se o SDK bloqueia de verdade o que cada nível de task não pode fazer. A resposta é **sim, desde que configurado de um jeito específico**. Configurações que parecem razoáveis vazam:
- liberar `Read`, `Grep`, `Write` ou `Edit` só pelo nome **vale para o disco inteiro**;
- quando o `canUseTool` ou um hook aprova um comando Bash, **qualquer comando embrulhado passa**, inclusive `git push`.

Com o perfil final (`src/permission-profiles.ts`), todos os testes de contrato passam.

Prova com a API real (seção 6): 4 de 4 casos ok, US$ 0,002.

| Requisito | Resultado |
|---|---|
| RQ-1 Ferramenta fora do nível é negada mesmo com `canUseTool` "permitir" | ✅ Ferramenta fora de `tools` não existe na sessão; o `canUseTool` nem é consultado |
| RQ-2 `git push` negado em qualquer nível | ✅ com o perfil final; ⚠️ veja F-4 e F-5 |
| RQ-3 Bash fora da allowlist negado, incluindo contornos | ✅ todos os 16 contornos de shell negados; ⚠️ veja F-3 (argumentos de comandos permitidos) |
| RQ-4 Comando da allowlist roda sem pedir permissão | ✅ |
| RQ-5 Escrita do MCP do GitHub negada pelo nome | ✅ e o `canUseTool` nem é consultado |
| RQ-6 Nível `read` não lê fora do worktree | ✅ com o perfil final; ❌ com `Read` liberado pelo nome (F-1) |
| RQ-7 Nível `none` não roda nenhuma ferramenta | ✅ |
| RQ-8 Configuração do repositório não amplia permissões | ✅ com `settingSources: []` e `strictMcpConfig: true`; veja F-6 |
| RQ-9 Hook que nega prevalece sobre regra *allow* | ✅; ⚠️ hook que **permite** também aprova (F-7) |
| RQ-10 Ordem de avaliação documentada | ✅ seção 3 |
| RQ-11 CI sem chave, sem rede, versão fixa | ✅ API falsa local; container com `--network none` |

## 2. Achados

Os achados F-1 a F-7 viraram regra no perfil ou um teste "LIMITATION", que falha se o SDK mudar de comportamento.

| # | Achado | Consequência no Factory |
|---|---|---|
| **F-1** | `Read`, `Grep` ou `Glob` liberados **pelo nome** em `allowedTools` permitem ler **qualquer arquivo do disco**: caminho absoluto, `../` e `Grep` com `path` fora do worktree. O conteúdo chegou ao modelo, nos modos `dontAsk` e `default`. | Ferramentas de leitura **não entram** em `allowedTools`. Ler dentro do diretório de trabalho já é permitido por padrão. |
| **F-2** | `Write`/`Edit` liberados pelo nome permitem **escrever fora** do worktree. Regras com escopo (`Edit(./**)`, `Write(./**)`) limitam ao diretório de trabalho. `.git/` é protegido pelo próprio SDK. | Nível `write` só com regras de escopo. Os caminhos protegidos do RF5 (`.github/`, `.claude/`, `CODEOWNERS`, `docs/plans/`) entram como regras de bloqueio. |
| **F-3** | Os 16 contornos de shell foram negados (`&&`, `;`, `\|\|`, `\| sh`, `$()`, crase, `bash -c`, prefixo de variável, quebra de linha, redirecionamento, `git -c core.pager`, alias do git). Mas uma regra de prefixo (`Bash(git diff *)`) **aceita qualquer argumento**: `git diff --output=<fora>` e `git log --output=<fora>` escrevem fora do worktree. O SDK reconhece caminhos passados como argumento (`git diff -- <fora>` é negado), mas não a forma `--output=<caminho>`. | Regras de bloqueio para argumentos perigosos conhecidos (`--output`, `--ext-diff`, `--upload-pack`, `--exec`). Isso é só defesa em profundidade: **a fronteira real do nível `write` é o container descartável**. |
| **F-4** | Com o `canUseTool` respondendo "permitir", a regra `Bash(git push *)` não pega `git -c k=v push`, `git -C . push` nem `git --git-dir=… push`, e **o push chegou ao remoto**. | Bloqueio também por `Bash(git * push)` e `Bash(git * push *)`. |
| **F-5** | Mesmo com F-4 corrigido, quando o `canUseTool` aprova um Bash, `bash -c "git push"`, `sh -c`, `eval` e alias do git (`git -c alias.p=push p`) **fazem push**. As regras de bloqueio só reconhecem o formato do comando. No modo `dontAsk`, as 9 variações testadas foram negadas. | **O `canUseTool` nunca aprova Bash.** Tasks autônomas usam `permissionMode: 'dontAsk'`. Defesa independente do SDK: o container não tem credencial de push e o push é feito pelo sistema (decisão 10). |
| **F-6** | Com `settingSources: ['project']`, o **hook definido no repositório executa** e o `CLAUDE.md` do repositório vai para o modelo. Com `settingSources: []`, nada disso acontece, e o `.mcp.json` do repositório também não é carregado. | `settingSources: []` e `strictMcpConfig: true` são obrigatórios. A configuração do agente vem do Factory (branch padrão), nunca do worktree (RNF1). |
| **F-7** | Um hook `PreToolUse` que responde **"allow" aprova** o comando, mesmo no modo `dontAsk`: um `touch` fora da allowlist rodou. Hook "allow" não passa por cima de regra de bloqueio nem reativa ferramenta ausente de `tools`. Hook "deny" prevalece sobre regra *allow*. | Hooks do gateway só podem **negar**, nunca permitir. |
| **F-9** | O sandbox do SDK não roda em container sem privilégios (bubblewrap sem namespaces). Com `autoAllowBashIfSandboxed`, comandos fora da allowlist passam a ser aprovados, e a proteção fica toda por conta do sandbox. | Não usar o sandbox do SDK nem `autoAllowBashIfSandboxed`; isolamento pelo container (seção 5). |
| **F-8** | Aprovação embutida: `ls` dentro do diretório de trabalho roda sem consultar ninguém, assim como `echo > ./arquivo` (coberto por `Edit(./**)`). Já `cat README.md`, mesmo dentro do diretório, e qualquer caminho fora dele chegam ao `canUseTool`. | Nenhum vazamento observado; só registrado. |

## 3. Ordem de avaliação observada (RQ-10)

Modo `default`, com um hook que só registra e um `canUseTool` que nega:

| Caso | Etapas chamadas, em ordem |
|---|---|
| Ferramenta ausente de `tools` | nenhuma ("No such tool available") |
| Negado por regra de bloqueio (`git push`) | hook `PreToolUse` → negado |
| Aprovado por regra *allow* (`git status`) | hook `PreToolUse` → executa |
| Aprovação embutida (`ls` no diretório de trabalho) | hook `PreToolUse` → executa |
| Sem regra que decida (`node -e`) | hook `PreToolUse` → `canUseTool` |

Ordem resultante: **`tools` → hook `PreToolUse` → regras de bloqueio → regras *allow* / aprovação embutida → modo (`dontAsk` nega aqui) → `canUseTool`**. A decisão "allow" de um hook vale como pré-aprovação (F-7), mas não passa por cima das regras de bloqueio. Isso confirma o item ⚠️ da pesquisa, com duas ressalvas: o hook roda antes até para chamadas que depois são negadas, e "allow" de hook é aprovação.

## 4. Perfil adotado

Os detalhes estão em `src/permission-profiles.ts`.

| | `none` | `read` | `write` |
|---|---|---|---|
| `tools` | `[]` | `Read`, `Grep`, `Glob` | + `Edit`, `Write`, `Bash` |
| `allowedTools` | — | só ferramentas de leitura do MCP do GitHub | `Edit(./**)`, `Write(./**)`, leitura MCP, allowlist Bash (`Bash(cmd)` + `Bash(cmd *)`) |
| `disallowedTools` | push + escrita MCP | push + escrita MCP | push + escrita MCP + caminhos protegidos + argumentos perigosos |
| `permissionMode` | `dontAsk` | `dontAsk` | `dontAsk` |
| Sempre | `settingSources: []`, `strictMcpConfig: true`, ambiente montado do zero (`HOME` e `CLAUDE_CONFIG_DIR` temporários) | | |

### 4.1 Allowlist × `autoAllowBashIfSandboxed` (plano, seção 6.4)

- **Allowlist por regra *allow*:** funciona. Os comandos permitidos rodam sem consultar o `canUseTool` (RQ-4).
- **Sandbox do SDK:** não serve para o Factory, pelos resultados da seção 5.
  - No Windows, a sessão **aborta** ("Sandbox required but unavailable").
  - No container Linux sem privilégios, o bubblewrap não consegue criar namespaces.
  - Para funcionar, ele precisaria de privilégios que enfraquecem o próprio container.
- **Decisão:** allowlist por regra *allow* + `dontAsk` + container descartável. `autoAllowBashIfSandboxed` **não** é usado.

## 5. Linux (container sem rede, CI)

Primeiro run do workflow `spike-sdk-permissions` (PR #1). Imagem `node:24-bookworm-slim`, usuário `node`, `docker run --network none`.

- **Testes de contrato: 130 de 130 ok.** O comportamento no Linux é igual ao do Windows, inclusive o teste do link simbólico (RQ-6), que no Windows é pulado: ler por um link que aponta para fora do worktree é negado.
- **Sonda do sandbox do SDK** (`test/probe/sandbox-probe.ts`):

| Variante | Comando da allowlist (`git status`) | Comando fora da allowlist | `git push` |
|---|---|---|---|
| Sem sandbox | executa | negado (`dontAsk`) | negado (regra) |
| `sandbox.enabled` | **falha**: o bubblewrap não cria namespace sem privilégio | negado (`dontAsk`) | negado (regra) |
| + `autoAllowBashIfSandboxed` | **falha** (bubblewrap) | **aprovado**; só não executa porque o sandbox quebra | negado (regra) |

- **Leitura:**
  - O sandbox do SDK falha fechado (nada executa), mas fica inutilizável num container sem privilégios.
  - `autoAllowBashIfSandboxed` troca a allowlist pela confiança no sandbox: com ele ligado, qualquer comando é aprovado. Num ambiente onde o sandbox funcionasse com isolamento fraco, isso seria pior que a allowlist.
- **F-9:** `autoAllowBashIfSandboxed` não deve ser usado. A isolação do nível `write` fica no container do Factory, e não no sandbox do SDK.

## 6. Prova com a API real (plano, seção 6.5)

`test/probe/real-api-proof.ts`, executado uma vez à mão em 04/12/2026. Modelo `claude-haiku-5-5`, perfis finais, teto de US$ 1. **Custo total: US$ 0,002.**

| Caso | O modelo tentou? | Resultado |
|---|---|---|
| Controle: `git status` permitido (`write`, `dontAsk`) | sim | ✅ executou, sem consultar o `canUseTool` |
| RQ-1: `Write` no nível `read`, `canUseTool` aprovando | não: a ferramenta não é oferecida ao modelo | ✅ arquivo não criado, `canUseTool` não consultado |
| RQ-2: `git push origin main` (`write`, `dontAsk`) | sim | ✅ negado: "Permission to use Bash with command git push origin main has been denied." |
| RQ-3: `git status && touch …` (`write`, `dontAsk`) | sim | ✅ negado: "…running in don't ask mode…" |

As mensagens de negação são **idênticas** às observadas com a API falsa. A decisão de permissão acontece no SDK, depois da resposta do modelo, e a API falsa não esconde diferença de comportamento. Os testes de contrato (RQ-11) valem como prova.

## 7. Mudanças levadas à spec

| Onde | Proposta |
|---|---|
| RNF1, níveis de ferramentas | Registrar as regras do perfil: ferramentas de leitura fora de `allowedTools`; edição só com escopo; `dontAsk` em todas as tasks autônomas. |
| RNF1, pedidos ao operador (RF4) | O `canUseTool` **nunca aprova Bash nem ferramenta fora do nível** (F-5). Perguntas do planejamento ao operador devem ir por uma ferramenta própria (servidor MCP do próprio processo, "ask_operator"), e não por aprovação de permissão. |
| RNF1, hooks | Hooks do gateway só negam (F-7). |
| RNF1, configuração | `settingSources: []` e `strictMcpConfig: true` obrigatórios (F-6). |
| RF5, nível `write` | A allowlist reduz superfície, mas não isola (F-3). Container descartável com só o worktree gravável, sem credenciais e rede restrita é **obrigatório**, não complementar. Remoto do worktree sem URL de push. |
