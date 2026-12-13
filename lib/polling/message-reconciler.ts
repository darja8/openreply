/**
 * DM reconciliation (polling safety net for the messages webhook).
 *
 * With a Unified login app, Meta can stop delivering `messages` webhooks while
 * the same DMs and story replies show up in the Conversations API within
 * seconds (upstream issues #138, #141). Without the webhook, keyword DMs and
 * story replies never reach processMessage, so "DM / story reply also
 * triggers" campaigns silently do nothing.
 *
 * This sweep reads each account's most recently updated conversations, keeps
 * inbound messages from the last few minutes, and hands each one to the worker
 * exactly as the webhook path would: same job name, same deterministic job id.
 * Matching, the follow gate, logging and per-message dedup (DmLog keyed on
 * `dm:<mid>`) all stay in processMessage, so a message that arrives through
 * both the webhook and the sweep is answered once.
 *
 * Only accounts with at least one active campaign that has DM triggers on are
 * read, and old messages are never touched: the lookback is a few minutes, so
 * turning this on does not answer yesterday's DMs.
 */

import { prisma } from "@/lib/db/client";
import { getDMQueue, MESSAGE_JOB_NAME, POSTBACK_JOB_NAME } from "@/lib/queue/client";
import { createInstagramContext } from "@/lib/instagram/provider";
import {
  getRecentConversationMessages,
  MetaApiError,
  type InstagramConversation,
} from "@/lib/meta/client";

// How far back a message may be and still be answered. A few sweep intervals,
// so one slow or failed sweep is covered by the next.
const LOOKBACK_MINUTES = Number(process.env.DM_POLL_LOOKBACK_MINUTES ?? 15);

export interface MessageSweepStat {
  account: string;
  conversations: number;
  inbound: number;
  enqueued: number;
  errors: string[];
}

function errMessage(error: unknown): string {
  if (error instanceof MetaApiError) return `Meta ${error.code}: ${error.message}`;
  if (error instanceof Error) return error.message;
  return "Unknown error";
}

export function messageJobId(instagramAccountId: string, messageId: string) {
  // Must match process-webhook.ts so the webhook and the sweep share one job.
  return `message_${instagramAccountId}_${Buffer.from(messageId).toString("base64url")}`;
}

/** Inbound text messages newer than `sinceMs`, oldest first. */
export function recentInboundMessages(
  conversations: InstagramConversation[],
  ownInstagramId: string,
  sinceMs: number
) {
  const out: { id: string; text: string; senderId: string; at: number }[] = [];
  for (const conversation of conversations) {
    if (
      conversation.updated_time &&
      Date.parse(conversation.updated_time) < sinceMs
    ) {
      continue;
    }
    for (const m of conversation.messages?.data ?? []) {
      const senderId = m.from?.id;
      const text = m.message?.trim();
      const at = m.created_time ? Date.parse(m.created_time) : NaN;
      if (!senderId || senderId === ownInstagramId) continue;
      if (!text || !m.id || Number.isNaN(at) || at < sinceMs) continue;
      out.push({ id: m.id, text, senderId, at });
    }
  }
  return out.sort((a, b) => a.at - b.at);
}

