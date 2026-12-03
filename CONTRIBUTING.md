# Como contribuir

Obrigado pelo interesse! Este projeto é mantido por uma pessoa; contribuições são bem-vindas, com calma.

## Antes de começar

- Para mudanças grandes, abra uma issue primeiro e descreva o problema e a ideia.
- Leia o [`CLAUDE.md`](CLAUDE.md): mapa do código e **regras absolutas** (segurança, migrações, testes).

## Ambiente

- Node 24+ e Docker.
- `npm ci` instala tudo (workspaces `server` e `web`).
- Testes de banco: suba um Postgres 18 e defina `TEST_ADMIN_DATABASE_URL` (ex.: `postgres://user:senha@localhost:5432/postgres`). Os testes criam e apagam bancos `factory_test_*`.

## Pull requests

- Uma mudança por PR, com descrição do **porquê**.
- Testes para o comportamento novo, incluindo os casos negativos.
- `npm run lint && npm run typecheck && npm run build && npm test` passando.
- Commits em inglês, no imperativo ("Add X", "Fix Y").
- Nenhuma dependência nova sem justificativa.

Ao contribuir, você concorda que sua contribuição seja licenciada sob a [licença MIT](LICENSE) e segue o [Código de Conduta](CODE_OF_CONDUCT.md).
