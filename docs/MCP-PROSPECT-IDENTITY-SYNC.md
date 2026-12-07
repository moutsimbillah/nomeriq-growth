# Prospect identity cache synchronization

## Least privilege

The synchronization client needs only **`research:read`** for `list_prospect_identities` and authoritative `check_duplicate`. To reconcile export totals against `report_progress.overall`, it additionally needs **`progress:read`**. These two read scopes are the minimum for the complete workflow. It does not need `research:write`, `drafts:write`, email/conversation/folder/follow-up permissions, campaign permissions, or unrelated workspace access. The normal default key grants more than this workflow needs; select only the required read scopes when creating a dedicated key.

The MCP tool is read-only, paged, and bounded (`limit` 1–500, default 100). The authoritative cross-tool count remains `report_progress.overall`.

## Initial full export

1. Create a temporary cache and call `list_prospect_identities` without `cursor` or `checkpoint`.
2. Keep `sync_checkpoint` from this first response. Follow each `next_cursor` until `has_more` is false and `next_cursor` is null. The current cursor is a compact `p2.<UUID>.<count>.<time>` keyset token; do not edit it. Previously issued valid v1 cursors remain accepted during transition.
3. Upsert each record by immutable `id`. Include archived, rejected, unqualified, and linked duplicate records; they still matter for duplicate screening.
4. Verify unique IDs, that pages terminate, `returned_count` equals page record count, and the exported count is reconciled with the authoritative `report_progress.overall` total (which includes all saved prospects; a concurrent delete/create may explain a boundary difference).
5. Atomically replace the active local cache only after validation. Persist the first-page `sync_checkpoint` only with that completed cache.
6. To converge changes made while full pagination was underway, run incremental sync from that checkpoint immediately after the full export completes.

The full traversal is deterministic keyset pagination, not a held database snapshot. A change-log watermark plus post-export incremental reconciliation converges concurrent source-record creates, edits, related identity changes and deletes without keeping transactions open across MCP calls. This server-side convergence does not make concurrent local cache writers safe. Allow only one synchronization writer per local cache and serialize full exports and incrementals under a single lock. Shared Hermes research subagents consume the centralized identity file read-only; they do not launch their own exports or syncs. If a client cannot guarantee a single writer, use generation/checkpoint compare-and-swap: apply pages in order and commit only if the cache generation/checkpoint still matches the value observed at batch start; otherwise discard and replay from the newer state. A slower full export must never replace a cache already advanced by a newer sync. A change-log watermark plus post-export incremental reconciliation converges concurrent creates, edits, related identity changes and deletes without keeping transactions open across MCP calls.

## Incremental refresh and recovery

Only one writer per cache may sync at a time. Call `list_prospect_identities` with `{checkpoint: "<completed decimal checkpoint>"}`. Apply every returned `changes[]` entry idempotently by `id`: `operation: "upsert"` replaces the cached record with `record`; `operation: "delete"` removes it. Follow `next_cursor` until the final page, passing the same original `checkpoint` alongside each incremental cursor. The page cursor keeps the original checkpoint and fixed batch watermark; replay a page after a restart if necessary. Do not advance the durable checkpoint on an intermediate page. Once every page through the fixed watermark is applied to the staged cache, atomically replace the active cache and persist the final response's `checkpoint` in the same local transaction/commit.

If a run is interrupted, discard or retain the staged batch and replay from the last completed checkpoint; idempotent upserts/removals make replay safe. An `invalid_checkpoint`, unsupported cursor, or local-cache integrity failure means discard the staged work and perform a fresh full export. The change log is append-only in the initial release (no checkpoint expiration/compaction is currently implemented).

Use one locally scheduled task only if the client environment supports it; never run more than one scheduler/manual sync writer for the same cache. Shared research subagents read the existing identity file without additional MCP calls. Growth does not control external agent schedules or filesystem permissions. Periodically perform a complete export and count reconciliation to detect client-side corruption.

## Change-log retention and resynchronization policy

The initial release retains identity-change events indefinitely: there is no time-to-live, compaction, or checkpoint expiration. Do not prune or rewrite the change log. At least monthly, record feed-table/index size, event count and 30-day growth, database free-space headroom, and backup-storage headroom. Escalate before projected 90-day feed and backup growth consumes half of available headroom; do not address growth by deleting events.

Run a complete export and authoritative count reconciliation at least once every 30 days, and immediately after an `invalid_checkpoint`, unsupported cursor, unknown checkpoint, or local-cache integrity failure. Stage the full export, validate unique IDs and counts, fetch incremental changes from its initial watermark, then atomically publish the cache and completed checkpoint together. If any future retention change is approved, it must add a server-enforced minimum retained sequence and reject older checkpoints with `invalid_checkpoint`; clients then perform the same atomic full resynchronization. Retention/compaction itself requires a separately reviewed additive migration and explicit release approval.

## Security and duplicate protection

The cache is only a preliminary local filter. A missing cached identity never proves a candidate is new. Always use Growth's authoritative `check_duplicate` before deep qualification; `save_prospect` repeats server-side locked duplicate checks and database protections. Never auto-merge fuzzy matches. This tool exports identity fields only, not private notes, conversations, drafts, credentials or research contents.
