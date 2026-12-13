import { createDMWorker } from "@/lib/queue/dm-worker";
import { recordWorkerHeartbeat } from "@/lib/ops/worker-health";
import { reconcileComments } from "@/lib/polling/comment-reconciler";
import { reconcileMessages } from "@/lib/polling/message-reconciler";
import { attachPendingNextReels } from "@/lib/automation/attach-next-reel";
import os from "node:os";

const worker = createDMWorker();
const startedAt = new Date().toISOString();
const HEARTBEAT_INTERVAL_MS = 30_000;
// Polling safety net for comments that webhooks miss. Runs in the worker because
// it must fire every few minutes and Vercel's free crons only run once a day.
const POLL_INTERVAL_MS = Number(
  process.env.COMMENT_POLL_INTERVAL_MS ?? 5 * 60_000
);

console.log("[DM Worker] Started");

async function heartbeat() {
  try {
    await recordWorkerHeartbeat({
      pid: process.pid,
      hostname: os.hostname(),
      startedAt,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown error";
    console.error("[DM Worker] Heartbeat failed:", message);
  }
}

void heartbeat();
const heartbeatTimer = setInterval(() => void heartbeat(), HEARTBEAT_INTERVAL_MS);

async function poll() {
  try {
    const attached = await attachPendingNextReels();
    if (attached.bound > 0 || attached.failedAccounts > 0) {
      console.log("[DM Worker] Next-reel attachment:", attached);
    }
    await reconcileComments();
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown error";
    console.error("[DM Worker] Comment reconciliation failed:", message);
  }
}

// Kick off one sweep shortly after boot, then on a fixed interval.
setTimeout(() => void poll(), 10_000);
const pollTimer = setInterval(() => void poll(), POLL_INTERVAL_MS);

// DM / story-reply safety net for when Meta does not deliver the messages
// webhook. Cheap (one small read per account), so it runs more often than the
// comment sweep. Set DM_POLL_INTERVAL_MS=0 to turn it off.
const DM_POLL_INTERVAL_MS = Number(process.env.DM_POLL_INTERVAL_MS ?? 60_000);
let dmPolls = 0;
let dmPolling = false;
async function pollMessages() {
  if (dmPolling) return;
  dmPolling = true;
  try {
    const stats = await reconcileMessages();
    dmPolls += 1;
    for (const s of stats) {
      // Always report the first sweep so a deploy shows whether DMs are visible.
      if (dmPolls === 1 || s.enqueued > 0 || s.errors.length > 0) {
        console.log("[DM Worker] DM sweep:", JSON.stringify(s));
      }
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown error";
    console.error("[DM Worker] DM reconciliation failed:", message);
  } finally {
    dmPolling = false;
  }
}
const dmPollTimer =
  DM_POLL_INTERVAL_MS > 0
    ? (setTimeout(() => void pollMessages(), 15_000),
      setInterval(() => void pollMessages(), DM_POLL_INTERVAL_MS))
    : null;

async function shutdown(signal: string) {
  console.log(`[DM Worker] ${signal} received, closing worker`);
  clearInterval(heartbeatTimer);
  clearInterval(pollTimer);
  if (dmPollTimer) clearInterval(dmPollTimer);
  await worker.close();
  process.exit(0);
}

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
