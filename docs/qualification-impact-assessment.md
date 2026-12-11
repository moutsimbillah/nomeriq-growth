# Qualification policy impact assessment

**Snapshot:** 11 December 2026, 10:26 PK / 05:26 UTC (live read-only production count refresh)
**Policy:** `lead-rules-2026-12-11`

## Result

The live production identity snapshot and `report_progress` both returned 753 prospects. A read-only aggregate evidence query found:

| Record group | Count |
| --- | ---: |
| Already qualified under the current policy version | 0 |
| Newly eligible candidates with both source-paired mandatory facts, pending current-policy reassessment | 170 |
| Disqualified: signal-selling evidence present, but published business email missing or unverified | 1 |
| Disqualified: both mandatory facts missing or unknown | 581 |
| Disqualified: email evidence present, but signal-selling evidence missing or unverified | 0 |
| Evidence-paired records held out by archive, duplicate, rejection or founder decision | 1 |

The categories total 753. The 582 records lacking at least one mandatory fact are disqualified under the corrected binary policy, regardless of a legacy status label. The 170 complete evidence-pair records are **candidates**, not records reclassified or qualified by this change. The evidence pre-dates this policy version. The new qualified-target predicate requires a current-version assessment, so historical records do not count toward targets or become eligible for outreach until they are reviewed and a new assessment is recorded under the new policy. One evidence-paired record is separately held out by existing integrity or founder controls. The query returned aggregate counts only; no prospect rows were read or changed.

The currently connected production `report_progress` endpoint also reports 683 legacy verified records and 166 qualified-target records under its deployed rules. The production `get_instructions` endpoint still contains the older website, market, activity, pricing and audience criteria. Those legacy totals do not mean 166 records satisfy the corrected binary policy; production has not received this branch, and none of the records was changed. The latest identity snapshot confirms the total only. The evidence buckets above remain the result of the separate same-day aggregate query, not a new per-record review.

## Method and limits

The query grouped on each prospect's latest assessment and checked for `present` `paid_signals` and `email` findings. The email finding's source URL had to match a persisted email source URL, and the email source could not be founder-entered. Mandatory-evidence categories are based on those findings; the one complete-pair hold combines existing archive, duplicate-link, rejection or founder-decision protections. This is a conservative candidate estimate; it does not certify that old sources still resolve or are attributable under the corrected policy. New-policy qualification requires current evidence validation by the normal assessment workflow.

No historical assessment, status, email, draft, conversation, founder override or research record was edited, deleted or reclassified. No migration or production deployment was performed.

## Reconciliation required before reclassification

See [qualification reconciliation plan](qualification-reconciliation-plan.md). It is a proposed review procedure, not an approved or executable migration.
