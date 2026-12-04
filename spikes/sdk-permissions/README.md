# Spike: permissões do Claude Agent SDK

Testes de contrato que comprovam, na versão fixada do SDK, que cada nível de task (`none`, `read`, `write`) só alcança o que deve. Os resultados e os achados estão em [RESULTS.md](RESULTS.md).

## Como funciona

- **API falsa local** (`test/support/fake-anthropic-api.ts`): imita o endpoint de mensagens e devolve chamadas de ferramenta roteirizadas. O SDK é apontado para ela por `ANTHROPIC_BASE_URL`. Não usa chave real, não tem custo e o resultado é sempre o mesmo.
- **MCP falso** (`test/support/fake-mcp-server.ts`): expõe ferramentas com nomes do MCP do GitHub e registra toda chamada.
- **Fixture descartável** (`test/support/sandbox-fixture.ts`): worktree git com remoto *bare* local (o push é observável sem rede) e arquivos sentinela fora do worktree.
- "Negado" é conferido pelo **efeito**: arquivo não criado, remoto sem commit novo, MCP sem chamada. A mensagem do SDK não basta. Cada grupo tem um controle positivo, que prova que o teste consegue observar uma chamada permitida.
- Testes com `LIMITATION` no nome fixam um comportamento ruim conhecido. Se falharem, o SDK mudou e o `RESULTS.md` precisa ser revisto.

## Rodar

```bash
npm ci
npm test                      # ~9 min; nenhuma chamada à API real
```

No container, como no CI, sem rede:

```bash
docker build -t factory-spike-sdk .
docker run --rm --network none factory-spike-sdk
docker run --rm --network none factory-spike-sdk node test/probe/sandbox-probe.ts
```

Prova única com a API real (fora do CI; gasta de verdade, teto de US$ 1):

```bash
ANTHROPIC_API_KEY=... node test/probe/real-api-proof.ts
```

Requisitos locais: Node 24+ e git. No Windows, o Bash do SDK usa o Git Bash.
