import { BACKGROUND_HELPER_TRIGGER, HELPER_RESULT_TRIGGER } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";

/** Root Rakazo task whose terminal result can advance a workflow agent node. */
export async function workflowAgentRunForResult(
  prisma: Pick<PrismaClient, "run">,
  spaceId: string,
  completedRunId: string,
): Promise<string | undefined> {
  const result = await prisma.run.findFirst({
    where: { id: completedRunId, spaceId, trigger: HELPER_RESULT_TRIGGER },
    select: { delegatedFromRunId: true },
  });
  if (!result?.delegatedFromRunId) return undefined;

  const helper = await prisma.run.findFirst({
    where: { id: result.delegatedFromRunId, spaceId, trigger: BACKGROUND_HELPER_TRIGGER },
    select: { delegatedFromRunId: true },
  });
  return helper?.delegatedFromRunId ?? undefined;
}
