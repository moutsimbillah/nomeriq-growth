import type { DbClient } from "@/lib/db/client";
import { LEAD_RULES_VERSION } from "@/lib/leads/model";

/** Give outreach-policy tests a current, source-paired two-fact assessment. */
export async function addQualifiedOutreachAssessment(
  db: DbClient,
  prospectId: string,
  signalSourceUrl: string,
  emailSourceUrl: string,
): Promise<void> {
  const assessedAt = new Date().toISOString();
  const findings = [
    { area: "paid_signals", summary: "Synthetic public evidence of commercial trading-signal sales", sourceUrl: signalSourceUrl, observedAt: assessedAt, verdict: "present" },
    { area: "email", summary: "Synthetic published business contact email", sourceUrl: emailSourceUrl, observedAt: assessedAt, verdict: "present" },
  ];
  await db.query(
    `INSERT INTO prospect_assessments
      (id, prospect_id, rules_version, assessed_at, source_kind, eligibility, tier, findings, provenance_key)
     VALUES (gen_random_uuid(), $1, $2, $3, 'research', 'eligible', 'other', $4::jsonb, $5)`,
    [prospectId, LEAD_RULES_VERSION, assessedAt, JSON.stringify(findings), crypto.randomUUID()],
  );
  await db.query(
    `UPDATE prospects SET qualification_status='verified', verified_at=$2 WHERE id=$1`,
    [prospectId, assessedAt],
  );
}
