import { getDb } from "@/lib/db/client";
import { recordCampaignExecutionEvent } from "./campaign-execution-telemetry";

/** Recover only abandoned work while holding the campaign's durable execution claim. */
export async function recoverStrandedCampaignItems(
  campaignId?: string,
  ownerRunId?: string,
): Promise<{ requeued: number; reconciled: number; held: number; sent: number; failed: number; skipped: number }> {
  if (ownerRunId && !campaignId) throw new Error("A campaign ID is required with an execution owner.");
  const db = await getDb();
  const totals = { requeued: 0, reconciled: 0, held: 0, sent: 0, failed: 0, skipped: 0 };
  const candidates = await db.query<any>(
    `SELECT ci.id, ci.campaign_id, ci.draft_id, ci.updated_at, c.status AS campaign_status
       FROM campaign_items ci JOIN campaigns c ON c.id = ci.campaign_id
       LEFT JOIN campaign_execution_claims cl ON cl.campaign_id = ci.campaign_id
      WHERE ci.status = 'sending'
        AND (($2::uuid IS NULL AND (cl.campaign_id IS NULL OR cl.lease_expires_at <= now()))
          OR ($2::uuid IS NOT NULL AND cl.run_id = $2 AND cl.lease_expires_at > now()
              AND ci.updated_at <= cl.claimed_at))
        AND ($1::uuid IS NULL OR ci.campaign_id = $1)
      ORDER BY ci.updated_at ASC`,
    [campaignId ?? null, ownerRunId ?? null],
  );

  for (const candidate of candidates.rows) {
    const recovered = await db.transaction(async (tx) => {
      const claim = await tx.query<any>(
        `SELECT run_id, lease_expires_at, claimed_at FROM campaign_execution_claims
          WHERE campaign_id = $1 FOR UPDATE`,
        [candidate.campaign_id],
      );
      const currentClaim = claim.rows[0];
      if (ownerRunId) {
        if (
          currentClaim?.run_id !== ownerRunId ||
          new Date(currentClaim.lease_expires_at).getTime() <= Date.now() ||
          new Date(candidate.updated_at).getTime() > new Date(currentClaim.claimed_at).getTime()
        ) return null;
      } else if (currentClaim && new Date(currentClaim.lease_expires_at).getTime() > Date.now()) {
        return null;
      }

      const campaign = await tx.query<any>(`SELECT status FROM campaigns WHERE id = $1 FOR UPDATE`, [candidate.campaign_id]);
      if (campaign.rows[0]?.status !== "active") return null;
      const item = await tx.query<any>(
        `SELECT id FROM campaign_items WHERE id = $1 AND status = 'sending' FOR UPDATE`,
        [candidate.id],
      );
      if (!item.rows.length) return null;

      const evidence = await tx.query<any>(
        `SELECT id, status, transport_message_id FROM outbound_sends
          WHERE draft_id = $1 AND campaign_id = $2 LIMIT 1 FOR UPDATE`,
        [candidate.draft_id, candidate.campaign_id],
      );
      const attempt = await tx.query<any>(
        `SELECT id, status, message_id FROM campaign_send_attempts
          WHERE item_id = $1 ORDER BY attempt_number DESC LIMIT 1 FOR UPDATE`,
        [candidate.id],
      );
      const sendRow = evidence.rows[0];
      const attemptRow = attempt.rows[0];
      const sendStatus = sendRow?.status as string | undefined;
      const attemptStatus = attemptRow?.status as string | undefined;

      if (["accepted", "sandbox"].includes(sendStatus ?? "") || ["accepted", "sandbox"].includes(attemptStatus ?? "")) {
        const deliveredStatus = sendStatus === "accepted" || attemptStatus === "accepted" ? "accepted" : "sandbox";
        if (sendRow) {
          await tx.query(
            `UPDATE outbound_sends SET status = $2,
               transport_message_id = COALESCE(transport_message_id, $3),
               completed_at = COALESCE(completed_at, now()), error = NULL
             WHERE id = $1`,
            [sendRow.id, deliveredStatus, attemptRow?.message_id ?? null],
          );
        }
        await tx.query(`UPDATE campaign_items SET status = 'sent', error = NULL, updated_at = now() WHERE id = $1`, [candidate.id]);
        return {
          count: "reconciled" as const,
          bucket: "sent" as const,
          event: { runId: ownerRunId, campaignId: candidate.campaign_id, itemId: candidate.id, draftId: candidate.draft_id, eventType: "item_recovered_sent", stage: "recovery", action: "reconcile", reasonCode: deliveredStatus },
        };
      }

      if (sendStatus === "sending" || sendStatus === "queued" || sendStatus === "uncertain" || attemptRow) {
        const error = "Send outcome requires manual review; recovery will not resend.";
        if (sendRow && sendStatus === "queued" && attemptStatus !== "running" && attemptStatus !== "uncertain") {
          await tx.query(
            `UPDATE outbound_sends SET status = 'blocked', queued_at = NULL, error = $2, completed_at = now()
              WHERE id = $1 AND status = 'queued'`,
            [sendRow.id, "Stale campaign queue held for manual review."],
          );
        } else if (sendRow && (sendStatus === "sending" || sendStatus === "uncertain" || attemptStatus === "running" || attemptStatus === "uncertain")) {
          await tx.query(
            `UPDATE outbound_sends SET status = 'uncertain', error = $2, completed_at = now()
              WHERE id = $1 AND status IN ('sending', 'queued', 'failed', 'blocked', 'uncertain')`,
            [sendRow.id, error],
          );
        }
        if (attemptRow && attemptStatus === "running") {
          await tx.query(
            `UPDATE campaign_send_attempts SET status = 'uncertain', finished_at = now(),
               error_code = 'execution_interrupted', error_summary = $2 WHERE id = $1 AND status = 'running'`,
            [attemptRow.id, error],
          );
        }
        await tx.query(
          `UPDATE campaign_items SET status = 'failed', error = $2, updated_at = now() WHERE id = $1`,
          [candidate.id, error],
        );
        return {
          count: "held" as const,
          bucket: "failed" as const,
          event: { runId: ownerRunId, campaignId: candidate.campaign_id, itemId: candidate.id, draftId: candidate.draft_id, eventType: "campaign_waiting", stage: "recovery", action: "hold", reasonCode: sendStatus === "queued" ? "stale_queued_ledger" : "interrupted_send_requires_review", reason: error, nextAction: "Review the mailbox Sent folder before any manual retry." },
        };
      }

      if (sendStatus || attemptStatus) {
        const blocked = sendStatus === "blocked" || attemptStatus === "blocked";
        await tx.query(
          `UPDATE campaign_items SET status = $2, error = $3, updated_at = now() WHERE id = $1`,
          [candidate.id, blocked ? "skipped" : "failed", blocked ? "The send was blocked before delivery." : "A prior send failed; review before retrying."],
        );
        return {
          count: "reconciled" as const,
          bucket: blocked ? "skipped" as const : "failed" as const,
          event: { runId: ownerRunId, campaignId: candidate.campaign_id, itemId: candidate.id, draftId: candidate.draft_id, eventType: blocked ? "item_skipped" : "item_failed", stage: "recovery", action: blocked ? "skip" : "hold", reasonCode: blocked ? "prior_send_blocked" : "prior_send_failed" },
        };
      }

      await tx.query(`UPDATE campaign_items SET status = 'queued', error = NULL, updated_at = now() WHERE id = $1`, [candidate.id]);
      return {
        count: "requeued" as const,
        event: { runId: ownerRunId, campaignId: candidate.campaign_id, itemId: candidate.id, draftId: candidate.draft_id, eventType: "item_recovered_queued", stage: "recovery", action: "requeue", reasonCode: "no_send_attempt" },
      };
    });

    if (!recovered) continue;
    totals[recovered.count] += 1;
    if (recovered.bucket === "sent" || recovered.bucket === "failed" || recovered.bucket === "skipped") {
      totals[recovered.bucket] += 1;
    }
    await recordCampaignExecutionEvent(recovered.event);
  }
  return totals;
}
