import type { WorkflowDefinition } from "@rakazo/contracts";
import { FIRST_BOT_SPAWN_KEY } from "@rakazo/contracts";

type AvailableAgents = { botIds: ReadonlySet<string>; chiefAvailable: boolean };

export async function workflowAgentReferenceIssues(
  definition: WorkflowDefinition,
  availableAgents: () => Promise<AvailableAgents>,
): Promise<string[]> {
  const botIds = definition.nodes.flatMap((node) => {
    switch (node.type) {
      case "agent.rakazo":
        return node.config.agentId ? [node.config.agentId] : [];
      case "agent.specialized_bot":
        return node.config.botId ? [node.config.botId] : [];
      default:
        return [];
    }
  });
  const needsChief = definition.nodes.some((node) => node.type === "agent.rakazo_chief");
  if (!botIds.length && !needsChief) return [];
  const available = await availableAgents();
  const issues: string[] = [];
  if (!botIds.every((botId) => available.botIds.has(botId)))
    issues.push("An agent reference is missing or unavailable to this Space");
  if (needsChief && !available.chiefAvailable)
    issues.push("This Space does not have an accessible Rakazo Chief");
  return issues;
}

export function hasRakazoChief(
  bots: readonly { id: string; name: string; spawnKey?: string | null }[],
) {
  return (
    bots.some((bot) => bot.spawnKey === FIRST_BOT_SPAWN_KEY) ||
    bots.filter((bot) => bot.name.trim().toLocaleLowerCase() === "chief").length === 1
  );
}
