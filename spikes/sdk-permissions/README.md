# Spike: permissões do Claude Agent SDK (encerrado)

> **Histórico.** O código e os testes deste spike foram movidos para o servidor no plano 002 (etapa 2 do MVP, `AgentGateway`). Esta pasta guarda só o registro do que foi provado.

O spike provou, na versão fixada do SDK (0.3.335), que cada nível de task (`none`, `read`, `write`) só alcança o que deve. Os achados F-1 a F-9 estão em [RESULTS.md](RESULTS.md) e viraram as decisões 33–36 da spec.

## Onde estão agora

| Antes (spike) | Agora |
|---|---|
| `src/permission-profiles.ts` | `server/src/agent/permissions.ts` (regras inalteradas) |
| opções montadas em `test/support/run-agent.ts` | `buildSdkOptions()` em `server/src/agent/engine/sdk-engine.ts` (produção) |
| `test/contract/*.test.ts` | `server/test/agent/contract/*.contract.ts`, rodando contra `buildSdkOptions()` |
| `test/support/` (API falsa, MCP falso, fixture) | `server/test/agent/support/` |
| `test/probe/real-api-proof.ts` | `npm run agent:smoke` (task `diagnostic` pelo gateway completo) |
| workflow `spike-sdk-permissions.yml` | job `contract` do `ci.yml` (container com `--network none`) |

## Rodar os testes de contrato

```bash
npm run test:contract         # ~13 min; nenhuma chamada à API real
docker build -f server/test/agent/contract/Dockerfile -t factory-contract .
docker run --rm --network none factory-contract
```
