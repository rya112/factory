# CLAUDE.md

Guia para agentes (e pessoas) que trabalham neste repositório.

## O que é

Factory: sistema que gerencia o ciclo de desenvolvimento de repositórios do GitHub com o Claude, com aprovação humana. Operador único (`FACTORY_OWNER`). Docs em português; código, nomes e commits em inglês.

## Mapa

```
server/                 API (Fastify) + worker (pg-boss) + migrações. TypeScript rodado direto pelo Node 24 (type stripping), sem build.
  src/main.ts           entrada do app (API + interface)
  src/worker.ts         entrada do worker (jobs)
  src/config/           configuração por variáveis de ambiente, validada (falha fechado)
  src/http/app.ts       buildApp(): monta o app; usado por main.ts e pelos testes (app.inject)
  src/http/security/    request-guard (Host, credencial na query, Origin/CSRF, fechado por padrão; sessão válida abre só o passo 4) e cabeçalhos/CSP
  src/http/auth/        login pela GitHub App (state + PKCE, só FACTORY_OWNER, id fixado), sessão no Postgres (só o hash), limite de login
  src/http/routes/      rotas
  src/agent/            ÚNICO lugar com IA: AgentGateway, catálogo de tasks, motor do SDK, mascaramento
    gateway.ts          gateway.run({ task, data }): catálogo → prompt → orçamento → motor → validação → registro
    catalog/            tasks (index.ts) e prompts versionados (<id>/vN.md); `prompt` deixa duas tasks usarem o mesmo (plan e plan_large)
    engine/sdk-engine.ts buildSdkOptions() + o único query() do SDK; a ferramenta ask_operator (MCP em processo, só em task com `askOperator`)
    permissions.ts      perfis none/read/write (regras do spike, decisões 33–36)
    pg-ledger.ts        registro no Postgres: reserva de orçamento (budget.ts), agent_runs, auditoria (audit.ts), transcrições
    runtime.ts          createGateway(): o gateway de produção, criado no worker
  src/github/           ÚNICO lugar que fala com a API do GitHub
    client.ts           GitHubClient: lista FECHADA de operações (OPERATIONS), ETag, cota e retentativa
    app-auth.ts         JWT da App e tokens de instalação (pedidos só com as permissões necessárias)
    user-auth.ts        login do operador: troca do código e GET /user (lista fechada própria); token do usuário descartado
    operator-permission.ts  permissão real do operador por repositório (worker grava; API lê; velha = read)
    repos.ts / sync.ts  descoberta, cadastro (com checagem da proteção da branch padrão) e polling
    webhook.ts          webhook opcional: HMAC, só metadados gravados; o worker transforma entregas em polling/descoberta
    reconcile.ts        reconciliação de hora em hora (GraphQL de leitura) e reserva de cota de 10%
    labels.ts           rótulos factory:* (criados se faltarem; existentes nunca alterados)
    checkout.ts         checkout raso e somente leitura da branch padrão (git), lido pela triagem e pelo plano; trava entre processos pelo Postgres
  src/workflow/         regras do fluxo da issue; sem Fastify nem SDK
    states.ts / transition.ts  estados e transição segura (relê no GitHub, confere o corpo, só então escreve); também grava a faixa factory:pN
    triage.ts           triagem: dados com limites, task `triage` no checkout, resultado, gatilhos automáticos
    comment.ts          monta e saneia todo texto publicado (o modelo nunca escreve o comentário)
    sensitivity.ts      regras determinísticas de sensibilidade (só humano desmarca)
    gate.ts             portão 1: ready, needs-info, reject, unmark-sensitive
    plan.ts             execução do plano: reserva com lease, task plan/plan_large no checkout, perguntas, rodadas de revisão, falhas, candidatos do job, `plans list`
    plan-document.ts    monta e saneia o documento do plano a partir dos campos do modelo (fechado em falha)
    questions.ts        perguntas ao operador (ask_operator): registro, resposta, lembrete 24 h, expiração 48 h -> needs_info
    plan-publish.ts     ÚNICO lugar que escreve o plano no GitHub (branch, arquivo, PR, nova versão no mesmo PR só sobre o último blob do Factory); recusa sem ruleset de PR
    plan-gate.ts        portão 2: merge do FACTORY_OWNER, só com o arquivo do plano -> plan_approved; fechado sem merge -> ready; PR aberto: arquivos e commits alheios, *changes requested* de revisor confiável -> rodada (até 3)
    priority.ts         priorização diária por código (sem IA): pontuação com motivo por critério, faixas P0–P3, bloqueios, parada
  src/cli/              linha de comando até existir a interface: repos.ts, issues.ts (triagem e portões 1 e 2), plans.ts (plano e perguntas), triage-smoke.ts, plan-smoke.ts
  src/db/               pool (com a barreira de testes), migrador, CLI de migração, migrations/NNNN_nome.sql
  src/jobs/             handlers de jobs da fila (heartbeat, execuções presas, retenção, GitHub, triagem, priorização, plano e perguntas, portão 2)
  src/log/              opções de log (redação de segredos)
  test/                 node:test; test/support/test-db.ts cria bancos temporários factory_test_*
  test/agent/contract/  testes de contrato do SDK (*.contract.ts; `npm run test:contract`, no CI sem rede)
web/                    SPA React + Vite + Tailwind; tema por variáveis CSS (src/theme/tokens.css)
spikes/sdk-permissions/ registro histórico do spike de permissões (RESULTS.md); o código foi para server/src/agent/
```

