import { prisma } from "../lib/db/client";
import { decryptToken } from "../lib/meta/oauth";
import { getRecentConversationMessages } from "../lib/meta/client";

async function main() {
  console.log("Recovery enabled:",
    process.env.DM_POSTBACK_RECOVERY_ENABLED);

  const account = await prisma.instagramAccount.findFirstOrThrow({
    where: { username: "poppycoding" },
  });

  const conversations = await getRecentConversationMessages(
    {
      accessToken: decryptToken(account.accessToken),
      unifiedLogin: account.metaLogin === "UNIFIED",
    },
    account.instagramId
  );

  for (const conversation of conversations) {
    for (const m of conversation.messages?.data ?? []) {
      if (!m.from?.id || m.from.id === account.instagramId)
        continue;

      const at = Date.parse(m.created_time ?? "");
      if (!Number.isFinite(at) || Date.now() - at > 3600000)
        continue;

      const logs = await prisma.dmLog.findMany({
        where: {
          instagramAccountId: account.id,
          commenterId: m.from.id,
        },
        include: { automation: true },
        orderBy: { createdAt: "desc" },
        take: 20,
      });

      console.log("\nRecent interaction:", m.created_time);
      console.log("Matching recipient logs:", logs.length);

      for (const log of logs) {
        const a = log.automation;
        const field = Object.keys(a).find(
          k => /openingDm.*Button/i.test(k)
        );
        const label = field
          ? String(Reflect.get(a, field) ?? "")
          : "";

        console.log({
          campaign: a.name,
          status: log.status,
          active: a.isActive,
          openingEnabled: a.openingDmEnabled,
          requireFollow: a.requireFollow,
          buttonMatches: label.slice(0, 20).trim().toLowerCase()
            === (m.message ?? "").trim().toLowerCase(),
          numericCommentId: /^\d+$/.test(log.commentId),
          openingAgeHours: log.dmSentAt
            ? (at - log.dmSentAt.getTime()) / 3600000
            : null,
        });
      }
    }
  }
}

main().catch(e => console.error(e.message))
  .finally(() => prisma.$disconnect());
