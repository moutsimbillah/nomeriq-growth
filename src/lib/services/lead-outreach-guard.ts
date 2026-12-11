import { getDb, type DbClient } from "@/lib/db/client";
import { AppError } from "@/lib/utils";
import { qualifiedTargetPredicateSql } from "@/lib/leads/qualified-target";

export interface LeadOutreachBlock { code: "alternative_contact_only" | "excluded_lead" | "unqualified_lead"; reason: string }

const UNQUALIFIED: LeadOutreachBlock = {
  code: "unqualified_lead",
  reason: "This prospect lacks verified evidence of both commercial signal selling and a publicly published business email. Verify both before preparing or sending outreach.",
};
const FOUNDER_DISQUALIFIED: LeadOutreachBlock = {
  code: "excluded_lead",
  reason: "The founder has disqualified this prospect. Its records remain available for research history, but outreach stays blocked.",
};

/** Outreach uses the same binary evidence predicate as qualified-target counts. */
export async function getLeadOutreachBlock(prospectId: string, client?: DbClient): Promise<LeadOutreachBlock | null> {
  const db = client ?? await getDb();
  const row = (await db.query<{ qualified: boolean; founder_disqualified: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM prospects p WHERE p.id=$1 AND ${qualifiedTargetPredicateSql("p")}) AS qualified,
      (EXISTS (SELECT 1 FROM prospect_assessments a WHERE a.prospect_id=$1 AND a.id=(SELECT al.id FROM prospect_assessments al WHERE al.prospect_id=$1 ORDER BY al.assessed_at DESC,al.created_at DESC,al.id DESC LIMIT 1) AND a.source_kind='founder' AND a.eligibility='excluded')
       OR coalesce((SELECT CASE WHEN o.decision='set' THEN o.value #>> '{}' END FROM prospect_assessment_overrides o WHERE o.prospect_id=$1 AND o.field_name='eligibility' ORDER BY o.decided_at DESC,o.write_seq DESC LIMIT 1),'eligible')='excluded') AS founder_disqualified`,
    [prospectId],
  )).rows[0];
  if (row?.founder_disqualified) return FOUNDER_DISQUALIFIED;
  return row?.qualified ? null : UNQUALIFIED;
}

export async function assertLeadOutreachAllowed(prospectId: string, client?: DbClient): Promise<void> {
  const block = await getLeadOutreachBlock(prospectId, client);
  if (block) throw new AppError(block.reason, 409, block.code);
}

export async function getLeadOutreachBlocksBatch(prospectIds: string[], client?: DbClient): Promise<Map<string, LeadOutreachBlock | null>> {
  const result = new Map<string, LeadOutreachBlock | null>();
  if (!prospectIds.length) return result;
  const db = client ?? await getDb();
  const rows = (await db.query<{ prospect_id: string; qualified: boolean; founder_disqualified: boolean }>(
    `SELECT p.id::text AS prospect_id, ${qualifiedTargetPredicateSql("p")} AS qualified,
       ((SELECT a.source_kind='founder' AND a.eligibility='excluded' FROM prospect_assessments a WHERE a.prospect_id=p.id ORDER BY a.assessed_at DESC,a.created_at DESC,a.id DESC LIMIT 1)
        OR coalesce((SELECT CASE WHEN o.decision='set' THEN o.value #>> '{}' END FROM prospect_assessment_overrides o WHERE o.prospect_id=p.id AND o.field_name='eligibility' ORDER BY o.decided_at DESC,o.write_seq DESC LIMIT 1),'eligible')='excluded') AS founder_disqualified
     FROM prospects p WHERE p.id=ANY($1::uuid[])`,
    [prospectIds],
  )).rows;
  for (const row of rows) result.set(row.prospect_id, row.founder_disqualified ? FOUNDER_DISQUALIFIED : row.qualified ? null : UNQUALIFIED);
  for (const id of prospectIds) if (!result.has(id)) result.set(id, UNQUALIFIED);
  return result;
}
