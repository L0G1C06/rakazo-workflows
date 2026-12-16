# Roadmap do Workflows

## Decisões para todas as fases

- Workflows é um orquestrador persistente dentro do Rakazo. Não cria bot manager nem runtime alternativo.
- O escopo inicial é `Space`, que já é o limite de bots, membros, runs, rotinas, segredos e computadores. Não assumir que cada projeto tem Chief exclusivo; esse vínculo não existe no modelo atual.
- API é responsável por identidade, autorização, validação e coordenação. UI envia intenções e mostra estado do servidor.
- A definição publicada é versionada e imutável. Layout do canvas é dado auxiliar e não controla execução.
- Operações iniciam no processo que recebeu o pedido. Persistência transacional, jobs com chave, leases/fences, handoff e Graphile Worker fornecem recuperação e entrega pelo menos uma vez.
- Sem executar shell no processo da API. Nodes de comando permanecem bloqueados até existir uma política de sandbox/isolamento, limites e rede revisados.
- Contratos e regras de domínio são compartilhados por web, Electron e mobile. O Studio é web/Electron; mobile oferece execução, estado e ações humanas com controles nativos quando apropriado.
- Cada fase implementa trabalho real e não expõe resultados simulados como sucesso de produção.

## Entregas

### Fase 0 — Repository Assessment (concluída)

Entregas desta fase:

- [`WORKFLOW_ARCHITECTURE.md`](./WORKFLOW_ARCHITECTURE.md): estrutura real, reuso, limites, arquitetura, integração, React Flow e riscos.
- Este roadmap: entregas, ordem e validação.

Não foram criadas APIs, tabelas, UI ou execução nesta fase.

### Fase 1 — Fundação (concluída)

Implementado nesta entrega:

1. Schemas compartilhados para definição DAG (`schemaVersion: 1`), layout separado, snapshots publicados, inputs de disparo e estados de workflow/run/node. O contrato limita definições a 200 nodes e 500 edges.
2. Validação compartilhada de formato, IDs repetidos, edges inválidas e ciclos. A definição aceita os tipos registrados no Workflow Studio; publicação verifica configurações completas e autorização das referências a bots.
3. Persistência aditiva de workflow, versões publicadas imutáveis, runs e estado inicial de nodes; RLS segue o isolamento existente por Space.
4. Procedimentos oRPC autenticados para criar, listar, obter, editar draft com controle de concorrência, validar, publicar, remover sem histórico e iniciar/listar/consultar/cancelar runs.
5. O disparo guarda autor, inputs, versão imutável e nodes em `PENDING`. Uma chave idempotente (`clientNonce`) evita criar runs duplicados.
6. O cancelamento só atende runs `QUEUED`. Nenhum node é apresentado como executado.
7. Inputs são JSON comum persistido por Space; esta fase não oferece armazenamento de credenciais. Não incluir valores secretos nesses inputs.
8. A página de gerenciamento web/desktop está registrada em `/app/workflows`, habilitada pela opção Workflows em Labs e usa os procedimentos RPC autenticados para listar, criar, consultar, editar e remover drafts. A interface inclui estados de carregamento, vazio e erro; mobile não mostra um atalho para uma página sem destino nativo.

Ficam para as fases seguintes: execução DAG e agendamento imediato com backup durável; outputs, logs e tentativas; integração executável com bots; duplicação de workflows. A primeira migração adiciona tabelas e políticas sem alterar tabelas existentes.

**Primeira entrega funcional concluída:** um membro autenticado, no escopo de seu Space, cria e edita um Workflow draft, valida a definição, publica uma versão imutável, inicia uma execução persistida ligada à versão e consulta/cancela enquanto enfileirada pela API. O run permanece `QUEUED` até o motor da Fase 3; isso representa estado persistido, não execução simulada.

Validação da fundação: checks de `contracts`, `core`, `db` e `api`; testes do Core e Contracts; integração PostgreSQL focada na migração, RLS entre Spaces, publicação, idempotência e cancelamento. Validação da interface: checks de frontend/contratos, testes da página e build web, descritos em “Validação do repositório”.

### Fase 2 — Workflow Studio (concluída)

