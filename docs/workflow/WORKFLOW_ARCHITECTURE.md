# Arquitetura do Workflows no Rakazo

## Escopo e base da avaliação

Esta avaliação começou antes da Fase 1, quando não havia código de Workflows no checkout. A estrutura abaixo registra agora o que foi implementado na Fase 1 e os limites que devem orientar as próximas fases. Workflows é uma capacidade do produto Rakazo, sem criar outro runtime de agentes.

As instruções aplicáveis estão em [`AGENTS.md`](../../AGENTS.md). Não há instrução adicional em `docs/`. `apps/exact/AGENTS.md` vale apenas para o app Rust Exact, que não precisa ser alterado para este produto.

O repositório é Apache-2.0 (`LICENSE`), usa pnpm/Turborepo e está organizado como monorepo TypeScript com apps, pacotes compartilhados e infraestrutura. `CONTRIBUTING.md` define os comandos de desenvolvimento, testes, lint e typecheck.

## Como o Rakazo está organizado

| Área                    | Local                                                       | Papel observado                                                                             |
| ----------------------- | ----------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| Aplicação web           | `apps/web`                                                  | React 19, Vite 8, React Router 7, TanStack Query, cliente oRPC, Lingui e Tailwind 4.        |
| Desktop                 | `apps/desktop`                                              | Electron hospeda a experiência web e adiciona capacidades nativas.                          |
| Mobile                  | `apps/mobile`                                               | Expo/React Native, com navegação e interações nativas.                                      |
| API                     | `apps/api`                                                  | Hono + oRPC; autenticação Better Auth, rotas e validação no servidor.                       |
| Worker                  | `apps/worker`                                               | Processo de execução e recuperação de jobs, runs, rotinas e operações de computador.        |
| Runtime e integrações   | `packages/adapters` e `packages/adapter-kit`                | Adaptadores de agentes, modelos, conectores, armazenamento, notificações, jobs e sandboxes. |
| Contratos               | `packages/contracts`                                        | Schemas Zod, contratos oRPC e tipos compartilhados entre servidor e clientes.               |
| Domínio compartilhado   | `packages/core`                                             | Erros de domínio e lógica sem dependência de plataforma.                                    |
| Persistência            | `packages/db`                                               | Prisma/PostgreSQL, migrações, RLS, repositórios e operações transacionais.                  |
| Interface compartilhada | `packages/ui-web`, `packages/ui-tokens`, `packages/chat-ui` | Componentes web, tokens e componentes compartilhados de chat.                               |
| Verificação             | `packages/testkit`, `scripts/checks`, Vitest                | Testes offline, testes de integração, verificações de convenções e harnesses.               |

O app `apps/exact` é uma aplicação Rust alpha; não é necessário para integrar o Studio web. `apps/www` é o site de marketing e não deve receber o produto autenticado.

## Componentes existentes que podem ser reutilizados

