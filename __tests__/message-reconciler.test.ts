/**
 * DM reconciliation — keyword DMs and story replies that the messages webhook
 * never delivered are picked up from the Conversations API.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const { mockPrisma, queueAdd, readConversations } = vi.hoisted(() => ({
  mockPrisma: {
    instagramAccount: { findMany: vi.fn() },
    operationalEvent: { create: vi.fn() },
  },
  queueAdd: vi.fn(),
  readConversations: vi.fn(),
}));
vi.mock("@/lib/queue/client", () => ({
  getDMQueue: () => ({ add: queueAdd }),
  MESSAGE_JOB_NAME: "process-message",
}));
vi.mock("@/lib/instagram/provider", () => ({
  createInstagramContext: async () => ({
    provider: "META",
    accessToken: "local-test",
    unifiedLogin: true,
    instagramId: OWN,
  }),
}));
vi.mock("@/lib/meta/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/meta/client")>()),
  getRecentConversationMessages: readConversations,
}));
vi.mock("@/lib/db/client", () => ({ prisma: mockPrisma }));

import {
  messageJobId,
  reconcileMessages,
  recentInboundMessages,
} from "../lib/polling/message-reconciler";

const OWN = "17841400000000001";
const FAN = "9000000000000001";
const NOW = Date.parse("2026-12-04T12:00:00Z");
const iso = (minutesAgo: number) =>
  new Date(NOW - minutesAgo * 60_000).toISOString();

const conversations = [
  {
    id: "c1",
    updated_time: iso(1),
    messages: {
      data: [
        { id: "m3", created_time: iso(1), from: { id: OWN }, message: "auto reply" },
        { id: "m2", created_time: iso(2), from: { id: FAN }, message: " 充電 " },
        { id: "m1", created_time: iso(60), from: { id: FAN }, message: "old" },
      ],
    },
  },
  {
    id: "c2",
    updated_time: iso(120),
    messages: {
      data: [{ id: "m9", created_time: iso(120), from: { id: FAN }, message: "台中" }],
    },
  },
];

describe("recentInboundMessages", () => {
  it("keeps only recent messages from other people, oldest first", () => {
    const out = recentInboundMessages(conversations, OWN, NOW - 15 * 60_000);
    expect(out.map((m) => [m.id, m.text])).toEqual([["m2", "充電"]]);
  });

  it("skips messages without text (stickers, reactions)", () => {
    const out = recentInboundMessages(
      [{ id: "c", updated_time: iso(1), messages: { data: [{ id: "x", created_time: iso(1), from: { id: FAN } }] } }],
      OWN,
      NOW - 15 * 60_000
    );
    expect(out).toEqual([]);
  });
});

describe("reconcileMessages", () => {
  beforeEach(() => {
    queueAdd.mockReset();
    readConversations.mockReset();
    mockPrisma.operationalEvent.create.mockReset().mockResolvedValue({});
    mockPrisma.instagramAccount.findMany.mockReset().mockResolvedValue([
      { id: "acct1", instagramId: OWN, username: "imikdots", accessToken: "x", provider: "META", metaLogin: "UNIFIED", workspaceId: "w1", zernioAccountId: null },
    ]);
  });

  it("enqueues recent inbound DMs with the webhook's job id", async () => {
    readConversations.mockResolvedValue(conversations);
    const [stat] = await reconcileMessages(NOW);
    expect(stat).toMatchObject({ conversations: 2, inbound: 1, enqueued: 1 });
    expect(queueAdd).toHaveBeenCalledWith(
      "process-message",
      { instagramAccountId: OWN, accountConnectionId: "acct1", messageId: "m2", messageText: "充電", senderId: FAN },
      { jobId: messageJobId(OWN, "m2") }
    );
  });

  it("only reads accounts with an active DM-triggered campaign", async () => {
    readConversations.mockResolvedValue([]);
    await reconcileMessages(NOW);
    expect(mockPrisma.instagramAccount.findMany.mock.calls[0][0].where).toEqual({
      provider: "META",
      automations: { some: { isActive: true, dmTriggerEnabled: true } },
    });
  });

  it("records an error instead of throwing when Meta fails", async () => {
    readConversations.mockRejectedValue(new Error("boom"));
    const [stat] = await reconcileMessages(NOW);
    expect(stat.errors).toEqual(["boom"]);
    expect(queueAdd).not.toHaveBeenCalled();
  });
});