/** One pass across every account that has a DM-triggered campaign. */
export async function reconcileMessages(
  now = Date.now()
): Promise<MessageSweepStat[]> {
  const accounts = await prisma.instagramAccount.findMany({
    where: {
      provider: "META",
      automations: {
        some: {
          isActive: true,
          ...(process.env.DM_POSTBACK_RECOVERY_ENABLED === "true"
            ? {
                OR: [
                  { dmTriggerEnabled: true },
                  {
                    openingDmEnabled: true,
                    requireFollow: false,
                  },
                ],
              }
            : { dmTriggerEnabled: true }),
        },
      },
    },
    select: {
      id: true,
      instagramId: true,
      username: true,
      accessToken: true,
      provider: true,
      metaLogin: true,
      workspaceId: true,
      zernioAccountId: true,
    },
  });

  const sinceMs = now - LOOKBACK_MINUTES * 60 * 1000;
  const queue = getDMQueue();
  const stats: MessageSweepStat[] = [];

  for (const account of accounts) {
    const stat: MessageSweepStat = {
      account: account.username,
      conversations: 0,
      inbound: 0,
      enqueued: 0,
      errors: [],
    };
    stats.push(stat);
    try {
      const context = await createInstagramContext(account);
      if (context.provider !== "META") continue;
      const conversations = await getRecentConversationMessages(
        { accessToken: context.accessToken, unifiedLogin: context.unifiedLogin },
        account.instagramId
      );
      stat.conversations = conversations.length;
      const inbound = recentInboundMessages(
        conversations,
        account.instagramId,
        sinceMs
      );
      stat.inbound = inbound.length;
      for (const m of inbound) {
        if (
          process.env.DM_POSTBACK_RECOVERY_ENABLED === "true" &&
          await recoverOpeningButton(account, m, queue)
        ) {
          stat.enqueued += 1;
          continue;
        }
        await queue.add(
          MESSAGE_JOB_NAME,
          {
            instagramAccountId: account.instagramId,
            accountConnectionId: account.id,
            messageId: m.id,
            messageText: m.text,
            senderId: m.senderId,
          },
          { jobId: messageJobId(account.instagramId, m.id) }
        );
        stat.enqueued += 1;
      }
    } catch (error) {
      stat.errors.push(errMessage(error));
    }
    await recordSweep(account.workspaceId, stat);
  }
  return stats;
}

async function recordSweep(workspaceId: string, stat: MessageSweepStat) {
  if (stat.enqueued === 0 && stat.errors.length === 0) return;
  await prisma.operationalEvent
    .create({
      data: {
        workspaceId,
        source: "SYSTEM",
        level: stat.errors.length > 0 ? "WARNING" : "INFO",
        message: `DM sweep @${stat.account}: ${stat.enqueued} enqueued from ${stat.inbound} recent inbound messages`,
        payload: { ...stat },
      },
    })
    .catch(() => {});
}


async function recoverOpeningButton(
  account: {
    id: string;
    instagramId: string;
  },
  message: {
    id: string;
    senderId: string;
    text: string;
    at: number;
  },
  queue: ReturnType<typeof getDMQueue>
): Promise<boolean> {
  const normalize = (text: string) =>
    text.trim().toLowerCase();

  const logs = await prisma.dmLog.findMany({
    where: {
      instagramAccountId: account.id,
      commenterId: message.senderId,
      status: "SENT",
      dmSentAt: {
        gte: new Date(message.at - 7 * 24 * 60 * 60 * 1000),
        lte: new Date(message.at),
      },
      automation: {
        isActive: true,
        openingDmEnabled: true,
      },
    },
    include: { automation: true },
    orderBy: { dmSentAt: "desc" },
  });

  const matching = new Map(
    logs
      .filter(log =>
        /^\d+$/.test(log.commentId) ||
        (
          log.commentId.startsWith("dm:") &&
          log.commentText.startsWith("[OPENING_DM] ")
        )
      )
      .filter(log => {
        const label = log.automation.openingDmButtonLabel;
        return Boolean(label) &&
          normalize((label ?? "").slice(0, 20)) ===
          normalize(message.text);
      })
      .map(log => [log.automation.id, log.automation] as const)
  );

  // Never guess between campaigns.
  if (matching.size !== 1) return false;

  const automation = [...matching.values()][0];

  // Leave follow-gated campaigns to their existing flow.
  if (automation.requireFollow) return false;

  const existing = await prisma.dmLog.findUnique({
    where: {
      automationId_commentId: {
        automationId: automation.id,
        commentId: `reveal:${message.senderId}`,
      },
    },
  });

  if (
    existing?.status === "SENT" ||
    existing?.dmDeliveryUnconfirmed
  ) {
    return true;
  }

  await queue.add(
    POSTBACK_JOB_NAME,
    {
      instagramAccountId: account.instagramId,
      accountConnectionId: account.id,
      userId: message.senderId,
      payload: `reveal:${automation.id}:open`,
      mid: message.id,
      fallback: true,
    },
    {
      jobId: `postback_${account.instagramId}_${message.senderId}_${message.id.replace(/:/g, "_")}`,
    }
  );

  console.log(
    "[DM Recovery] Matching guide request queued",
    automation.id
  );

  return true;
}