- **Autenticação e autorização:** Better Auth em `packages/auth`; o contexto oRPC resolve um `Actor` com `userId` e `spaceId`. Procedimentos autenticados rodam em contexto tenant com RLS (`apps/api/src/routes/context.ts`, `packages/db/src/database`). A autorização de Workflows deve seguir esse contexto e validar novamente acesso a bot, computador e integrações no servidor.
- **Execução de agentes:** `AgentRuntime` em `packages/adapter-kit` e sua implementação Pi em `packages/adapters/src/runtime/pi`. `createRunExecutor` coordena turns, ferramentas, aprovações da execução do agente, pausas e retomadas. Workflows não deve chamar Pi diretamente nem criar outro modelo de bot.
- **Runs persistentes:** `Run`, `Task`, `Thread`, `Attempt` e `ExternalEffect` já representam tarefas e sua execução. `RunStarter`, `RunJobPublisher` e `RunWorkerHost` iniciam trabalho no processo que o recebeu, transferem trabalho entre processos e fazem recuperação. A semântica atual de Run pertence a uma conversa/agente; não deve ser reaproveitada como se fosse uma execução DAG sem vínculo próprio de Workflow.
- **Jobs duráveis:** o contrato `JobPublisher` permite registrar e cancelar jobs com chave na mesma transação de dados. O runtime configurado usa Graphile Worker como recuperação durável; o worker já tem reconciliação e liderança. Seguir a regra de `AGENTS.md`: iniciar imediatamente e usar Graphile como backup durável, em vez de fazer a nova execução aguardar uma fila global.
- **Sinais de atualização:** `RealtimeFanout`, `publishSpaceChange` e `followSpaceChanges` dão sinais sem conteúdo, após commit, por Space. Clientes relêem o estado quando recebem o sinal; o produto evita polling (`packages/db/src/spaces/space-changes.ts`). Usar um tópico estreito de Workflow ou um tipo de mudança apropriado.
- **Rotinas:** `Routine` e `apps/api/src/routes/routines.ts` já suportam automações de prompt com cron, execução única e eventos como webhook/GitHub. Não são um motor DAG: hoje acordam runs de bots. Reutilizar scheduling e comportamento de trigger onde os contratos coincidirem, sem transformar Routine em Workflow nem duplicar silenciosamente seus eventos.
- **Execução isolada de comandos:** `SandboxProvider` é a interface para provisionamento, comandos, arquivos, lifecycle e sessões de computador. Existem implementações Docker, VM local e provedores remotos em `packages/adapters/src/providers/computer/`. Workflows não oferecem nodes diretos de comando; o shell do bot usa um computador isolado que não monta o home do servidor. Em execuções manuais, agentes também podem usar o computador pessoal com o consentimento local do Rakazo; computadores pareados seguem os gates de aprovação. Não iniciar processos no host da API.
- **Credenciais e integrações:** `SecretStore`, credenciais de modelo, secrets de bots/Space, MCP, conectores instalados e integrações gerenciadas já têm persistência cifrada e políticas de acesso. Configuração de nó guarda referências autorizadas, nunca valores secretos.
- **Human waits:** o executor de agente pausa e retoma turnos, preservando contexto cifrado. Há também aprovações de chamadas de ferramenta. Esses recursos informam o desenho de retomada, mas não equivalem a uma aprovação de etapa DAG e não substituem o histórico/decisão de aprovação do Workflow.
- **UI:** seguir shell, rotas lazy, componentes `packages/ui-web`, tokens e notificações Lingui. A aplicação web é hospedada pelo Electron, então a mesma experiência funciona em ambos. Mobile deve consumir os mesmos contratos e oferecer execução, estado e aprovações em controles nativos; o editor de canvas não é apropriado para a navegação móvel atual.

## Domínio e limite de projeto

O modelo atual não tem uma entidade `Project` genérica. `Space` é o limite multiusuário e de autorização relacionado a bots, rotinas, runs, secrets e computadores. Workflows deve pertencer a um `spaceId`; não adicionar um segundo escopo paralelo antes de existir um requisito de produto para projetos.

Bots têm `parentBotId` e podem formar hierarquias. O Chief é um bot normal criado com `FIRST_BOT_SPAWN_KEY`; contas antigas podem ainda usar o nome legado `Chief`. Não há constraint global garantindo que todo Space tenha um Chief. A integração resolve o Chief visível pelo usuário no Space, sem criar um tipo de runtime ou outra entidade.

## Organização dos módulos

Separar a definição semântica do layout do canvas. Nodes, edges, versões publicadas e execuções são dados de domínio; posições, viewport e estado visual são layout. O formato do editor não é a definição executável.

Estrutura implementada nas Fases 1 e 2:

