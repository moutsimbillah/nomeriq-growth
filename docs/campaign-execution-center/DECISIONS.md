# Campaign Execution Center — Decisions

## Confirmed
- Development is based on current local `origin/master` SHA `e78ffaf1998756b6048d88401c64542c20ed6572`, in a clean detached worktree. The original dirty checkout is preserved and is not the implementation target.
- Reuse `campaign_items`, `outbound_sends`, `messages`, and `campaign_run_journal`; do not add duplicate campaign journals or worker architecture.
- Treat a migration existing in the repository as source history only, not proof it is applied in production.
- Execution visibility is observational. Existing founder authorization and shared send gates remain authoritative.
- SMTP accepted, sandbox, uncertain, failed, blocked/skipped, queued and processing must remain distinguishable when the evidence supports them. Uncertain delivery is not success and is not safe for automatic retry.
- Show submitted sender/message facts from persisted message or outbound rows; distinguish them from the current sender profile.
- Worker health, last tick, stage, stall threshold and ETA must be derived from real persisted facts. No assumed cron timer cadence or simulated activity.
- Add one bounded singleton latest-cron-request record in migration 042 because the user needs tick visibility. Name and describe it as the latest application request, not worker health. Finalize conditionally by generated run ID; if a newer overlapping request replaced it, an older request cannot overwrite that newer result. A lingering `running` row means unfinished/possibly interrupted, not proof that a worker is down.
- The source route and deployment docs use GET `/api/cron/sends`. Documentation consistency does not prove a deployed timer, its installation, cadence, or future reliability.
- Do not add paid services, mailbox rotation, new sending architecture or later-phase plan scope.
- No production campaign start/approval/resume, deployment, production migration, or real outbound email is authorized.

## Open implementation decisions
- Recipient-level SMTP attempt history, item-linked execution events, multi-campaign run links, and durable per-campaign claims are implemented additively in migrations 043–046. The latest-tick table from 042 remains only an application-request observation; none of these records proves scheduler health.
- The visible-tab poll and manual refresh are display mechanisms, not worker cadence. Because the loaded production timer is stale and no trusted worker heartbeat is available, scheduler-level staleness and health remain blocked; keep them explicitly unknown.
- Detail navigation is limited to persisted overview, live state, recipients, sender counts, logs and bounded completion summary; missing source facts remain labeled unknown rather than inferred.
- Final pinned Node 22.23.3/npm 10.9.9 gate after the latest UI edit exited 0: 214 files passed (2 skipped), 2,072 tests passed (8 skipped); typecheck, build and diff-check passed. Exact-source synthetic browser verification covered the bounded completion summary, null-finish fallback and responsive widths; no production operation or email was performed.
