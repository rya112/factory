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
  src/http/security/    request-guard (Host, credencial na query, Origin/CSRF, fechado por padrão) e cabeçalhos/CSP
  src/http/routes/      rotas
  src/db/               pool (com a barreira de testes), migrador, CLI de migração, migrations/NNNN_nome.sql
  src/jobs/             handlers de jobs da fila
  src/log/              opções de log (redação de segredos)
  test/                 node:test; test/support/test-db.ts cria bancos temporários factory_test_*
web/                    SPA React + Vite + Tailwind; tema por variáveis CSS (src/theme/tokens.css)
spikes/sdk-permissions/ prova das regras de permissão do Claude Agent SDK (RESULTS.md); entra no código na etapa do gateway
```

## Regras absolutas

1. **Nenhuma chamada de IA fora de `server/src/agent/`** (o futuro `AgentGateway`). O teste `test/guardrail/ai-calls.test.ts` falha se isso acontecer.
2. **Toda rota é privada.** Rota pública exige `config: { public: true }` **e** entrada em `PUBLIC_ROUTES` (`src/http/app.ts`).
3. **Nunca afrouxe o request-guard** (allowlist de Host e Origin, Origin obrigatória em método que altera, sem credencial na query) nem a CSP (sem `unsafe-inline`/`unsafe-eval`; nada de `style=` inline nos componentes).
4. **Migrações:** só arquivos novos `NNNN_nome.sql`; **nunca edite** uma migração já publicada (o checksum acusa). Aplicadas só por `npm run migrate`.
5. **Testes nunca tocam dados reais:** use `createTestDb()`; a barreira em `db/pool.ts` recusa outro banco com `NODE_ENV=test`. Não a contorne.
6. **Configuração nova** entra em `src/config/config.ts` (validada, mensagem sem o valor) e em `.env.example`.
7. **Segredos nunca em log**, URL ou mensagem de erro. Campos sensíveis novos entram em `REDACT_PATHS`.
8. **Dependência nova** só com justificativa no PR; versões exatas.
9. Cores da interface só pelos tokens de `tokens.css`; textos da interface em inglês.

## Receita de feature

1. Plano curto (o que muda, testes, riscos).
2. Migração nova, se houver dado novo.
3. Lógica em módulo próprio, sem depender do Fastify quando possível.
4. Rota em `src/http/routes/`, registrada em `buildApp`, com JSON Schema de entrada.
5. Testes: caminho feliz **e** os negativos (sem autenticação, Origin errada, entrada inválida).
6. `npm run lint && npm run typecheck && npm run build && npm test`.

## Comandos

| Comando | O quê |
|---|---|
| `npm test` | testes do servidor; com `TEST_ADMIN_DATABASE_URL` roda também os de banco |
| `npm run lint` / `npm run format` | Biome |
| `npm run typecheck` | `tsc` em server e web |
| `npm run build` | build da interface (`web/dist`) |
| `npm run migrate` | aplica migrações (backup antes, fora de teste) |
| `docker compose up -d` | sobe tudo |