```text
packages/contracts/src/workflows/
  workflow.ts               schemas tipados para 19 nodes, portas, definição, layout e execuções
  workflows-rpc.ts          contratos oRPC

packages/core/src/workflows/
  definition-validation.ts  validação estrutural e elegibilidade para publicação

packages/db/prisma/schema.prisma
packages/db/prisma/migrations/<timestamp>_workflows/
packages/db/src/workflows/
  workflows.ts              operações transacionais com escopo de Space

apps/api/src/workflows/
  workflows.ts              procedimentos autenticados, validação e tradução de erros
  workflow-agent-references.ts valida bots visíveis pelo ator no Space

apps/web/src/pages/workflows/
  WorkflowsPage.tsx         listagem e CRUD por RPC do Space
  WorkflowsPage.test.tsx    teste de fluxo do CRUD e falha de leitura
  WorkflowStudioPage.tsx    carregamento/salvamento do Studio e ações da toolbar
  WorkflowEditorCanvas.tsx  canvas, node library, inspector e execuções recentes
  workflow-node-registry.tsx registro visual, categorias, ícones, defaults e campos dos nodes
  workflow-editor-model.ts  conversão persistida entre definição/layout e React Flow
  workflow-editor-model.test.ts cobertura de conversão e detecção de ciclos
```

Estrutura recomendada para as fases futuras:

```text
packages/contracts/src/workflows/
  workflow.ts               evolução versionada dos schemas já existentes
  execution.ts              eventos, attempts e contratos do engine quando necessários

packages/core/src/workflows/
  definition-validation.ts  ampliar validação por tipos e schemas registrados
  graph.ts                  DAG e resolução estática de dependências
  states.ts                 transições permitidas de Workflow, node e execução

packages/db/prisma/schema.prisma
packages/db/prisma/migrations/<timestamp>_workflows/
packages/db/src/workflows/
  workflows.ts              consultas/mutações com escopo tenant
  workflow-runs.ts           persistência transacional de runs e etapas

packages/adapter-kit/src/workflow-agent-provider.ts
packages/adapters/src/workflows/
  engine/                    scheduler, leases, executor de etapas, recovery
  providers/rakazo/          adaptador para a execução de bots existente
  nodes/                     registro de handlers de tipos de node disponíveis

apps/api/src/workflows/
  procedures.ts              autorização, CRUD, publicar, iniciar, cancelar
  service.ts                 coordenação API/domínio/DB/adapters

apps/worker/src/index.ts      registra os handlers do Workflow no worker existente
apps/web/src/pages/workflows/ lista, Studio, canvas, inspector, histórico
```

Os caminhos do bloco futuro são destinos recomendados. Contratos e core contêm lógica compartilhável sem dependência de UI; API aplica identidade e permissões; DB implementa transações e RLS; adapters executam providers e operações; frontends enviam intenções e renderizam estado.

Não criar um serviço de worker independente nem um package executor sem necessidade demonstrada. A primeira implementação deve caber nos limites existentes e registrar um contrato de provider neutro; somente o provider Rakazo é necessário inicialmente.

## Persistência proposta

Usar PostgreSQL/Prisma e os padrões de RLS existentes. O esquema de primeira entrega deve separar ao menos:

1. **Workflow:** proprietário `spaceId`, autor, nome, estado draft/published e versão publicada atual.
2. **WorkflowVersion:** snapshot imutável da definição validada e versão de schema. Layout pode ficar em campo separado para não acoplar a interpretação do DAG ao canvas.
3. **WorkflowRun:** referência à versão imutável, estado, autor/evento de disparo, inputs/outputs protegidos, datas e motivo terminal.
4. **WorkflowNodeRun:** estado, inputs/outputs, tentativa atual, datas e erro sanitizado por node.
5. **WorkflowNodeAttempt / WorkflowEvent:** tentativas, logs estruturados e eventos necessários a recuperação e auditoria.
6. **WorkflowApproval:** ator, decisão, comentário e timestamps, ligados à etapa e execução.

O schema atual tem quatro tabelas: `Workflow`, `WorkflowVersion`, `WorkflowRun` e `WorkflowNodeRun`. Ele persiste input de disparo, versão imutável, estado geral e estado inicial por node; ainda não grava outputs, logs, eventos ou tentativas. Inputs são JSON comum nesta fase e não devem conter valores secretos; credenciais futuras devem ser representadas por referências revalidadas pelo servidor no escopo do Space. Outputs, logs, eventos e tentativas entram junto com o motor e uma política de limites, redaction, cifragem quando necessária e retenção. A definição nunca deve armazenar valores secretos.

