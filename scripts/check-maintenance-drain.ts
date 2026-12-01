import { createHash } from "node:crypto";
import { closeDb, getDb } from "../src/lib/db/client";
import { classifyDatabaseTarget } from "./database-target";
import { countUnconfirmedSentCopies } from "./maintenance-drain-query";
import type { DrainSnapshot } from "./growth-maintenance-workflows";

function digestIds(ids: string[]): string {
  return createHash("sha256").update(ids.join("\n")).digest("hex");
}

async function main(): Promise<void> {
  if (classifyDatabaseTarget(process.env.DATABASE_URL) !== "approved_local_growth") {
    throw new Error("DATABASE_TARGET_REFUSED");
  }
  process.env.AUTO_MIGRATE = "false";
  const db = await getDb();
  try {
    const snapshot = await db.transaction(async (tx) => {
      await tx.exec("SET TRANSACTION READ ONLY");
      await tx.exec("SET LOCAL statement_timeout = '10s'");
      const [activeOutbound, uncertainOutbound, unresolvedSentCopies, activeItems, activeCampaigns, queuedOutbound, queuedItems] = await Promise.all([
        tx.query<{ count: number }>("SELECT count(*)::int AS count FROM outbound_sends WHERE status = 'sending'"),
        tx.query<{ count: number }>("SELECT count(*)::int AS count FROM outbound_sends WHERE status = 'uncertain'"),
        countUnconfirmedSentCopies(tx),
        tx.query<{ count: number }>("SELECT count(*)::int AS count FROM campaign_items WHERE status = 'sending'"),
        tx.query<{ count: number }>("SELECT count(*)::int AS count FROM campaigns WHERE status = 'active'"),
        tx.query<{ token: string }>("SELECT id::text || ':' || coalesce(queued_at::text, '') AS token FROM outbound_sends WHERE status = 'queued' ORDER BY id"),
        tx.query<{ token: string }>("SELECT id::text || ':' || campaign_id::text || ':' || draft_id::text || ':' || position::text AS token FROM campaign_items WHERE status = 'queued' ORDER BY id"),
      ]);
      return {
        activeOutboundSends: Number(activeOutbound.rows[0]?.count ?? 0),
        uncertainOutboundSends: Number(uncertainOutbound.rows[0]?.count ?? 0),
        unresolvedSentCopies,
        activeCampaignItems: Number(activeItems.rows[0]?.count ?? 0),
        activeCampaigns: Number(activeCampaigns.rows[0]?.count ?? 0),
        queuedOutboundCount: queuedOutbound.rows.length,
        queuedOutboundDigest: digestIds(queuedOutbound.rows.map((row) => row.token)),
        queuedCampaignItemCount: queuedItems.rows.length,
        queuedCampaignItemDigest: digestIds(queuedItems.rows.map((row) => row.token)),
      } satisfies Omit<DrainSnapshot, "activeTcpEntries" | "activeServices">;
    });
    console.log(JSON.stringify(snapshot));
  } finally {
    await closeDb();
  }
}

void main().catch((error: unknown) => {
  const code = error instanceof Error && /^[A-Z0-9_]+$/.test(error.message)
    ? error.message
    : "DRAIN_DATABASE_READ_FAILED";
  console.error(`REFUSING: ${code}`);
  process.exitCode = 1;
});
