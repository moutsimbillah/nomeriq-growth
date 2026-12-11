import { LEAD_RULES_VERSION, type LeadModel } from "./model";

/**
 * Qualification is binary and assessment-backed: verified paid signal-selling
 * evidence plus a verified published business email. Tier and enrichment never
 * participate. Duplicate links, founder rejection and archive state are kept as
 * separate integrity/operational exclusions in the SQL target predicate.
 */
export function isQualifiedTargetModel(model: Pick<LeadModel, "eligibility" | "findings" | "rulesVersion">): boolean {
  return model.rulesVersion === LEAD_RULES_VERSION && model.eligibility === "eligible" &&
    model.findings.some(f => f.area === "paid_signals" && f.verdict === "present") &&
    model.findings.some(f => f.area === "email" && f.verdict === "present");
}

/**
 * The single SQL predicate every qualified-target reader uses, over one `prospects` row aliased
 * `alias`. It uses only EXISTS/scalar subqueries — never a join — so several emails, several
 * assessments or several overrides on one lead can never multiply that lead in a count.
 */
export function qualifiedTargetPredicateSql(alias = "p"): string {
  if (!/^[a-z_][a-z0-9_]*$/.test(alias)) throw new Error("Invalid SQL alias for the qualified-target predicate.");
  return `(${alias}.archived_at IS NULL
    AND ${alias}.qualification_status <> 'rejected'
    AND NOT EXISTS (SELECT 1 FROM prospect_duplicate_links qt_d
      WHERE qt_d.prospect_id = ${alias}.id AND qt_d.restored_at IS NULL)
    AND EXISTS (
      SELECT 1 FROM prospect_assessments qt_a
      WHERE qt_a.prospect_id = ${alias}.id
        AND qt_a.rules_version = '${LEAD_RULES_VERSION}'
        AND qt_a.eligibility = 'eligible'
        AND coalesce((SELECT CASE WHEN qo.decision='set' THEN qo.value #>> '{}' END
          FROM prospect_assessment_overrides qo
          WHERE qo.prospect_id=${alias}.id AND qo.field_name='eligibility'
          ORDER BY qo.decided_at DESC, qo.write_seq DESC LIMIT 1),'eligible') = 'eligible'
        AND qt_a.id = (SELECT a.id FROM prospect_assessments a WHERE a.prospect_id = ${alias}.id
          ORDER BY a.assessed_at DESC, a.created_at DESC, a.id DESC LIMIT 1)
        AND EXISTS (SELECT 1 FROM jsonb_array_elements(qt_a.findings) f
          WHERE f->>'area' = 'paid_signals' AND f->>'verdict' = 'present')
        AND EXISTS (SELECT 1 FROM jsonb_array_elements(qt_a.findings) f
          JOIN prospect_emails qt_match ON qt_match.prospect_id = ${alias}.id
          WHERE f->>'area' = 'email' AND f->>'verdict' = 'present'
            AND f->>'sourceUrl' = qt_match.source_url
            AND qt_match.source_type <> 'founder_entered')
    )
    AND EXISTS (SELECT 1 FROM prospect_emails qt_e
      WHERE qt_e.prospect_id = ${alias}.id AND qt_e.source_type <> 'founder_entered')
  )`;
}

export function qualifiedTargetCountSql(jobRef: string): string {
  return `(SELECT count(*) FROM prospects qt_p
    WHERE qt_p.research_job_id = ${jobRef} AND ${qualifiedTargetPredicateSql("qt_p")})`;
}
