# Factory

Sistema baseado no Claude que gerencia o ciclo de desenvolvimento de software de um ou mais repositórios do GitHub — **triagem → planejamento → desenvolvimento → testes → revisão** — com aprovação humana nos pontos de risco, rodando em Docker e com interface web própria.

> **Status:** em construção. Já funcionam: a base (servidor, banco, fila, CI), o ponto único de uso do Claude (com limite de gasto e auditoria) e a leitura dos repositórios do GitHub. Também a triagem (portão 1), a priorização diária e o plano escrito pela IA (portão 2). A interface chega nas próximas etapas.

## Como rodar

### O que você precisa

- [Docker Desktop](https://www.docker.com/products/docker-desktop/) (Windows/macOS) ou Docker Engine com o plugin Compose (Linux), **ligado**.
- Git, para baixar o projeto.

### Passo a passo

1. Baixe o projeto e entre na pasta:
   ```bash
   git clone https://github.com/rya112/factory.git
   cd factory
   ```
2. Crie o arquivo de configuração a partir do exemplo:
   ```bash
   cp .env.example .env
   ```
3. Abra o `.env` num editor e preencha:
   - `POSTGRES_PASSWORD`: uma senha longa qualquer para o banco;
   - `SESSION_SECRET`: um texto aleatório com **pelo menos 32 caracteres**;
   - `FACTORY_OWNER`: o seu usuário do GitHub.

   Para gerar valores aleatórios, se tiver Node instalado:
   ```bash
   node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"
   ```
4. Suba tudo:
   ```bash
   docker compose up -d
   ```
   Na primeira vez demora alguns minutos (o Docker monta a imagem).
5. Abra **http://localhost:8080** no navegador.

Para parar: `docker compose down`. Os dados ficam guardados; para apagar **tudo**, inclusive o banco: `docker compose down -v`.

### Conectar o Claude (opcional)

Sem chave, o Factory funciona, mas recusa toda tarefa de IA. Para ligar, coloque no `.env` a sua chave da [Anthropic Console](https://console.anthropic.com/) em `ANTHROPIC_API_KEY`. Só o container `worker` recebe a chave. Os limites de gasto (US$ 20 por repositório por dia, US$ 300 por mês) podem ser mudados no `.env`.

### Conectar o GitHub

O Factory usa uma **GitHub App** própria (sua), nunca um token pessoal. Ela lê o repositório e só **escreve** rótulos `factory:*` e comentários nas issues e, para os planos, uma branch `factory/plan-*` com o arquivo `docs/plans/<N>-<slug>.md` e o PR dela. Nunca escreve código nem na branch padrão, e nunca faz merge: aprovar o plano é fazer o merge do PR (portão 2), sempre por uma pessoa.

1. Abra **https://github.com/settings/apps/new** e preencha:
   - **GitHub App name:** um nome único, ex.: `factory-seu-usuario`;
   - **Homepage URL:** `http://localhost:8080`;
   - **Webhook:** desmarque **Active** (o Factory busca as novidades sozinho a cada 2 minutos);
   - **Repository permissions**: `Issues`, `Contents` e `Pull requests` **Read and write**; `Checks` e `Metadata` **Read-only**. Nenhuma outra permissão (em especial, nunca `Workflows` nem `Administration`). A escrita em `Contents` e `Pull requests` só é pedida para o plano, com token restrito ao repositório;
   - **Where can this GitHub App be installed?** `Only on this account`.
2. Clique em **Create GitHub App**. Anote o **App ID** que aparece no topo.
3. Na mesma página, em **Private keys**, clique em **Generate a private key**. O navegador baixa um arquivo `.pem`.
4. Na pasta do Factory, guarde a chave em `secrets/github-app.pem` (a pasta `secrets/` nunca vai para o Git):
   ```bash
   mkdir -p secrets
   mv ~/Downloads/*.private-key.pem secrets/github-app.pem
   ```
   No Linux, deixe o arquivo legível só para o usuário do container: `sudo chown 1000 secrets/github-app.pem && chmod 400 secrets/github-app.pem`.
5. No `.env`:
   ```
   GITHUB_APP_ID=123456
   GITHUB_APP_PRIVATE_KEY_FILE=/run/factory-secrets/github-app.pem
   ```
6. Instale a App: na página da App, **Install App** → sua conta → **Only select repositories** → escolha os repositórios.
7. **Proteja a branch padrão** de cada repositório: em **Settings → Rules → Rulesets**, crie uma regra para a branch padrão com **Require a pull request before merging**, **sem** a App na lista de bypass. Sem isso, o Factory sincroniza e faz a triagem, mas **recusa escrever planos** nesse repositório (e registra a recusa na auditoria).
8. Suba de novo (`docker compose up -d`) e ligue cada repositório:
   ```bash
   docker compose run --rm worker node server/src/cli/repos.ts list
   docker compose run --rm worker node server/src/cli/repos.ts enable seu-usuario/seu-repositorio
   ```
   Para parar de sincronizar um repositório: `... repos.ts disable seu-usuario/seu-repositorio`.

   Ao ligar, o Factory cria no repositório os rótulos que usa (`factory:triaged`, `factory:needs-info`, `factory:ready`, `factory:planning`, `factory:plan-review`, `factory:plan-approved`, `factory:rejected`, `factory:sensitive`, `factory:p0` a `factory:p3`). Rótulo que já existe não é alterado.

> **App criada antes, com menos permissões?** Na página da App, em **Permissions & events**, deixe `Issues`, `Contents` e `Pull requests` em **Read and write** e salve. Depois aceite a mudança em **Settings → Applications → Installed GitHub Apps → (a App) → Review request**. Até aceitar, o Factory continua sincronizando e avisa que não conseguiu criar os rótulos; ele tenta de novo a cada hora.

Além do polling a cada 2 minutos, o Factory faz uma **reconciliação de hora em hora**: confere as issues e PRs abertos e corrige o que escapou (issue fechada, apagada ou transferida). Quando a cota da API de uma instalação fica abaixo de 10%, a reconciliação espera; o polling continua, porque resposta sem mudança não gasta cota.

#### Webhook (opcional)

Só vale a pena se o GitHub conseguir chegar ao Factory por um endereço **HTTPS público** (por exemplo, um túnel). Com o Factory só em `localhost`, deixe desligado: o polling já basta, o webhook só faz as novidades chegarem antes.

1. Gere um segredo (mínimo de 20 caracteres) e coloque no `.env`:
   ```
   GITHUB_WEBHOOK_SECRET=...
   ```
   Para gerar: `node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"`.
2. Acrescente o endereço público em `ALLOWED_HOSTS` (ex.: `localhost:8080,factory.seu-dominio.com`). `ALLOWED_ORIGINS` não muda: o GitHub não envia Origin.
3. Na página da App, em **Webhook**: marque **Active**, **Webhook URL** = `https://factory.seu-dominio.com/webhooks/github`, **Secret** = o mesmo valor do passo 1. Em **Subscribe to events**, marque `Issues`, `Issue comment`, `Label`, `Milestone`, `Pull request`, `Pull request review` e `Repository`.
4. `docker compose up -d`. Em **Advanced → Recent Deliveries**, na página da App, as entregas devem aparecer com resposta `202`.

O Factory confere a assinatura (`X-Hub-Signature-256`) antes de gravar qualquer coisa, ignora entregas repetidas e guarda só o tipo do evento e os ids, nunca o conteúdo.

### Entrar na interface

A interface fica atrás de login com a sua conta do GitHub, pela mesma GitHub App. Só entra a conta do `FACTORY_OWNER`; qualquer outra recebe 403, mesmo com acesso aos repositórios.

1. Na página da App (**https://github.com/settings/apps** → a App → **General**):
   - em **Callback URL**, coloque `http://localhost:8080/auth/callback` (o endereço da interface + `/auth/callback`);
   - deixe **Expire user authorization tokens** marcado e **Request user authorization (OAuth) during installation** desmarcado;
   - anote o **Client ID** (começa com `Iv`);
   - em **Client secrets**, clique em **Generate a new client secret** e copie o valor (ele só aparece uma vez).
2. Guarde o segredo em `secrets-login/client-secret` (pasta fora do Git, que só o container `app` lê; a chave privada da App continua só no `worker`):
   ```bash
   mkdir -p secrets-login
   printf '%s' 'o-segredo-copiado' > secrets-login/client-secret
   ```
   No Linux: `sudo chown 1000 secrets-login/client-secret && chmod 400 secrets-login/client-secret`.
3. No `.env`:
   ```
   GITHUB_APP_CLIENT_ID=Iv23li...
   GITHUB_APP_CLIENT_SECRET_FILE=/run/factory-login/client-secret
   PUBLIC_URL=http://localhost:8080
   ```
   `PUBLIC_URL` tem de ser um dos `ALLOWED_ORIGINS`.
4. `docker compose up -d`, abra `http://localhost:8080` e clique em **Sign in with GitHub**. Na primeira vez, o GitHub pede para autorizar a App.

Sem essas variáveis, ninguém entra e a interface só mostra a tela de login (a linha de comando continua funcionando).

- A sessão dura até 12 horas sem uso, no máximo 7 dias. **Sign out** encerra na hora.
- No primeiro login, o Factory guarda o **id** numérico da sua conta. Se outra pessoa um dia usar o mesmo nome de usuário (conta renomeada ou apagada), não entra.
- 5 logins errados em 15 minutos do mesmo endereço bloqueiam novas tentativas por 15 minutos (429).
- O que você pode fazer em cada repositório segue a sua permissão **real** nele, lida a cada 5 minutos: com `read` você só vê; com `triage` ou `write`, decide o portão 1 e responde perguntas; com `maintain` ou `admin`, muda as configurações.

### Triagem e portão 1

Com a GitHub App **e** a chave da Anthropic configuradas, o worker faz a triagem das issues novas, a cada minuto. Para cada uma:

- confere se ela tem o que o tipo pede (passos para reproduzir, critérios de aceite...), procura duplicatas e lê o código da branch padrão, só leitura;
- se faltar algo, publica perguntas e marca `factory:needs-info`; quando o autor responde, a triagem roda de novo (no máximo 3 vezes sozinha);
- senão, marca `factory:triaged` e espera você;
- marca `factory:sensitive` quando a mudança é sensível (segurança, CI, infraestrutura, migrações, dependências...). Só você desmarca.

O comentário publicado é **montado pelo Factory** a partir de perguntas curtas, sem links, menções nem HTML, e avisa que foi gerado por IA. Cada triagem custa no máximo US$ 0,40.

**Issues anteriores** ao `enable` não são triadas sozinhas (para não gastar com o backlog inteiro). Escolha quantas:
```bash
docker compose run --rm worker node server/src/cli/issues.ts triage-backlog seu-usuario/seu-repositorio --limit 10
```

**Portão 1** (até existir a interface):
```bash
docker compose run --rm worker node server/src/cli/issues.ts list seu-usuario/seu-repositorio
docker compose run --rm worker node server/src/cli/issues.ts ready seu-usuario/seu-repositorio#12
docker compose run --rm worker node server/src/cli/issues.ts needs-info seu-usuario/seu-repositorio#12 "Qual versão você usa?"
docker compose run --rm worker node server/src/cli/issues.ts reject seu-usuario/seu-repositorio#12
docker compose run --rm worker node server/src/cli/issues.ts unmark-sensitive seu-usuario/seu-repositorio#12
```
`reject` marca `factory:rejected` e **não fecha** a issue. Para ver o que a triagem faria sem publicar nada, acrescente `--dry-run` a `triage`.

Se alguém mudar os rótulos `factory:*` direto no GitHub, o Factory segue o GitHub, com exceções: `factory:ready` colocado por outra pessoa não vale como portão 1, os rótulos de plano (`factory:planning`, `factory:plan-review`, `factory:plan-approved`) nunca são seguidos, e uma issue que já tem plano só sai do fluxo do plano por `factory:rejected`.

### Plano e portão 2

Quando você marca uma issue como `ready` (portão 1), o worker escreve o **plano** dela com a IA, em até um minuto (uma issue por repositório por vez, na ordem da priorização). Para marcar sem pedir o plano, use `ready ... --no-plan`; para pedir depois, `plans start`.

A IA lê a issue, os comentários, a triagem e o código da branch padrão (só leitura) e devolve campos curtos: requisitos, alternativas, riscos, segurança, testes, critérios de aceite, rollback e, se ajudar, um diagrama. O **documento é montado pelo Factory** a partir desses campos, sem links, menções nem HTML, e avisa que foi gerado por IA. Se algum campo obrigatório faltar ou não passar na limpeza, nada é publicado. Cada plano custa no máximo US$ 2 (US$ 5 com o modelo maior, usado para esforço G ou issue sensível).

**Perguntas.** Se faltar uma decisão que só você pode tomar, a IA pergunta (até 3 perguntas por rodada, 3 rodadas por plano). A issue fica em `factory:planning`, um comentário na issue mostra as perguntas (limpas, sem links nem menções), e você responde pelo Factory:
```bash
docker compose run --rm worker node server/src/cli/plans.ts questions
docker compose run --rm worker node server/src/cli/plans.ts answer 7 "Só as colunas visíveis."
```
Respondidas todas as perguntas da rodada, o plano continua sozinho no minuto seguinte, já com as respostas. Depois de 24 horas sem resposta, o worker registra um lembrete; depois de 48 horas, as perguntas expiram, a issue vai para `factory:needs-info` com um comentário e o plano é encerrado. Para desistir antes: `plans abandon seu-usuario/seu-repositorio#N` (a issue volta para `ready`).

**Falhas.** Se a execução falhar (erro do modelo, saída inválida, documento recusado), nada é publicado, a issue continua em `ready` e o worker tenta de novo depois de uma hora, no máximo 3 vezes; depois disso, só com `plans start`. Se a IA disser que não dá para planejar, ela não tenta de novo sozinha.

**Idioma.** O plano sai em inglês; para português:
```bash
docker compose run --rm worker node server/src/cli/repos.ts set seu-usuario/seu-repositorio plan-language pt-BR
```

Para ver o plano que a IA escreveria para uma issue, **sem publicar nada** (só a execução e o custo ficam registrados):
```bash
docker compose run --rm worker node server/src/cli/plan-smoke.ts seu-usuario/seu-repositorio#N
```

Com o plano pronto, o Factory cria a branch `factory/plan-<N>-<slug>` a partir da branch padrão, grava nela o arquivo `docs/plans/<N>-<slug>.md` e abre um PR para a branch padrão. A issue passa por `factory:planning` e, com o PR aberto, por `factory:plan-review`; um comentário na issue aponta o PR.

- **Aprovar** o plano é fazer o **merge** do PR (portão 2). O Factory nunca faz merge; ele percebe o merge em até 5 minutos, marca `factory:plan-approved` e guarda o commit do merge e o plano como foi aprovado (edições no arquivo do plano feitas no PR valem).
- Só vale como aprovação o merge feito pelo `FACTORY_OWNER`. Se outra pessoa fizer o merge, o plano fica esperando você: confira e confirme com `issues plan-approve seu-usuario/seu-repositorio#N`.
- **Pedir mudanças** é revisar o PR com **Request changes**. Em até 5 minutos o Factory percebe, roda a IA de novo com o plano atual, o texto da revisão e os comentários de linha, e grava a nova versão **no mesmo PR**; um comentário na issue diz a rodada ("round 1 of 3"). São no máximo **3 rodadas**; depois disso, quem continua é você: edite o plano no PR e faça o merge, ou feche o PR.
- Só contam revisões de quem tem acesso ao repositório (dono, membro ou colaborador), feitas sobre a última versão do Factory. Revisões de bots, de outras pessoas ou de versões antigas são ignoradas (e registradas). O texto das revisões nunca é publicado de volta.
- Pode editar o plano direto no PR: o merge aprova o plano como ficou. Mas, depois de uma edição sua, o Factory não sobrescreve o arquivo: um *Request changes* seguinte deixa o plano esperando você.
- Um PR de plano que mude **qualquer outro arquivo** além do plano nunca é aprovado, nem com `plan-approve`: alguém pôs código na branch do plano. O Factory avisa já com o PR aberto, antes do merge.
- Se o portão falhar 5 vezes seguidas no mesmo plano (GitHub fora do ar, rótulos mexidos), ele para de tentar e o plano espera você; `plan-approve` tenta de novo.
- **Descartar** é fechar o PR sem merge: a issue volta para `factory:ready`, e um novo plano usa outra branch (`...-v2`).

Para ver os planos em andamento, o que cada um espera e o comando que o destrava:
```bash
docker compose run --rm worker node server/src/cli/plans.ts list
docker compose run --rm worker node server/src/cli/plans.ts show seu-usuario/seu-repositorio#N
```
Os que dependem de você aparecem primeiro, marcados `NEEDS YOU`.
- O Factory só escreve planos em repositório cuja branch padrão exige PR (passo 7 de "Conectar o GitHub"); sem isso, recusa e registra a recusa.


### Priorização diária

Todo dia, a partir das **06:00** no fuso do `.env` (`TZ`), o worker ordena as issues abertas de cada repositório ligado (menos as rejeitadas). Não usa IA: a pontuação vai de 0 a 100 e é a soma de cinco critérios, cada um com o motivo gravado:

| Critério | Pontos | De onde vem |
|---|---|---|
| Severidade / tipo | até 30 | rótulos, issue type e a triagem (bug crítico 30, segurança 30, feature 12...) |
| Impacto | até 25 | reações e comentários |
| Idade | até 15 | dias aberta (15 a partir de 180 dias) |
| Risco | até 15 | sensibilidade e áreas do código |
| Esforço (inverso) | até 15 | estimativa da triagem (P 15, M 9, G 3; sem triagem, 8) |

A **primeira** priorização de cada repositório é só uma sugestão: ela rotularia quase todas as issues abertas de uma vez. Confira a fila com `queue` e aplique com `prioritize ... --confirm`; daí em diante, a execução diária aplica sozinha.

A faixa vira rótulo no GitHub, **só quando muda**: `factory:p0` (80 ou mais), `factory:p1` (60+), `factory:p2` (35+) e `factory:p3`. Issues **bloqueadas** (por dependência nativa aberta, ou com sub-issues abertas) ficam fora da ordem e mantêm o rótulo que tinham. A priorização nunca muda o estado de uma issue.

Uma issue parada há mais tempo que o limite da faixa (P0 2 dias, P1 7, P2 30, P3 90) gera um alerta no log do worker.

```bash
docker compose run --rm worker node server/src/cli/issues.ts prioritize seu-usuario/seu-repositorio   # agora, fora do horário
docker compose run --rm worker node server/src/cli/issues.ts queue seu-usuario/seu-repositorio        # a fila, com o motivo de cada critério
```

Para só **sugerir** a ordem, sem mexer nos rótulos, desligue a reordenação automática; depois, aplique quando quiser com `--confirm`:
```bash
docker compose run --rm worker node server/src/cli/repos.ts set seu-usuario/seu-repositorio auto-reorder off
docker compose run --rm worker node server/src/cli/issues.ts prioritize seu-usuario/seu-repositorio --confirm
```

### Problemas comuns

| Sintoma | Causa provável | O que fazer |
|---|---|---|
| `set POSTGRES_PASSWORD in .env` | `.env` faltando ou incompleto | Refaça os passos 2 e 3 |
| `app` reinicia sem parar; `docker compose logs app` mostra `Invalid configuration` | Algum valor do `.env` é inválido | A mensagem diz qual variável e qual regra; corrija e rode `docker compose up -d` de novo |
| O navegador mostra `host_not_allowed` | Você abriu por outro endereço (ex.: `127.0.0.1`) | Use `http://localhost:8080`, ou acrescente o endereço em `ALLOWED_HOSTS` e `ALLOWED_ORIGINS` |
| Porta 8080 ocupada | Outro programa usa a porta | Troque `FACTORY_PORT` e ajuste `ALLOWED_HOSTS`/`ALLOWED_ORIGINS` para a nova porta |
| `pending migrations` nos logs | O banco está numa versão anterior | `docker compose run --rm migrate` (faz backup antes) |
| `Cannot connect to the Docker daemon` | Docker desligado | Abra o Docker Desktop e espere ficar verde |
| `GITHUB_APP_PRIVATE_KEY_FILE cannot be read` | Chave fora de `secrets/` ou sem permissão de leitura | Confira o passo 4 de "Conectar o GitHub" |
| `repos: ... is not reachable by the GitHub App` | A App não está instalada nesse repositório | Passo 6: inclua o repositório na instalação |
| `WARNING: the default branch ... does not require pull requests` | Branch padrão sem regra de PR | Passo 7 |
| Entregas do webhook com `401 invalid_signature` | Segredo diferente na App e no `.env` | Use o mesmo valor nos dois e rode `docker compose up -d` |
| Entregas do webhook com `421` | Endereço público fora de `ALLOWED_HOSTS` | Passo 2 de "Webhook" |
| `github reconcile deferred` nos logs | Cota da API da instalação abaixo de 10% | Nada: a reconciliação volta sozinha quando a cota renova (no máximo 1 hora) |
| `Resource not accessible by integration` nos logs | Falta uma permissão da App | Confira o passo 1; depois de mudar permissões, aceite a atualização em **Settings → Applications** |

## Desenvolvimento

Requer Node 24+. Veja [`CONTRIBUTING.md`](CONTRIBUTING.md) e [`CLAUDE.md`](CLAUDE.md).

```bash
npm ci
npm run lint && npm run typecheck && npm run build && npm test
```

## Segurança

Para reportar uma vulnerabilidade, veja [`SECURITY.md`](SECURITY.md).

## Licença

[MIT](LICENSE)
