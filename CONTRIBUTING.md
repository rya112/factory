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

### Como a `main` é protegida

- A `main` só recebe mudanças por pull request: push direto, force push e exclusão da branch são bloqueados, para todos.
- O merge só é liberado com os checks do CI verdes (lint/typecheck/testes/build, compose + scan da imagem, testes de contrato do SDK, gitleaks, CodeQL e revisão de dependências) e com a branch atualizada em relação à `main` (botão **Update branch**). As conversas de revisão precisam estar resolvidas.
- O merge é sempre **squash**: o título do PR vira o commit na `main`, então escreva-o em inglês e no imperativo. A branch é apagada depois do merge.
- PRs de fork só rodam o CI depois que um mantenedor aprova a execução.
- O CI só aceita actions do GitHub, do Trivy e do gitleaks, sempre fixadas por SHA. Uma action nova precisa entrar nessa lista nas configurações do repositório. Renomear um job do CI exige atualizar também a lista de checks obrigatórios.

Ao contribuir, você concorda que sua contribuição seja licenciada sob a [licença MIT](LICENSE) e segue o [Código de Conduta](CODE_OF_CONDUCT.md).
