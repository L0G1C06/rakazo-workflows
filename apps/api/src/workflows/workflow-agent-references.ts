import type { WorkflowDefinition } from "@rakazo/contracts";

export async function workflowAgentReferenceIssues(
  definition: WorkflowDefinition,
  availableBotIds: () => Promise<ReadonlySet<string>>,
): Promise<string[]> {
  const botIds = definition.nodes.flatMap((node) => {
    switch (node.type) {
      case "agent.rakazo":
      case "agent.rakazo_chief":
        return node.config.agentId ? [node.config.agentId] : [];
      case "agent.specialized_bot":
        return node.config.botId ? [node.config.botId] : [];
      default:
        return [];
    }
  });
  if (!botIds.length) return [];
  const available = await availableBotIds();
  return botIds.every((botId) => available.has(botId))
    ? []
    : ["An agent reference is missing or unavailable to this Space"];
}