Separar os estados por agregado: a definição tem `DRAFT` ou `PUBLISHED`; `QUEUED`, `RUNNING`, `WAITING_APPROVAL`, `COMPLETED`, `FAILED` e `CANCELLED` pertencem à execução; nodes da execução usam `PENDING`, `READY`, `RUNNING`, `WAITING`, `COMPLETED`, `FAILED`, `SKIPPED` ou `CANCELLED`. Isso evita uma definição publicada parecer estar “rodando” quando há uma execução ativa.

Migração da Fase 1 adiciona tabelas, índices, chaves, trigger de imutabilidade de versões e RLS por Space; não altera tabelas existentes. Migrações futuras devem continuar compatíveis com a versão anterior durante deploy. Nenhuma tabela existente deve ser renomeada ou removida para acomodar Workflows.

## Motor de execução proposto

O editor valida para feedback, mas o servidor revalida a definição publicada antes de iniciar uma execução. A versão publicada é imutável; cada WorkflowRun aponta para ela. Persistir estado de DAG separadamente dos runs conversacionais existentes.

1. Criar a execução e o job durável com chave idempotente na mesma transação.
2. Após commit, iniciar imediatamente no processo de API que aceitou o disparo; usar o mecanismo atual de handoff/recovery para os demais processos. Graphile é a recuperação persistente, não uma fila na qual toda execução aguarda vaga.
3. Validar o DAG no servidor: IDs únicos, endpoints de edges existentes, portas válidas, ciclos ausentes e configuração de cada tipo de node válida.
4. Selecionar nodes cujas dependências terminaram; claim com lease/fence e transição atômica no banco. Limitar concorrência por execução ou recurso específico, não com um cap global que retenha trabalho.
5. Persistir outputs, tentativas, logs sanitizados e próxima transição antes de publicar sinal de atualização. Fazer efeitos externos idempotentes por execução/etapa/tentativa.
6. Uma falha recuperável agenda nova tentativa com timeout; falha definitiva fecha a etapa/run. Cancelamento usa `AbortSignal` e registra o resultado; recuperação de worker interrompido consulta lease e efeitos antes de retomar, nunca repete um efeito incerto sem idempotência.
7. Aprovação ou entrada humana persiste a suspensão e libera o worker. A decisão é gravada com controle de concorrência e retoma pelo mesmo scheduler após commit. Clientes recebem sinal sem payload e relêem estado.

Concorrência, política de timeout e limite de tamanho do DAG são parâmetros a definir com dados de uso; não adotar valores arbitrários na avaliação. O primeiro motor pode executar nós sequenciais e independentes em paralelo com um limite explícito por WorkflowRun, mantendo interface de handler extensível.

## Integração com agentes e providers

Um nó de agente referencia um bot existente e seu escopo de Space. O adaptador Rakazo deve solicitar a execução por um serviço interno do domínio que crie/associe `Task`, `Run` e `Thread` conforme os fluxos existentes e deixe o executor atual cuidar de Pi, ferramentas, aprovações de ferramenta e continuidade. Não fazer chamada HTTP da API para si mesma e não importar detalhes Pi no domínio Workflows.

Definir uma interface estreita em `adapter-kit` para a capacidade de invocar agente e aguardar resultado/retomada. A implementação Rakazo fica em `packages/adapters`; providers externos só entram quando uma necessidade concreta existir. O workflow node não provisiona bot, não inventa endpoint e não administra o ciclo de vida de agentes.

O vínculo entre WorkflowNodeRun e Run correlaciona logs e resultado sem fazer o histórico do Workflow depender da retenção do chat. A Fase 4 usa uma thread helper isolada e privada ao usuário do workflow, separada da conversa humana do bot.

## Studio e compatibilidade do canvas