## Regras absolutas

1. **Nenhuma chamada de IA fora de `server/src/agent/`**: tudo passa por `AgentGateway.run()` com uma task do catálogo. Só `engine/sdk-engine.ts` importa valores do SDK; `ANTHROPIC_API_KEY` só é lida em `agent/config.ts`. O teste `test/guardrail/ai-calls.test.ts` falha se isso mudar.
2. **Toda rota é privada.** Rota pública exige `config: { public: true }` **e** entrada em `PUBLIC_ROUTES` (`src/http/app.ts`). Rota privada só passa com sessão válida do `FACTORY_OWNER`; ação em repositório confere também a permissão real dele (`operatorRole`). O processo `app` nunca lê a chave privada da App.
3. **Nunca afrouxe o request-guard** (allowlist de Host e Origin, Origin obrigatória em método que altera, sem credencial na query; a única exceção é `POST /webhooks/github`, autenticada por HMAC, e `buildApp` recusa `signedWebhook` em qualquer outra rota) nem a CSP (sem `unsafe-inline`/`unsafe-eval`; nada de `style=` inline nos componentes).
4. **Migrações:** só arquivos novos `NNNN_nome.sql`; **nunca edite** uma migração já publicada (o checksum acusa). Aplicadas só por `npm run migrate`.
5. **GitHub só pelo `GitHubClient`**, e só com as operações de `OPERATIONS`. Operação nova = entrada nova na lista, com teste; nunca uma função genérica de requisição. GraphQL só com as consultas fixas de leitura do cliente (nada de `mutation`). Nenhuma operação de merge, nem de push ou escrita na branch padrão. Escrita só em comentários e rótulos `factory:*` de issues, e só pela transição segura (`src/workflow/transition.ts`); e no plano: branch `factory/plan-<N>-<slug>`, arquivo `docs/plans/<N>-<slug>.md` nela e o PR dela para a branch padrão, só por `src/workflow/plan-publish.ts` e só em repositório cuja branch padrão exige PR (ruleset). O guardrail mapeia cada operação de escrita ao único arquivo que pode chamá-la. Nada apaga branch nem faz merge: o portão 2 é o merge humano do PR do plano. Tokens de instalação são pedidos com as permissões mínimas do uso; os de escrita e o do checkout, restritos ao repositório. O único outro canal é o `git` de `github/checkout.ts` (só leitura, token só pelo ambiente, sem hooks, symlinks como arquivo); o guardrail falha se outro arquivo iniciar processos. O guardrail falha se `api.github.com` aparecer fora de `server/src/github/`. O login do operador usa só `github/user-auth.ts` (lista fechada: autorizar, trocar o código, ler o usuário); o token do usuário nunca é guardado.
6. **Auditoria é só de inserção:** `audit_events` só recebe `INSERT` (use `recordAudit`); o banco recusa `UPDATE`, `TRUNCATE` e `DELETE` fora do job de retenção. Não remova o trigger.
7. **Testes nunca tocam dados reais:** use `createTestDb()`; a barreira em `db/pool.ts` recusa outro banco com `NODE_ENV=test`. Não a contorne.
8. **Configuração nova** entra em `src/config/config.ts` (validada, mensagem sem o valor) e em `.env.example`. Exceções: configuração da IA fica em `src/agent/config.ts` (regra 1) e a da GitHub App e do checkout em `src/github/config.ts` (chave privada só por arquivo), com as mesmas exigências.
9. **Segredos nunca em log**, URL ou mensagem de erro. Campos sensíveis novos entram em `REDACT_PATHS`.
10. **Dependência nova** só com justificativa no PR; versões exatas.
11. Cores da interface só pelos tokens de `tokens.css`; textos da interface em inglês.
12. **Texto publicado no GitHub é sempre montado pelo Factory** a partir de campos curtos e saneados; nunca publique o texto livre do modelo. Rótulo aplicado por terceiros no GitHub nunca vale como decisão humana (ex.: `factory:ready` não é o portão 1).

