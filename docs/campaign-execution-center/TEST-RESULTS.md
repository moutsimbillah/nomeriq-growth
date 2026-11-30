# Campaign Execution Center — Test Results

## Current worktree baseline
- Base: `origin/master` / `e78ffaf1998756b6048d88401c64542c20ed6572` in `D:/DeepSeek Nomeirq3.5/Nomeriq CEC Work`.
- Runtime: pinned Node 22.23.3 / npm 10.9.9. `npm ci` installed isolated worktree dependencies after removing only the worktree junction that pointed into the original checkout; the target and manifests/lockfile were preserved.
- Final `npm run typecheck`: PASS (exit 0) after the final application edits.
- Final pinned gate after the last application edit: Node 22.23.3/npm 10.9.9 command `npm run typecheck && npm test && npm run build && git diff --check` exited 0. Full suite: 214 files passed, 2 skipped; 2,072 tests passed, 8 skipped (2,080 total, 662.16s). Typecheck, build and diff-check passed.
- Earlier batched results and the `text-11` correction are historical; the final pinned gate above supersedes those aggregates.
- Exact-source scratch browser: copied the final `src` tree and verified SHA-256 parity for all 329 source files (zero mismatches). `/email?tab=campaigns` used a synthetic session and PGlite fixture; same-origin health reported HTTP 200 and DB reachable. The completion summary label and persisted values rendered; a synthetic GET-response override setting only `completionSummary.latestFinishedAt` to null made the summary display “Not recorded.” DOM probes found no horizontal overflow at 1365×900 (scrollWidth 1350), 768×1024 (753), or 390×844 (390). Desktop/tablet/mobile and null-finish synthetic screenshots are under `C:/Users/Welcome/AppData/Local/hermes/profiles/growth/cache/scratch/cec-ui-final-20261130/evidence/`.
- Scope limits: no production campaign was started, no real email was sent, no migration was applied, and no production timer/worker health was verified. The null-date browser case used a response override in the synthetic fixture, not a production DB update. A persisted `sending` state is not proof of a live SMTP attempt. Historical missing reasons remain unknown rather than inferred; recovery, linkage, attempts and persisted stages are implemented and locally tested.

## Historical stale-checkout results (not current-base evidence)
On `D:/DeepSeek Nomeirq3.5/Nomeriq Leads` at `c55480ce357c490c404074b495e3a77d2515465`, the prototype typecheck and build passed; after a `text-10` type-scale failure was corrected, the full suite passed 189 files, 1 skipped; 1,745 tests passed, 7 skipped. A separate earlier full-suite process failed with the same `text-10` assertion. None of these results verifies the current origin worktree.

## Final acceptance gate
The repository requires `npm run typecheck` and full `npm test` after changes; run `npm run build` because this project changes campaign routes and UI. Record browser verification, focused tests, exact totals, failures and skipped suites. Do not report success from partial or stale-tree runs.