1. `@xyflow/react` 13.1.0 foi fixado no web. O projeto usa React 19/Vite 8, compatíveis com React Flow 13 e seu uso de Zustand 5; estilos são carregados junto da rota lazy do Studio.
2. Canvas, conexões e viewport são editados sobre a definição persistida; positions e viewport são salvos no campo `layout`, sem guardar estado transitório do canvas.
3. O registro tipado da biblioteca oferece 19 tipos em cinco categorias: Triggers, AI Agents, Executors, Logic e Human Interaction. A biblioteca permite busca, filtro por categoria, clique e arraste para o canvas.
4. Cada tipo tem configuração Zod estrita, valores iniciais e campos próprios no Inspector. Referências a agentes/bots usam a lista real de bots acessível no Space e são revalidadas no servidor ao salvar, validar e publicar.
5. Nodes são posicionados, selecionados, duplicados e removidos; conexões usam portas específicas para ramificações, são verificadas no editor contra portas/tipos/ciclos e revalidadas pelo servidor. O Manual Trigger mantém seu comportamento anterior.
6. Definição tipada e layout seguem separados no contrato existente. Save e reload preservam tipo, configuração, conexões, posições e viewport, sem migração de banco.
7. Toolbar salva com `expectedUpdatedAt` e consulta validação da API. Todos os tipos podem ser salvos como draft, mas a publicação continua restrita ao Manual Trigger até que o engine registre handlers reais. Em conflito, as alterações locais continuam visíveis até a pessoa escolher recarregar a versão remota.
8. A área Executions lista os estados e versões que a API já persistiu, por consulta sob demanda e sinais do Space. Não oferece iniciar execução enquanto o motor da Fase 3 não executa nodes.
9. O canvas fica no web/desktop. O mobile mantém a degradação segura da Fase 1 e não mostra navegação para uma tela que não existe nativamente.

Critério de saída atendido: todas as categorias podem ser usadas para montar um workflow; configuração específica, conexões e layout salvos são reabertos da API, o servidor continua sendo a fonte de verdade e a UI não simula execução.

### Fase 3 — Workflow Engine

1. Interpretar snapshot publicado no backend e calcular nodes prontos a partir do DAG.
2. Implementar scheduler de cada execução, execução paralela limitada por WorkflowRun, estados transacionais, tentativa, timeout e cancelamento.
3. Integrar a execução imediata, os jobs de backup, handoff, leases/fences e reconciliação ao worker existente.
4. Persistir outputs e logs estruturados com limites, redaction e correlação node/attempt.
5. Recuperar execução após queda sem repetir efeito externo incerto; exigir idempotência para handlers com efeitos.
6. Emitir sinal de atualização estreito após commit e remover estado terminal conforme política de retenção definida.

Começar com um node manual e um node determinístico interno que tenha utilidade real e não execute comandos externos. Expandir somente depois de validar as transições e recuperação no Postgres.

Critério de saída: execução persistente sequencial e paralela de nodes registrados, com recuperação, logs e estados precisos.

### Fase 4 — Integração Rakazo

1. Definir o contrato interno `WorkflowAgentProvider` e implementar apenas o provider Rakazo.
2. Selecionar bots visíveis e utilizáveis pelo ator no mesmo Space.
3. Invocar o fluxo interno já existente de criação e execução de `Task`/`Run`; Pi, ferramentas e política de agente seguem sob controle do Rakazo.
4. Correlacionar WorkflowRun/NodeRun com Run sem depender de mensagem de chat para o histórico do workflow.
5. Definir se o agente recebe thread dedicada e como contexto/output são transportados, evitando reutilizar contexto humano sem consentimento explícito.
6. Traduzir falha, cancelamento, pausa e retomada de agente para estado de node sem violar o lifecycle existente.
7. Não implementar `ExternalAgentProvider` ou `GenericLLMProvider` até haver um caso concreto e contrato de segurança.

Critério de saída: node de agente executa um bot existente e apresenta resultado real, com autorizações e contexto isolados.

### Fase 5 — Executors e lógica

Ordem recomendada:

1. `If / Else`, transformação de dados tipada e `Merge`, após a semântica de portas/outputs estar estável.
2. `Wait` persistido sem ocupar execução de worker.
3. `HTTP Request` pelo transporte de rede aprovado, com defesa contra SSRF, timeouts, limites de resposta e referências de credenciais.
4. `Test Runner` somente através de sandbox isolado e reprodutível.
5. Shell e Docker Build depois da decisão explícita de isolamento. Usar `SandboxProvider` ou criar capacidade limitada no adapter existente; nunca iniciar processo filho na API.
6. `Parallel` como execução de ramos de DAG, respeitando concorrência do engine; não como outro subsistema de filas.

Git, build e deploy ficam bloqueados até definir permissões de repositório, rede, identidade de deploy, revisão/aprovação e auditoria. Deploy de produção exige aprovação humana.

Critério de saída: cada executor tem uma implementação real, limites e política de erro; tipos não disponíveis não podem ser publicados.

### Fase 6 — Human Interaction

1. Adicionar node de Approval com estado persistido e histórico imutável de decisão.
2. Suspender node e workflow sem ocupar worker; decidir/rejeitar com autorização verificada e retomada idempotente.
3. Implementar User Input e Manual Checkpoint com schemas de input e validade da retomada.
4. Reusar os padrões de sinalização, notificação e continuidade existentes; não confundir aprovação de ferramenta de agente com decisão da etapa.
5. Expor estado e decisão em web/Electron e ações de aprovação em UI mobile nativa.

Critério de saída: retomada não perde o estado, decisões concorrentes se resolvem atomicamente e auditoria identifica ator/horário.