## Receita de feature

1. Plano curto (o que muda, testes, riscos).
2. Migração nova, se houver dado novo.
3. Lógica em módulo próprio, sem depender do Fastify quando possível.
4. Rota em `src/http/routes/`, registrada em `buildApp`, com JSON Schema de entrada.
5. Testes: caminho feliz **e** os negativos (sem autenticação, Origin errada, entrada inválida).
6. `npm run lint && npm run typecheck && npm run build && npm test`.

## Receita de task de IA

1. Pasta `server/src/agent/catalog/<id>/` com `v1.md`; os dados entram como `{{variavel}}` (viram referência ao bloco `<data>`, nunca o dado em si).
2. Entrada em `TASKS` (`catalog/index.ts`): descrição, versão do prompt, variáveis, modelo, nível (`none`/`read`; `write` é recusado até existir o executor em container), teto em US$, turnos e JSON Schema fechado da saída.
3. Chamar `gateway.run({ task: '<id>', data })` a partir de um job do worker; tratar cada `status` (o gateway não lança por falha do modelo).
4. Testes: `catalog.test.ts` já valida a entrada; acrescente o caso da task com `FakeEngine`.
5. Mudou prompt? Novo arquivo `vN+1.md` e `promptVersion` novo; nunca edite a versão publicada.
6. Mudou `buildSdkOptions` ou `permissions.ts`? Atualize o snapshot (`FACTORY_UPDATE_SNAPSHOT=1`) e rode `npm run test:contract`; explique a mudança no PR.

## Comandos

| Comando | O quê |
|---|---|
| `npm test` | testes do servidor; com `TEST_ADMIN_DATABASE_URL` roda também os de banco |
| `npm run test:contract` | testes de contrato do SDK (~13 min, sem API real) |
| `npm run agent:smoke` | task `diagnostic` contra a API real (precisa de `ANTHROPIC_API_KEY`; teto US$ 0,10) |
| `npm run github:smoke [-- owner/name]` | lê a App real (instalações, um repositório, ETag/304); precisa de `GITHUB_APP_ID` e da chave |
| `npm run repos -- list \| discover \| enable owner/name \| disable owner/name \| set owner/name auto-reorder on\|off \| set owner/name plan-language en\|pt-BR` | cadastro de repositórios |
| `npm run issues -- list \| triage \| triage-backlog \| ready [--no-plan] \| needs-info \| reject \| unmark-sensitive` | triagem e portão 1 (`ready` pede o plano) |
| `npm run plans -- list [owner/name] \| show owner/name#N \| start owner/name#N \| questions [owner/name] \| answer <id> "texto" \| abandon owner/name#N` | planos em andamento (o que esperam), rodar agora, perguntas da IA e respostas, desistir |
| `npm run issues -- prioritize owner/name [--confirm] \| queue owner/name` | priorização (fila com o motivo de cada critério) |
| `npm run issues -- plan-approve owner/name#N` | portão 2 pelo operador: aceita merge feito por outra pessoa ou retoma um plano parado |
| `npm run triage:smoke -- owner/name#N [--runs 2]` | triagem real sem publicar nada (custo e cache); precisa da App e da chave da Anthropic |
| `npm run plan:smoke -- owner/name#N` | plano real sem publicar nada (documento ou perguntas, custo); teto US$ 2 ou 5 |
| `npm run lint` / `npm run format` | Biome |
| `npm run typecheck` | `tsc` em server e web |
| `npm run build` | build da interface (`web/dist`) |
| `npm run migrate` | aplica migrações (backup antes, fora de teste) |
| `docker compose up -d` | sobe tudo |
