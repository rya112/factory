# Factory

Sistema baseado no Claude que gerencia o ciclo de desenvolvimento de software de um ou mais repositórios do GitHub — **triagem → planejamento → desenvolvimento → testes → revisão** — com aprovação humana nos pontos de risco, rodando em Docker e com interface web própria.

> **Status:** base do projeto pronta (servidor, banco, fila, interface vazia, CI). As funcionalidades chegam nas próximas etapas: o sistema ainda **não** se conecta ao GitHub nem usa o Claude.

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

### Problemas comuns

| Sintoma | Causa provável | O que fazer |
|---|---|---|
| `set POSTGRES_PASSWORD in .env` | `.env` faltando ou incompleto | Refaça os passos 2 e 3 |
| `app` reinicia sem parar; `docker compose logs app` mostra `Invalid configuration` | Algum valor do `.env` é inválido | A mensagem diz qual variável e qual regra; corrija e rode `docker compose up -d` de novo |
| O navegador mostra `host_not_allowed` | Você abriu por outro endereço (ex.: `127.0.0.1`) | Use `http://localhost:8080`, ou acrescente o endereço em `ALLOWED_HOSTS` e `ALLOWED_ORIGINS` |
| Porta 8080 ocupada | Outro programa usa a porta | Troque `FACTORY_PORT` e ajuste `ALLOWED_HOSTS`/`ALLOWED_ORIGINS` para a nova porta |
| `pending migrations` nos logs | O banco está numa versão anterior | `docker compose run --rm migrate` (faz backup antes) |
| `Cannot connect to the Docker daemon` | Docker desligado | Abra o Docker Desktop e espere ficar verde |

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
