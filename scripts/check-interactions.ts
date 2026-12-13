import { prisma } from "../lib/db/client";
import { decryptToken } from "../lib/meta/oauth";
import { getRecentConversationMessages } from "../lib/meta/client";

async function main() {
  const account = await prisma.instagramAccount.findFirstOrThrow({
    where: { username: "poppycoding", provider: "META" },
  });

  const conversations = await getRecentConversationMessages(
    {
      accessToken: decryptToken(account.accessToken),
      unifiedLogin: account.metaLogin === "UNIFIED",
    },
    account.instagramId,
    { conversations: 15, messagesPer: 10 }
  );

  for (const conversation of conversations) {
    console.log("\n--- Conversation ---");

    for (const message of conversation.messages?.data ?? []) {
      console.log(JSON.stringify({
        direction: message.from?.id === account.instagramId
          ? "OUTGOING" : "INCOMING",
        time: message.created_time,
        text: message.message ?? null,
      }));
    }
  }
}

main()
  .catch(error => console.error(
    error instanceof Error ? error.message : String(error)
  ))
  .finally(() => prisma.$disconnect());
