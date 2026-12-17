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
7. Inputs são JSON comum persistido por Space; o motor limita inputs iniciais a 256 KB e dados por etapa a 128 KB. Não incluir valores secretos nesses inputs.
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
7. Toolbar salva com `expectedUpdatedAt` e consulta validação da API. Todos os tipos podem ser salvos como draft; publicação aceita somente Manual Trigger, HTTP Request e nós de lógica que possuem executor real. Em conflito, as alterações locais continuam visíveis até a pessoa escolher recarregar a versão remota.
8. A área Executions consome estados, versões, inputs, outputs, eventos e tentativas persistidos; oferece iniciar e cancelar a execução, com atualização pelos sinais do Space e sem polling.
9. O canvas e o acompanhamento visual ficam no web/desktop. O mobile mantém a degradação segura da Fase 1 e não mostra navegação para uma tela que não existe nativamente.

Critério de saída atendido: todas as categorias podem ser usadas para montar um workflow; configuração específica, conexões e layout salvos são reabertos da API, o servidor continua sendo a fonte de verdade e a UI não simula execução.

### Fase 3 — Workflow Engine

Implementado:

1. `packages/core/src/workflows/node-executors.ts` define um registry tipado; tipos sem executor retornam erro explícito e não podem ser publicados.
2. `packages/adapters/src/workflows/engine.ts` coordena o snapshot imutável; `engine-dag.ts` resolve dependências e ramos, enquanto `engine-data.ts` valida os dados persistidos e limita valores. O engine agenda até quatro etapas prontas e usa `withLease` para coordenação entre processos.
3. A API começa o trabalho no processo que recebeu o disparo. O job `workflow.continue` é gravado na mesma transação como recuperação Graphile; o worker existente continua execuções e espera suspensa.
4. A Fase 3 adiciona `WorkflowRunEvent`, histórico JSON tipado de tentativas em `WorkflowNodeRun`, outputs, logs, inputs por etapa, wake time e cancelamento solicitado. Transições de run e etapa têm tabela explícita em `packages/core/src/workflows/states.ts`; a coordenação usa os leases compartilhados do Rakazo.
5. Executores reais: Manual Trigger, HTTP Request, If / Else, Switch, Parallel, Merge e Wait. HTTP bloqueia destinos privados e especiais, resolve DNS uma vez, fixa o IP validado, não segue redirecionamentos e limita a resposta a 128 KB.
6. Falha durante efeito externo incerto após queda é marcada como FAILED sem reexecução automática. Retentativas só ocorrem em erro explicitamente recuperável; HTTP só marca 5xx como repetível para GET, PUT e DELETE.
7. Studio permite fornecer inputs JSON, selecionar histórico, acompanhar estados por nó, consultar inputs, outputs, logs, eventos e duração e solicitar cancelamento. A leitura é atualizada por sinais do Space, sem polling.
8. O limite por execução é quatro nós concorrentes, por nó é até cinco tentativas e 300 s, dados por etapa e saída final são limitados a 128 KB, e uma execução pode durar até 25 horas para suportar Wait de até 24 horas.

Limites intencionais desta fase: agentes, triggers Webhook/Schedule/Git, shell, Docker, Test Runner, approvals e integrações externas ainda não executam e não podem ser publicados. O canvas visual é web/Electron; mobile não mostra a página do Studio. HTTP não tem ainda um cofre de credenciais por Workflow, portanto cabeçalhos de autenticação diretos são bloqueados.

Critério de saída atendido para os sete executores publicados: execução persistente sequencial e paralela, outputs, retomada de Wait, cancelamento, histórico e tratamento conservador de falhas após interrupção.

### Fase 4 — Integração Rakazo (implementada; aceite completo pendente de validação)

Implementação existente:

1. `AgentGateway` define a fronteira provider-neutral; somente `createRakazoAgentGateway` existe. Rakazo Agent, Chief e Specialized Bot usam o mesmo executor, sem duplicar o runtime ou o modelo de bots.
2. Bots disponíveis são consultados via `createRepos(prisma).listBots(actor)` no Space do usuário. O Chief resolve por `FIRST_BOT_SPAWN_KEY`, usando o nome legado `Chief` apenas quando único. Salvamento/publicação e execução revalidam acesso no backend.
3. O gateway cria a tarefa pelo contrato interno `ThreadEvents.sendUserMessage`, que persiste mensagem, Task e Run; `JobPublisher` acorda o executor normal do Rakazo.
4. Cada WorkflowRun/node/tentativa usa uma thread helper privada e separada da conversa humana do bot. O contexto de inputs mascara campos com nomes de credenciais; secrets não são armazenados na definição nem enviados automaticamente.
5. `WorkflowNodeRun.agentRunId` e `agentTaskId` guardam a correlação. O nonce determinístico recupera a mesma mensagem/Run se houver queda entre criação e persistência da referência. Ao finalizar a tarefa, `createRunExecutor` chama o engine no processo atual e agenda `workflow.continue` como recuperação durável.
6. A retomada lê estado, mensagem final e delegações do Run real, salva resposta textual ou JSON e aplica timeout/retry. Cancelamento marca o Run/Task do Rakazo como cancelado e cancela seu job, usando o lifecycle existente.
7. Inspector e biblioteca permitem agente real, instrução, contexto, mapeamento de inputs, formato de resposta, timeout e retries. O painel de execução exibe bot, tarefa, estado, duração, resposta, erro e delegações.

#### Encadeamento de outputs

O engine disponibiliza ao nó os outputs dos seus ancestrais. Para agentes, a saída textual fica em `output.responseText`. Sem um mapeamento explícito, o prompt do agente recebe os outputs anteriores no objeto JSON `predecessorOutputs`. Para deixar a entrada inequívoca, configure **Input mapping (JSON)** no nó seguinte:

```json
{
  "previousText": "{{nodes.ID_DO_NODE_ANTERIOR.output.responseText}}"
}
```

Substitua `ID_DO_NODE_ANTERIOR` pelo ID real do nó anterior e instrua o agente a usar `previousText`. `instructions` e `context` também aceitam referências `{{nodes.<id>.output.<caminho>}}`. A interface atualmente oferece o mapeamento JSON, sem um seletor visual de outputs; portanto, esse ID precisa ser informado manualmente.

O runtime normal do Rakazo inclui a data e hora atuais no contexto de cada turno do agente, usando o fuso horário do usuário quando disponível. O Workflow Engine, porém, não expõe um valor de data/hora em expressões de workflow como `{{now}}`; obter e formatar a data depende da instrução enviada ao agente, não de um valor determinístico mapeado pelo workflow.

#### Validação e pendências para o aceite

Os testes unitários de `agent-executor` cobrem o mapeamento de inputs e o encaminhamento do nó Chief. O teste PostgreSQL de `agent-gateway` cobre criação e replay da tarefa, thread isolada, leitura de resposta textual/JSON, cancelamento e recusa de bot inacessível. O teste PostgreSQL depende de `VERIFY_DATABASE=1` e `DATABASE_URL`; ele não comprova inferência de modelo ao vivo. A execução local relatada nesta sessão confirmou uma tarefa real do Chief para a instrução “Say Hello World”.

A Fase 4 ainda não deve ser marcada como integralmente validada. Antes de fechar o aceite, registrar a validação de ponta a ponta de dois nós de agente com o mapeamento explícito acima e confirmar, em runtime configurado, os cenários de falha, timeout, cancelamento, retry, recuperação após reinício, autorização e isolamento entre Spaces e carregamento dinâmico do seletor. A saída relatada do segundo nó não incluiu a data/hora; isso não demonstra falha no transporte do output e também não valida a formatação temporal solicitada.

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
3. O Agent Node usa thread helper privada por tentativa para não misturar a conversa humana do bot.
4. O alcance de Chief exclusivo por projeto precisa ser confirmado como mudança de domínio antes de entrar em contratos ou UI.
5. Política de retenção, cifragem e limite para outputs/logs deve ser acordada antes de persistir conteúdo arbitrário de execuções.
6. As capacidades dos triggers GitHub/webhook de `Routine` precisam ser comparadas antes de escolher se Workflows os reutiliza ou apenas chama seus serviços.