O registro de nodes da interface é exaustivo sobre `WorkflowNodeType`: Triggers, AI Agents,
Executors, Logic e Human Interaction. Cada entrada define rótulo, ícone, configuração inicial e
campos do Inspector; o schema discriminado correspondente vive em `packages/contracts`, sem
duplicar contratos no browser. Os botões da biblioteca aceitam clique ou arraste para o canvas.
Componentes de node React Flow mostram a identidade do tipo, categoria e portas dinâmicas para
If/Else, Switch, Parallel, Approval e Review. A validação do browser previne conexões para portas
inexistentes, conexões duplicadas e ciclos; o Core repete as regras antes de publicar.

Os campos do Inspector alteram apenas o JSON tipado do node e são persistidos junto com a definição
existente. Salvar um draft permite configurações ainda incompletas; validar verifica campos
obrigatórios e conexões. Bot nodes usam a listagem RPC real dos bots que o ator pode acessar no
Space, e a API revalida as referências ao salvar, validar e publicar. No fechamento da Fase 2, a
publicação continuava restrita ao Manual Trigger até a entrega do engine. `Rakazo Chief` é uma
configuração que resolve um bot existente; o modelo atual não representa um Chief exclusivo por
Space. A Fase 3 adicionou os executores de workflow e a Fase 4 integrou os nós de agente ao runtime
descrito abaixo.

`apps/web` usa React 19.3.1, Vite 8.3.7 e React Router 7.18.7. O Studio usa `@xyflow/react` 13.1.0, instalado como dependência exata do pacote web. O manifesto declara peers de React/React DOM 18 ou superior; a migração oficial requer Zustand 5 e lista como motivação melhorar suporte a Vite 8. O pacote carrega sua própria dependência Zustand 5, sem alterar a versão ou declarar Zustand diretamente no Rakazo.

Conclusão validada: a integração compila e o build web passa sem trocar React/Vite. Os estilos são importados pelo módulo lazy do Studio; a ordem global declara a camada `xyflow` entre `base` e `components`, conforme o guia de migração Tailwind. Definição semântica e layout continuam separados; o canvas não é fonte de verdade nem contém lógica de execução.

