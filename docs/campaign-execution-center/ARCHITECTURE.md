# Campaign Execution Center — Architecture

## Current base

Development targets detached `origin/master` at `e78ffaf1998756b6048d88401c64542c20ed6572`, not the original dirty checkout, which is 62 commits behind. Current source already includes migrations 035–041, pacing/autostart, `campaign_run_journal`, bounded scheduler campaign processing, and campaign controls. Never add a second execution journal or assume these migrations exist in production.

## Existing execution flow (source-verified)

1. Founder selects approved drafts or a batch and explicitly authorizes campaign creation (`POST /api/campaigns`). Creation records campaign and queued `campaign_items`; it does not send.
2. A manual campaign starts through `POST /api/campaigns/[id]/start`. Scheduled campaigns may be auto-started by the campaign runner, with `auto_started` / `auto_start_held` journal levels.
3. `GET /api/cron/sends` is CRON_SECRET-protected. The route invokes queue and campaign-runner work from persisted rows; source code does not prove that a production timer is installed or healthy.
4. `runCampaign` calls `processNextCampaignItem`; campaign item claims use row locking. The send path delegates to `sendDraft`, preserving approval, suppression, recipient, idempotency, account limits, pacing and uncertain-delivery protections.
5. `campaign_items`, `outbound_sends`, `messages`, `campaigns` and `campaign_run_journal` are the authoritative source for the UI. A message with `delivery_status=uncertain` must not be presented as SMTP accepted and must not be blindly retried.

## Data model already available

- `campaigns`: status, account, created/approved metadata, scheduled start, per-minute cap, batch size, filter snapshot, daily/minimum-interval snapshots, completion, last error and failure counter.
- `campaign_items`: campaign/draft/prospect/position, queued/sending/sent/failed/skipped state, error, creation/update timestamps.
- `outbound_sends`: unique draft/idempotency key, campaign/account/prospect, transport response and message ID, status (sending/accepted/sandbox/failed/uncertain/blocked), start/completion times.
- `messages`: submitted from/to/subject/body, delivery status, sandbox flag, campaign and draft attribution, sent time.
- `campaign_run_journal`: persistent reasoned events with item/draft links and timestamp; 038 extends its levels for scheduled starts.

## Implemented read path

- `GET /api/campaigns/[id]/execution` is editor-authorized and read-only, with bounded/paginated recipient, journal, event, run and attempt reads; validated filters/sorts; and sanitized diagnostics. It returns no mailbox credentials through telemetry.
- The service joins persisted campaign items to prospects, drafts, submitted-message snapshots, the send ledger, sender profile and campaign journal. Submitted identity/content is distinguished from current configuration/draft content; telemetry contains no bodies or raw headers.
- Disjoint counters are reconciled from persisted states: queued, processing, accepted, sandbox, uncertain, bounced, failed, skipped and unclassified. Sender attempt counts and a bounded completion summary are derived from persisted rows.
- The expandable workspace shows stage/action/wait facts, current recipient and sender provenance, configured limits, run/event/attempt history, journal search and bounded current-page CSV export. Manual refresh and visible-tab polling refresh persisted data only; API/database reachability does not prove worker health or scheduler cadence.
- Existing authorization, pacing, suppression, retry, idempotency and uncertain-delivery protections remain on the common send path. The execution center adds no send, retry or approval action.

## Runner tick observability (bounded claim)

The cron route source is `GET /api/cron/sends`; it checks `CRON_SECRET`, probes the database, processes queued sends, then runs due campaigns. The deployment runbook now matches this method, but neither source nor documentation proves that a timer is installed or meeting a cadence. The singleton latest-tick row shows only a persisted start/finish/result of the most recent cron request. A generated run ID and conditional finalization (`WHERE run_id = $id`) prevent an older overlapping request from overwriting the latest request's result. Outcomes distinguish running, succeeded, partial campaign errors and failed invocation; errors are fixed/sanitized summaries, never raw provider text or secrets. This row is not historical tick logging and is not a worker heartbeat. A `running` state with no finish is reported as unfinished (possibly running or interrupted), not as worker down. Do not claim scheduler configured, worker healthy, expected cadence, uptime, or no overlapping invocations. Keep campaign/item/send delivery facts in their existing tables.

## Migration policy

Migrations 042–046 are additive and replay-safe: 042 records only the latest cron request; 043 adds run/event/SMTP-attempt telemetry; 044 enforces campaign/item scope; 045 links one run to multiple campaigns; and 046 adds durable campaign claims. Focused replay, linkage, lease, recovery and concurrency tests pass. They are local only and are not applied in production. Application rollback leaves the additive tables in place; do not drop them. Recovery requeues only when no send/attempt evidence exists, reconciles accepted/sandbox outcomes, and holds uncertain or in-flight evidence for manual review. Do not infer production schema state from local migration files.

## Open questions / evidence limits

- Actual production timer installation, method invocation and cadence are unknown. The deployment runbook now matches the source route's `GET /api/cron/sends` method; this does not verify a deployed timer.
- No production worker or campaign state was inspected. Source flow does not establish runtime health.
- The campaign journal remains campaign-level; execution telemetry provides item/run/attempt-linked evidence for instrumented paths. Historical rows without a source-backed reason remain unknown and are labeled as such rather than backfilled by inference.
- `campaign_items.status='sending'` is a persisted state, not proof of an active SMTP attempt. Recovery consults the outbound ledger and attempt evidence; uncertain sends are held and never blindly retried.
- Final pinned Node 22.23.3/npm 10.9.9 gate exited 0: 214 files passed (2 skipped), 2,072 tests passed (8 skipped); typecheck, build and diff-check passed after the UI label change.
- Exact-source browser used a synthetic session/PGlite fixture and SHA-256 parity checks for 329 source files. The bounded summary label rendered, a synthetic response override with null `latestFinishedAt` rendered “Not recorded,” and no horizontal overflow occurred at 1365×900, 768×1024 or 390×844. The tracked fixture server was stopped and port 3223 closed. No campaign operation or email was performed.
