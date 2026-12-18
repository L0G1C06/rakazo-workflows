# Roadmap do Workflows

## Decisões para todas as fases

- Workflows é um orquestrador persistente dentro do Rakazo. Não cria bot manager nem runtime alternativo.
- O escopo inicial é `Space`, que já é o limite de bots, membros, runs, rotinas, segredos e computadores. Não assumir que cada projeto tem Chief exclusivo; esse vínculo não existe no modelo atual.
- API é responsável por identidade, autorização, validação e coordenação. UI envia intenções e mostra estado do servidor.
- A definição publicada é versionada e imutável. Layout do canvas é dado auxiliar e não controla execução.
- Operações iniciam no processo que recebeu o pedido. Persistência transacional, jobs com chave, leases/fences, handoff e Graphile Worker fornecem recuperação e entrega pelo menos uma vez.
- Nodes diretos de comando foram removidos. Agentes executam shell no `SandboxProvider` isolado. Em Workflows manuais, também podem usar o computador pessoal quando o acesso local do Rakazo estiver habilitado; comandos no host respeitam esse consentimento e computadores pareados seguem os gates de aprovação. Workflows agendados e por evento não recebem acesso ao computador pessoal. Ferramentas de conectores arbitrários não são oferecidas aos agentes de Workflow.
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
3. O registro tipado organiza os tipos disponíveis em cinco categorias: Triggers, AI Agents, Executors, Logic e Human Interaction. A biblioteca permite busca, filtro por categoria, clique e arraste para o canvas.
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

### Fase 4 — Integração Rakazo (implementação concluída; validação ponta a ponta pendente)

Implementado:

1. `AgentGateway` mantém a fronteira provider-neutral; Rakazo Agent, Chief e Specialized Bot usam o runtime nativo de bots, Tasks, Runs, Threads e `JobPublisher`. Não há runtime paralelo.
2. O contexto dos nós de agente é montado automaticamente com o input do trigger e os outputs não vazios de todos os nós ancestrais, incluindo tipo, nome e ID de origem. Instructions, Additional Context e Expected Output são as configurações necessárias; Input Mapping continua apenas para compatibilidade com workflows antigos e não é exigido.
3. A lista de agentes vem dos bots acessíveis no Space. O Chief é resolvido por `FIRST_BOT_SPAWN_KEY`, com fallback ao nome legado `Chief` somente quando único. A seleção do modelo é registrada pelas delegações nativas `run_subagent`, com o ID estável do agente e a tarefa atribuída.
4. Quando nós Agent estão ligados diretamente à saída do Chief, o scheduler ativa apenas os nós cujos IDs aparecem nas delegações do resultado do Chief. Agentes não selecionados são marcados `SKIPPED`; delegações intencionais a vários agentes ativam todos os ramos correspondentes. Texto livre sem uma delegação registrada não dispara um agente.
5. Cada tarefa usa uma thread privada própria, separada da conversa humana e da memória privada do agente. A autorização preserva o usuário e o Space de origem; delegações entre bots só são aceitas quando terminam numa solicitação de workflow pertencente ao mesmo usuário.
6. IDs da tarefa e execução ficam associados ao nó do workflow. Nonces determinísticos permitem recuperar a tarefa após interrupção. O resultado real do helper é persistido no mecanismo nativo `helper_result`; a finalização retoma o workflow no processo ativo e agenda `workflow.continue` como recuperação durável.
7. O gateway aguarda a conclusão e consolidação do Chief antes de concluir o nó. Resultados por agente incluem identidade, tarefa, estado, resposta, duração e erro. O painel de execução apresenta essa rastreabilidade.
8. Timeout, retries, cancelamento e recuperação usam o lifecycle existente do Rakazo. As respostas permanecem sujeitas aos limites de tamanho do output do workflow.

#### Contrato de contexto e outputs

Agentes recebem automaticamente o input do trigger e os outputs de todos os ancestrais não vazios. Cada origem acompanha `nodeId`, nome e tipo, para o modelo distinguir uma resposta de agente de um HTTP Request, Merge ou outro executor. A saída textual de um agente fica em `output.responseText`; respostas JSON também expõem `output.structuredResponse`.

O campo `inputMapping` é opcional e serve apenas para preservar workflows antigos ou montar uma forma de entrada específica. Agentes Rakazo e Chief não exigem nomes de propriedades, expressões ou seleção manual de outputs.

#### Validação e status do aceite

O conjunto focado de testes executado nesta revisão passou: 58 testes em seis arquivos, cobrindo construção automática do contexto, delegação e seleção de ramos, manutenção de colaboração entre agentes, autorização de origem, recuperação e outputs. `pnpm --filter @rakazo/adapters check`, `pnpm --filter @rakazo/contracts check`, Biome nos arquivos alterados e `git diff --check` também passaram.

Os quatro testes PostgreSQL de `agent-gateway.postgres.test.ts` foram pulados nesta revisão porque o processo não tinha `DATABASE_URL`. Um ensaio real anterior reportou `RunOriginUnauthorizedError` na origem do helper e do `helper_result`, além de rejeição de `responseText` em formato de array. As correções correspondentes estão implementadas, mas ainda não foram confirmadas por uma nova execução real com Chief e agentes.

Por esse motivo, a implementação está concluída, mas o aceite ponta a ponta da Fase 4 permanece pendente. Para fechar o aceite, repetir com runtime configurado: seleção explícita de um agente sem disparar outro agente conectado; seleção automática; colaboração explícita; falha de um agente preservando os outros resultados; retomada após reinício sem duplicar tarefa; e isolamento entre Spaces. Os testes unitários não substituem essa validação real.

### Fase 5 — Executors e lógica

Implementado nesta entrega:

1. `If / Else`, `Switch`, transformação JSON tipada e `Merge` executam no engine. `Transform` constrói um objeto JSON de saída e resolve referências existentes sem converter valores tipados em texto.
2. `Wait` persiste o prazo de retomada sem manter o executor ativo.
3. `HTTP Request` usa resolução DNS fixada, bloqueio de destinos privados e especiais, sem redirects, com timeout e limite de resposta.
4. `Parallel` ativa os ramos do DAG respeitando o limite de concorrência do engine.
5. Shell Command, Docker Build e Test Runner foram removidos da biblioteca do Studio. Tipos antigos continuam aceitos apenas para abrir e limpar drafts existentes; não podem ser publicados e o engine não os executa.
6. Agent nodes executam em threads privadas, com timeout padrão de 300 segundos. O shell do bot usa o `SandboxProvider` isolado, sem montagem do home do servidor. Em runs manuais, o `user_computer_shell` pode executar no computador pessoal após o consentimento local do Rakazo. Delegações do Chief herdam essas mesmas restrições.

Git e deploy permanecem fora do escopo. Git exige permissões de repositório, rede, identidade, revisão/aprovação e auditoria. Deploy de produção exige aprovação humana.

Critério de saída atendido para os executores disponíveis: cada um tem implementação real, limites e política de erro; os tipos de comando removidos não aparecem como opções nem podem ser publicados ou executados.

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
- A validação da biblioteca cobre criação, persistência e reabertura dos tipos disponíveis, suas categorias e campos específicos, referências a bots acessíveis, conexões e configurações. A Fase 5 removeu Shell Command, Docker Build e Test Runner da biblioteca.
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