Referências oficiais consultadas em 2026-12-16: [migração para React Flow 13](https://reactflow.dev/learn/troubleshooting/migrate-to-v13), [quick start](https://reactflow.dev/learn) e [ReactFlowProvider](https://reactflow.dev/api-reference/react-flow-provider).

## Estado implementado na Fase 3

O engine vive em `packages/adapters/src/workflows/engine.ts` e reutiliza `JobPublisher`, o Graphile Worker existente, RLS/tenancy Prisma e sinais `workflows` por Space. A API cria run e backup Graphile na mesma transação; após commit, inicia no processo API. O worker recebe `workflow.continue` para recuperação e retomada de waits. Não há fila ou banco separado.

As novas estruturas Prisma são `WorkflowRunEvent` e o histórico JSON tipado de tentativas em cada `WorkflowNodeRun`, além de campos aditivos de cancelamento, wake time, inputs/outputs, erro e duração nos registros existentes. A execução distribuída reutiliza `withLease` e sua tabela compartilhada, e o backup Graphile usa a infraestrutura existente. A migração `20270209000000_workflow_engine` é aditiva. Eventos recebem sequência sob lock de linha do run, e registros de execução mantêm isolamento de Space por RLS e chaves compostas.

O registry em `packages/core/src/workflows/node-executors.ts` implementa Manual Trigger, HTTP Request, If / Else, Switch, Parallel, Merge e Wait. A publicação aceita somente esses tipos. Cada executor recebe o nó, a identidade e versão do workflow, a origem da execução, as entradas do run, as variáveis globais fornecidas em `input.variables` e os outputs de nós ancestrais. A lógica de dados aceita referências `{{inputs.*}}`, `{{variables.*}}` e `{{nodes.<id>.output.*}}`; expressões não executam JavaScript. A concorrência é limitada a quatro nós por run. O histórico tipado guarda cada tentativa; retries só ocorrem em erro marcado como repetível. O timeout máximo é 300 s e Wait persiste o deadline e devolve o worker.

HTTP limita a resposta a 128 KB e a configuração não pode atribuir cabeçalhos de transporte ou autenticação direta. DNS é validado e pinado no dispatcher e redirects não são seguidos. Efeitos externos em andamento quando o worker perde lease são encerrados como falha incerta, sem repetição automática. O limite total de execução é 25 horas, permitindo Wait de até 24 horas.

O Studio web/Electron agora chama `startRun`, consulta detalhes persistidos, mostra estado por nó, inputs, outputs, tentativas, logs, duração e eventos e envia cancelamento. Leituras são atualizadas por sinais de Space; nenhum polling é usado. Mobile não apresenta o canvas e não oferece uma tela nativa de execução nesta entrega.

Na entrega da Fase 3, ainda não executavam bots/agentes, Webhook/Schedule/Git triggers, Shell,
Docker, Test Runner, approval/review/user input nem providers externos. A Fase 4 adiciona a execução
dos nós Rakazo descrita abaixo. Os outros tipos continuam sem executor até suas fases; uma integração
de credenciais para HTTP também permanece pendente, e headers de autenticação configurados
diretamente são bloqueados.

## Estado implementado na Fase 4 — Integração Rakazo

`AgentGateway` inicia tarefas através do fluxo interno existente. O agente executa em sua thread
privada e isolada; o resultado volta ao Chief pelo trigger nativo `helper_result`, fica persistido
como mensagem/Run e pode ser recuperado após reinício. A finalização acorda o workflow no processo
ativo e também deixa `workflow.continue` como recuperação durável. O workflow só conclui o nó do
Chief depois de receber a resposta consolidada; tarefas selecionadas, enviadas, aceitas e concluídas
são estados distintos.

O `Context Builder` monta inputs com os dados completos do trigger e dos outputs não vazios de todos
os ancestrais, cada um acompanhado de ID, tipo e nome do nó de origem. O agente não precisa conhecer
nomes de propriedades nem receber expressões escritas pelo usuário. `Instructions`, `Additional
Context` e `Expected Output` definem a tarefa; `inputMapping` é opcional e mantido para compatibilidade
com workflows existentes. Outputs de texto e JSON ficam persistidos no output do nó.

O roster do Chief contém apenas agentes acessíveis no Space da execução. Para nós Agent ligados
diretamente à saída do Chief, o scheduler compara o `agentId` configurado no nó com os IDs presentes
nas delegações reais (`delegations`) do output do Chief. O ramo correspondente ao agente selecionado
fica pronto; os outros são marcados `SKIPPED`. Se o Chief delegar intencionalmente tarefas distintas
a dois agentes conectados, ambos os ramos são ativados. O scheduler não interpreta menções de nomes
em texto livre como autorização para disparar um agente.

O ID da tarefa e do Run ficam correlacionados ao node e ao WorkflowRun. Nonces determinísticos
preservam idempotência na recuperação. Cancelamento, timeout, retries, permissões e execução usam
os mecanismos existentes do Rakazo. Threads de workflow são privadas ao usuário e pertencem ao mesmo
Space; a autorização de origem só permite a cadeia entre bots que se inicia numa solicitação de
workflow do mesmo usuário. A memória privada de cada bot não é compartilhada com o Chief.

O painel de execução apresenta estado por agente, IDs de tarefa, resposta individual, duração e
erros. A implementação tem testes unitários para contexto, roteamento por delegação, colaboração,
permissões e recuperação; a integração PostgreSQL/live permanece pendente quando não houver um
ambiente com banco, bots e modelos configurados para repetir o fluxo completo.

## Riscos técnicos e controles

| Risco                                        | Evidência ou impacto                                                                                                                               | Controle proposto                                                                                                                              |
| -------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| Comandos arbitrários no processo principal   | A API também hospeda autenticação, credenciais e dados de vários Spaces.                                                                           | Somente `SandboxProvider`; nenhum shell local. Revisar limites de CPU, memória, duração, filesystem e rede antes de liberar node executor.     |
| Sandbox existente não isola bots entre si    | `docs/computer-runtime.md` diz que Team bots compartilham usuário do SO, workspace e shell; organização de diretório não é fronteira de segurança. | Não tratar Computer de equipe como isolação para jobs não confiáveis. Avaliar sandbox efêmero dedicado e política de rede antes do node Shell. |
| Vazamento de secrets em definição ou logs    | Definição, outputs e erro podem chegar ao canvas e ao histórico.                                                                                   | Referências de secret somente; redaction antes de persistir/publicar; outputs com limites e classificação; permissões mínimas.                 |
| Reexecução de efeitos externos               | Entrega é pelo menos uma vez e processo pode morrer depois do efeito e antes do commit.                                                            | Chaves idempotentes por node/attempt, ledger de efeitos e recuperação conservadora de estado incerto.                                          |
| Mistura de contexto humano e workflow de bot | Bot pode usar thread compartilhada ou privada e ter contexto/memória persistentes.                                                                 | Workflow usa thread helper privada, propaga actor/Space e retorna apenas o resultado explícito da tarefa delegada.                           |
| RLS não aplicado por engano                  | O banco aplica isolamento tenant através de transação/contexto.                                                                                    | Toda query de usuário em `runAsTenant`; operações sistêmicas explícitas e auditáveis; testes Postgres de acesso cruzado.                       |
| Promessa de Chief exclusivo não suportada    | Não existe entidade/tipo/invariante de Chief por Space.                                                                                            | Não mostrar nem aceitar Chief como garantido até uma mudança de domínio própria.                                                               |
| Duplicar triggers de Routine                 | Rotinas já possuem cron, webhook e eventos GitHub para disparar agente.                                                                            | Mapear cada evento existente; compartilhar primitives compatíveis e definir ownership, sem dois triggers ativos para o mesmo contrato.         |
| Editor acoplado à persistência visual        | Formato de nodes do canvas muda e inclui estado transitório.                                                                                       | Contrato de DAG semântico versionado; layout separado; publicação congela uma versão validada.                                                 |
| Mudanças de schema em deploy                 | Releases rodam junto da versão anterior.                                                                                                           | Migração aditiva, compatibilidade no rollout, drops somente em migration `-- deferred`.                                                        |

## Componentes e arquivos de referência

- API e contratos: `apps/api/src/router.ts`, `apps/api/src/routes/context.ts`, `packages/contracts/src/`.
- Runs e executor: `packages/adapter-kit/src/agent-runtime.ts`, `packages/adapters/src/runs/executor/`, `packages/adapters/src/runs/wakeups/`, `apps/api/src/threads/`.
- Worker: `apps/worker/src/index.ts`.
- Modelo e banco: `packages/db/prisma/schema.prisma`, `packages/db/src/database/`, `packages/db/src/spaces/`.
- Agentes e bots: `apps/api/src/bots/`, `apps/api/src/routes/bots.ts`, `packages/db/prisma/schema.prisma` (`Bot`, `BotMember`).
- Rotinas: `apps/api/src/routes/routines.ts`, `apps/api/src/routines/`, `packages/db/prisma/schema.prisma` (`Routine`).
- Sandboxes: `packages/adapter-kit/src/interfaces.ts`, `packages/adapters/src/computers/`, `packages/adapters/src/providers/computer/`.
- Segredos e integrações: `packages/adapter-kit/`, `packages/adapters/src/secrets/`, `apps/api/src/integrations/` e `apps/api/src/bots/agent-secrets.ts`.
- Web e UI: `apps/web/src/App.tsx`, `apps/web/src/pages/shell/`, `apps/web/src/pages/space/`, `packages/ui-web/src/`, `packages/ui-tokens/`.
- Testes e ambiente: `CONTRIBUTING.md`, `docs/agent-verification.md`, `docs/computer-runtime.md`, `scripts/checks/README.md`.
