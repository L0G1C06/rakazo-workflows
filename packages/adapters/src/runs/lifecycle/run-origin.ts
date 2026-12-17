import type { MessageBlock } from "@rakazo/contracts";
import {
  BACKGROUND_HELPER_TRIGGER,
  HELPER_RESULT_TRIGGER,
  isQuestionAskBlock,
  RUN_ORIGIN_UNAUTHORIZED_ERROR,
} from "@rakazo/core";
import type { PrismaClient, Run } from "@rakazo/db";
import { storedMessageBlocks } from "@rakazo/db";

type RunOrigin = Pick<
  Run,
  "id" | "botId" | "spaceId" | "userId" | "trigger" | "delegatedFromRunId"
>;

export class RunOriginUnauthorizedError extends Error {
  constructor() {
    super(RUN_ORIGIN_UNAUTHORIZED_ERROR);
    this.name = "RunOriginUnauthorizedError";
  }
}

export function isDelegatedRun(trigger: string): boolean {
  return trigger === BACKGROUND_HELPER_TRIGGER || trigger === HELPER_RESULT_TRIGGER;
}

function isTypedAnswerBlock(block: MessageBlock): boolean {
  return block.kind === "ask" && block.status === "answered" && Boolean(block.answerMessageId);
}

function isAnsweredQuestionBlock(block: MessageBlock): boolean {
  return (
    block.kind === "ask" &&
    isQuestionAskBlock(block) &&
    !block.settingsUpdate &&
    block.status === "answered" &&
    !block.dismissed &&
    !block.expired &&
    Boolean(block.answer?.trim())
  );
}

async function hasBotReplyBlock(
  loadReplies: () => Promise<Array<{ id: string; blocks: unknown }>>,
  predicate: (block: MessageBlock) => boolean,
): Promise<boolean> {
  const replies = await loadReplies();
  return replies.some((reply) => storedMessageBlocks(reply).some(predicate));
}

/** Resolve the conversation that authorized delegation, including after restart or a result wake. */
export async function loadRunOrigin(prisma: PrismaClient, run: RunOrigin) {
  if (!isDelegatedRun(run.trigger)) return null;
  let id = run.delegatedFromRunId;
  let crossesBots = false;
  for (let depth = 0; id && depth < 2; depth++) {
    const origin = await prisma.run.findFirst({
      where: { id, spaceId: run.spaceId, userId: run.userId },
      include: {
        thread: {
          include: {
            group: {
              select: {
                archivedAt: true,
                members: { where: { botId: run.botId }, select: { botId: true } },
              },
            },
          },
        },
        sourceMessage: true,
      },
    });
    if (!origin) return null;
    crossesBots ||= Boolean(origin.botId && origin.botId !== run.botId);
    let repliesPromise: Promise<Array<{ id: string; blocks: unknown }>> | undefined;
    const loadReplies = () =>
      (repliesPromise ??= prisma.message.findMany({
        where: { runId: origin.id, threadId: origin.threadId, role: "bot" },
        select: { id: true, blocks: true },
      }));
    if (origin.status === "cancelled") {
      // Typing an answer retires a waiting parent, without revoking its delegated work.
      if (!(await hasBotReplyBlock(loadReplies, isTypedAnswerBlock))) return null;
    }
    if (
      origin.thread?.groupId &&
      (!origin.thread.group ||
        origin.thread.group.archivedAt ||
        !origin.thread.group.members.length)
    )
      return null;
    if (!isDelegatedRun(origin.trigger)) {
      if (crossesBots) {
        const thread = origin.thread;
        const message = origin.sourceMessage;
        const isWorkflowRequest =
          thread?.id.startsWith("workflow:") &&
          thread.helperBotId === origin.botId &&
          thread.memberUserId === run.userId &&
          !thread.groupId &&
          !thread.externalConversationId &&
          message?.threadId === thread.id &&
          message.role === "user" &&
          message.authorUserId === run.userId;
        if (!isWorkflowRequest) return null;
      }
      if (!origin.sourceMessage) {
        if (
          origin.trigger === "user" &&
          (await hasBotReplyBlock(loadReplies, isAnsweredQuestionBlock))
        )
          return origin;
        if (["user", "follow_up", "messaging"].includes(origin.trigger)) return null;
      }
      return origin;
    }
    id = origin.delegatedFromRunId;
  }
  return null;
}
