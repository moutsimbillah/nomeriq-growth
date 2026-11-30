export type CampaignExecutionOutcome =
  | "queued"
  | "processing"
  | "accepted"
  | "sandbox"
  | "uncertain"
  | "bounced"
  | "failed"
  | "skipped"
  | "unclassified";

export interface CampaignExecutionCounts {
  total: number;
  queued: number;
  processing: number;
  accepted: number;
  sandbox: number;
  uncertain: number;
  bounced: number;
  failed: number;
  skipped: number;
  unclassified: number;
}

export interface CampaignExecutionOutcomeRow {
  itemStatus: string;
  sendStatus: string | null;
  count: string | number;
}

export function emptyCampaignExecutionCounts(): CampaignExecutionCounts {
  return {
    total: 0,
    queued: 0,
    processing: 0,
    accepted: 0,
    sandbox: 0,
    uncertain: 0,
    bounced: 0,
    failed: 0,
    skipped: 0,
    unclassified: 0,
  };
}

/** Prefer the outbound ledger's delivery evidence over the coarser campaign-item state. */
export function classifyCampaignExecutionOutcome(
  itemStatus: string,
  sendStatus: string | null,
): CampaignExecutionOutcome {
  if (sendStatus === "uncertain") return "uncertain";
  if (sendStatus === "bounced") return "bounced";
  if (sendStatus === "accepted") return "accepted";
  if (sendStatus === "sandbox") return "sandbox";
  if (sendStatus === "failed") return "failed";
  if (sendStatus === "blocked") return "skipped";
  if (itemStatus === "failed") return "failed";
  if (itemStatus === "skipped") return "skipped";
  if (itemStatus === "sending") return "processing";
  if (itemStatus === "queued") return "queued";
  return "unclassified";
}

/** Fold grouped database rows into disjoint buckets whose sum reconciles to the selection. */
export function summarizeCampaignExecutionOutcomes(
  rows: CampaignExecutionOutcomeRow[],
): CampaignExecutionCounts {
  const summary = emptyCampaignExecutionCounts();
  for (const row of rows) {
    const count = Math.max(0, Number(row.count) || 0);
    const outcome = classifyCampaignExecutionOutcome(row.itemStatus, row.sendStatus);
    summary[outcome] += count;
    summary.total += count;
  }
  return summary;
}