### Fase 7 — Templates e expansão

1. Templates criados a partir de definições publicadas e versionáveis.
2. Histórico de versões, duplicação, importação/exportação com schemas e validação.
3. Triggers externos adicionais e integração com Routine onde contratos e ownership coincidam.
4. Integrações adicionais por adapters existentes e catálogo provider-neutral.
5. Melhorias de usabilidade informadas por uso do Studio.

Critério de saída: importação e triggers não contornam validação, permissões, limites nem idempotência.

## Validação do repositório

### Ambiente e validação do backend da Fase 1

- Ambiente usado: Node `26.15.0`, pnpm `12.18.0`, dependências instaladas e PostgreSQL temporário via harness de integração.
- Passaram `pnpm --filter @rakazo/contracts check`, `pnpm --filter @rakazo/core check`, `pnpm --filter @rakazo/db check` e `pnpm --filter @rakazo/api check`.
- Passaram os testes de `packages/core/src/workflows/definition-validation.test.ts` (4 testes), a suíte de Contracts (60 arquivos, 1269 testes) e a integração `packages/db/src/workflows/workflows.postgres.test.ts` (1 teste).
- `pnpm checks` passou (380 verificações). O build de `@rakazo/api` passou.
- `pnpm lint` do monorepo não passou por diagnósticos em arquivos não alterados; o `biome check` direcionado aos arquivos desta entrega passou.
- A integração aplicou todas as migrações, incluindo `20270208000000_workflows`, em banco temporário. Não foram executados o build nem a suíte de testes completos do monorepo.

### Ambiente e validação da interface de gerenciamento

- A rota da interface é `/app/workflows`; ative Workflows em **Settings → Labs** para adicioná-la ao app rail no web/desktop. O app não é listado nos atalhos do mobile porque ainda não possui uma tela nativa.
- A lista e os detalhes usam `useSpaceQueries()` e o RPC do Space selecionado; atualizações do servidor para workflows também invalidam essas consultas pelo sinal `workflows`.
- O script `pnpm dev` escolhe um banco isolado para uma branch com migrações exclusivas e aplica as migrações pendentes antes de iniciar a aplicação.
- A validação da biblioteca cobre a criação, persistência e reabertura dos 19 tipos, categorias e campos específicos, referências a bots acessíveis, conexões e configurações. Os comandos finais desta entrega estão registrados após a implementação.
- O build web passou após a extração do canvas para módulo próprio. `pnpm checks` passou com 380 verificações e `biome check` direcionado aos arquivos alterados passou.
- O editor cobriu salvar definição/layout, validar e publicar pela API; a execução mostra apenas runs persistidos e não simula iniciar uma execução.
- `pnpm lint` completo reportou diagnósticos em arquivos existentes fora desta implementação; `biome check` nos arquivos alterados passou e não foram aplicadas correções gerais ao repositório.
- `pnpm --filter @rakazo/db exec prisma migrate status` não alcançou o PostgreSQL configurado em `127.0.0.1:5433` (P1001). A integração Postgres anterior aplicou `20270208000000_workflows` num banco temporário; a aplicação ao banco local não foi confirmada e nenhum banco foi alterado nesta verificação.

### Comandos do projeto

No ambiente com Node e pnpm fixados pelo repositório:

```bash
pnpm checks
pnpm lint
pnpm check
pnpm build
```

Comandos de validação relevantes à implementação futura:

```bash
pnpm --filter @rakazo/contracts check
pnpm --filter @rakazo/core check
pnpm --filter @rakazo/db check
pnpm --filter @rakazo/api check
pnpm --filter @rakazo/api build
pnpm --filter @rakazo/core test -- src/workflows/definition-validation.test.ts
pnpm --filter @rakazo/contracts test
pnpm test:integration --spec=packages/db/src/workflows
```

Os testes Postgres e `pnpm test:integration` exigem Docker; `pnpm db:migrate` altera o banco configurado e deve ser usado apenas em ambiente local apropriado. `pnpm test:e2e` é uma suíte de CI/ambiente Docker; não substitui os testes de contrato e integração. Testes de modelo e sandbox ao vivo são opt-in e não necessários para fases iniciais.

## Riscos que podem alterar a ordem

1. Inputs de execução são persistidos como JSON comum; definir tratamento cifrado ou referências a credenciais antes de aceitar segredos.
2. A política de isolamento de sandbox precisa preceder shell/build/deploy (Fase 5).
3. Thread/contexto de execução de agente deve ser fechado antes do Agent Node (Fase 4).
4. O alcance de Chief exclusivo por projeto precisa ser confirmado como mudança de domínio antes de entrar em contratos ou UI.
5. Política de retenção, cifragem e limite para outputs/logs deve ser acordada antes de persistir conteúdo arbitrário de execuções.
6. As capacidades dos triggers GitHub/webhook de `Routine` precisam ser comparadas antes de escolher se Workflows os reutiliza ou apenas chama seus serviços.
