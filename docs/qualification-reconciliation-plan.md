# Qualification reconciliation and rollback plan — draft for review

**Status:** Proposed; not approved for execution.
**Policy version:** `lead-rules-2026-12-11`

This plan describes how historical records could be reconsidered after the corrected qualification policy and its impact assessment are reviewed. It does not authorize a data migration, bulk reassessment, outreach, or production deployment.

The live read-only production count refresh at 2026-12-11 05:26 UTC confirms 753 records. The separate aggregate evidence snapshot groups them as 170 source-paired candidates pending current-policy review, 582 disqualified for missing or unknown mandatory evidence, and 1 complete-evidence record held by integrity or founder controls. The currently deployed endpoint reports 166 target-counted records under its older rules; that figure does not establish qualification under this policy. No record is automatically promoted by these counts.

## Proposed sequence

1. Review and approve the implementation, the [read-only impact assessment](qualification-impact-assessment.md), and this plan. Resolve any review findings before scheduling production work.
2. Before any write, take and verify the normal production database backup and capture a timestamped aggregate baseline for prospect IDs/counts, latest assessment IDs and versions, qualification statuses, founder overrides, duplicate links, suppression/opt-out state, drafts, conversations, and research jobs.
3. Reconcile candidates individually using current attributable public sources. Confirm commercial trading-signal sales and a publicly published business email, with source URL and observation date for each. Unknown or unverifiable mandatory evidence remains disqualified. Never infer an email.
4. Preview the proposed additions and exclusions as counts and an auditable candidate list for founder review. Preserve founder rejections and explicit disqualification decisions unless the founder explicitly changes them. Resolve duplicate identities before counting.
5. If approved, use a separately reviewed and approved reconciliation implementation to append new policy-version assessment rows. The current duplicate-save path preserves existing records and does not append an assessment to them, so this capability must be designed and reviewed before any historical reassessment. Do not overwrite or delete historical assessments, drafts, conversations, overrides, suppression, opt-out, or research history. Recalculate qualified targets from the latest assessment under the current policy.
6. Reconcile post-write aggregate counts against the approved preview and the backup baseline. Keep a durable audit of the actor, policy version, provenance, sources, timestamps, changes, and reconciliation result.

## Safety and rollback

Do not perform bulk status updates or database rewrites. The preferred correction is append-only reassessment. If a batch produces an incorrect current assessment, stop target use and outreach for affected records, preserve the erroneous row for audit, and append a corrected assessment after review. Restore from backup only under the separately approved operational recovery procedure; never erase intervening history to simulate rollback.

Existing duplicate prevention, evidence-source integrity, suppression, opt-out, sending authorization, and founder approval controls remain active throughout. No historical record should count or enter outreach solely because it had a prior `verified` label.
