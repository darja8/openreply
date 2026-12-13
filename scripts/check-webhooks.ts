import { prisma } from "../lib/db/client";
import { decryptToken } from "../lib/meta/oauth";
import { getMetaGraphApiVersion } from "../lib/env";

async function main() {
  const accounts = await prisma.instagramAccount.findMany({
    where: { provider: "META" },
  });

  for (const account of accounts) {
    console.log("\n================================");
    console.log("Account:", account.username);
    console.log("Instagram ID:", account.instagramId);
    console.log("Login type:", account.metaLogin);

    try {
      const token = decryptToken(account.accessToken);
      const host = account.metaLogin === "UNIFIED"
        ? "graph.facebook.com"
        : "graph.instagram.com";

      const version = getMetaGraphApiVersion();
      const url = `https://${host}/${version}/${account.instagramId}/subscribed_apps`;

      const response = await fetch(url, {
        headers: {
          Authorization: `Bearer ${token}`,
        },
      });

      const result = await response.json();

      console.log("HTTP status:", response.status);
      console.log(
        JSON.stringify(result, null, 2).replaceAll(token, "[REDACTED]")
      );
    } catch {
      console.log("Unable to check subscription.");
    }
  }
}

main()
  .catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
