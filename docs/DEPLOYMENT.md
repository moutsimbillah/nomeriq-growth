# Deploy Nomeriq Growth

This is the short, production-focused runbook for **leads.nomeriq.com**.

## 1. Create the independent database

Create a new Supabase project dedicated only to Growth.

- Do not reuse the main Nomeriq database.
- Do not put Growth tables in the main Nomeriq project.
- Copy the PostgreSQL connection string. The pooled connection string is suitable for Vercel, for example:
  `postgresql://postgres.<ref>:<password>@aws-0-<region>.pooler.supabase.com:6543/postgres?sslmode=require`
- Keep the database password in a secret manager. Growth connects server-side only.

Apply the schema from this checkout before deploying:

```bash
# .env.local or an inline environment
DATABASE_URL="postgresql://..." AUTO_MIGRATE=true npm run db:migrate
```

You should see all migrations applied. Migration `002_supabase_security.sql` enables RLS and revokes `anon`/`authenticated` access when those Supabase roles exist, and `003`/`004` extend that parity to the research-engine tables. Growth never uses the Supabase Data API.

Confirm in Supabase that the `public` schema tables exist and that the Data API is not needed. If the project exposes the Data API by default, keep the RLS/revoke migration in place or disable API exposure for the schema.

Verify the engine tables and the research status constraint before going live:

```sql
select id from _migrations order by id;
select conname from pg_constraint where conname = 'research_jobs_status_check';
select column_name from information_schema.columns
  where table_name = 'research_candidates' and column_name in ('identity_key', 'prospect_id', 'draft_id');
select indexname from pg_indexes where tablename = 'prospect_emails';
-- Spend must be stored at the same scale as the usage rows it sums, or the
-- budget gate drifts. Both must report 6.
select table_name, numeric_scale from information_schema.columns
  where (table_name = 'research_jobs' and column_name = 'spent_usd')
     or (table_name = 'research_usage' and column_name = 'cost_usd');
```

The index query must show `prospect_emails_business_email_unique` and must **not** show a global unique index on `normalized_email`. That partial index is what stops two unrelated businesses with a shared `info@` inbox from colliding.

Migration `005_spend_precision.sql` widens `spent_usd`/`budget_usd` to six decimals and repairs any drift already recorded by re-deriving it from the real usage rows. It is additive and safe to re-run.

Migration `006_endpoint_paths.sql` adds nullable `search_path`/`fetch_path` columns to `provider_credentials`, letting a DeepSeek-compatible gateway declare where its Search and Fetch live. `NULL` means "use the DeepSeek default" (`/v1/tools/search`, `/v1/tools/fetch`), so the official API and existing rows are unaffected. Also additive and safe to re-run.

## 2. Configure Vercel

Import this repository as a new Vercel project. Node.js 22+ runtime.

Set these environment variables in Production (and Preview if desired):

| Variable | Value |
| --- | --- |
| `APP_URL` | `https://leads.nomeriq.com` |
| `DATABASE_URL` | Supabase PostgreSQL connection string |
| `DATABASE_POOL_MAX` | `5` |
| `SESSION_SECRET` | 48+ random bytes, base64 |
| `TRUSTED_PROXY_IP_HEADER` | Required before enabling public OAuth DCR; exact header name of a platform-provided, proxy-sanitized single client IP, verified for the deployed hosting path. Do not use an arbitrary caller-forwarded header or an X-Forwarded-For chain. If unset/malformed, registration fails closed. |
| `APP_ENCRYPTION_KEY` | Exactly 32 random bytes, base64 |
| `CRON_SECRET` | Random secret used by the cron routes |
| `EMAIL_DELIVERY_MODE` | Legacy fallback when no portal choice is stored; leave unset or set to `sandbox` for a safe first run |
| `AI_PROVIDER` | `none`, `openai` or `anthropic` |
| `OPENAI_API_KEY` | Optional |
| `ANTHROPIC_API_KEY` | Optional |
| `DEEPSEEK_API_KEY` | Optional; required for the autonomous research engine |
| `DEEPSEEK_BASE_URL` | `https://api.deepseek.com` |
| `DEEPSEEK_MODEL` | `deepseek-flash` |
| `DEEPSEEK_SEARCH_PATH` | Optional; defaults to `/v1/tools/search`. Set only for a compatible gateway that mounts Search elsewhere. |
| `DEEPSEEK_FETCH_PATH` | Optional; defaults to `/v1/tools/fetch`. Set only for a compatible gateway that mounts Fetch elsewhere. |
| `RESEARCH_WORKER_MAX_JOBS` | `3` — due jobs advanced per cron invocation |
| `AUTO_MIGRATE` | `false` |

Do **not** use the local PGlite database in production. Vercel's filesystem is not a durable database. Growth intentionally fails with an actionable message if production starts without `DATABASE_URL`.

Before enabling hosted OAuth client registration, verify the deployed proxy's client-IP header behavior using the platform's trusted documentation and a controlled request. Set `TRUSTED_PROXY_IP_HEADER` only to a header the platform overwrites/sanitizes and supplies as one IP value. DCR deliberately rejects a missing or comma-separated value; it does not fall back to a shared `unknown` bucket or trust arbitrary forwarding chains. Rate budgets are database-backed and keyed by a domain-separated HMAC of the address; rotating `SESSION_SECRET` resets those budgets. The pending-client cap is serialized with the client insert in the database. These controls do not replace request-volume monitoring or platform-level abuse protection.

Generate secrets:

```bash
node -e "console.log(require('crypto').randomBytes(48).toString('base64'))"
node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
```

`APP_ENCRYPTION_KEY` must never change after mailbox credentials are stored. If it is lost, the encrypted SMTP/IMAP passwords cannot be recovered and must be re-entered.

## 3. Domain and first login

1. Add `leads.nomeriq.com` in Vercel → Domains and follow the DNS instructions.
2. Open the deployed URL.
3. If the database is empty, `/setup` creates the first founder account. If you imported a backup, use that account instead.
4. Change the seeded/local password before any live use.
5. Add your registered business postal address, signature and footer under **Settings → Sending identity**.

## 4. Connect IONOS

1. **Settings → Email accounts → Add mailbox → IONOS**
2. Use the full mailbox address, mailbox/app password, `smtp.ionos.com:587` (STARTTLS) and `imap.ionos.com:993` (TLS).
3. Save. Growth verifies SMTP and IMAP once and records the exact failure if either fails.
4. Keep the app's configured safety cap conservative. These are app limits; they are not claims about IONOS's provider ceilings.
5. Keep Settings → Email accounts in Sandbox while checking the sender, footer and legal details.
6. When ready, the founder can switch to Live in Settings → Email accounts. The audited workspace setting takes effect without a redeploy and does not itself start a campaign or send a message. Already-queued approved sends may be delivered by the server timer.
7. Make the IONOS mailbox the default.

The first IMAP run imports up to 40 recent messages per folder over the last 30 days and marks the mailbox history as partial. The UI will show that warning. Later syncs advance by UID and detect UIDVALIDITY changes. Emails sent directly in IONOS are captured from the Sent folder and associated to the prospect by exact email/thread headers.

## 5. Optional daily follow-up preparation

`vercel.json` schedules:

```
GET /api/cron/follow-ups   daily at 07:00 UTC
Authorization: Bearer $CRON_SECRET
```

The route prepares follow-up **drafts only**. It never sends. Remove the cron from `vercel.json` if you prefer manual preparation. Vercel Hobby plans may have restrictions on cron frequency; run it manually or from another scheduler if needed.

## 5b. Autonomous DeepSeek research engine

`vercel.json` also schedules the research worker:

```
POST /api/cron/research   every 5 minutes
Authorization: Bearer $CRON_SECRET
```

This is the process that makes research durable and independent of any browser or chat session. One invocation:

1. Fails closed if `CRON_SECRET` is unset or the database is unreachable.
2. Marks runs from crashed workers as interrupted so they do not look active.
3. Advances at most `RESEARCH_WORKER_MAX_JOBS` due `deepseek` jobs by one bounded tick each.

It **only researches**. The response body states that no email was sent, and there is no send path reachable from this route.

Set the key one of two ways:

- **Recommended for production:** `DEEPSEEK_API_KEY` in Vercel. The key stays server-side and is never returned to the browser.
- **Runtime:** save it under **Settings → DeepSeek**, where it is encrypted with `APP_ENCRYPTION_KEY` and overrides the environment value. Use **Test connection** to verify the base URL and model.

#### DeepSeek-compatible gateways

Any host that speaks DeepSeek's OpenAI-compatible surface (`GET /models`, `POST /chat/completions`) can be used as the base URL. The autonomous engine additionally needs Search and Fetch, and a gateway may mount those somewhere other than DeepSeek's proprietary `/v1/tools/search` and `/v1/tools/fetch` — a common convention is `/v1/search` plus `/v1/scrape`.

Leave the two path fields blank: **Test connection** probes the known conventions, then reports and persists what actually answered. Set them explicitly if the gateway uses a path outside that list. Detection distinguishes a missing route from a present one by status code: a route that exists answers 401 (needs auth) even to a probe, while an absent one answers 404.

A gateway that serves only chat cannot drive discovery. The test says so explicitly rather than failing with a bare "not found", and names the capability that is missing.

Then, in Growth:

1. **Settings → Workspace** — set the default research budget, concurrency and the DeepSeek Search/Fetch QPS limits to match your plan's quota.
2. **Research → New research target** — choose the **DeepSeek engine**, set the target count and a budget you are willing to spend. The target is created **paused**.
3. Press **Start**. The engine will spend only against the recorded budget and will pause with `budget_paused` rather than overrun it.

### Cost and behaviour to expect

- DeepSeek Search and Fetch are billed per **successful** request; chat is billed per token. Every operation is written to `research_usage` and the UI's spend figure is the sum of those rows.
- Job spend is stored at full six-decimal precision, so the budget gate compares against the founder's limit exactly rather than drifting by accumulated rounding. If you are upgrading a database that ran before `005_spend_precision.sql`, that migration also repairs the recorded totals.
- Verifications that fail are retried at most `MAX_CANDIDATE_ATTEMPTS` times, then recorded as failed. They never become leads.
- A candidate claim lasts 15 minutes and then expires, so a worker that dies mid-candidate never blocks that business permanently.
- Budget exhaustion pauses and preserves progress. Resuming after a top-up continues from the persisted candidate queue — it never restarts a finished job or recounts existing leads.
- Vercel function duration is capped at 300s for this route. If a deployment's plan allows less, the worker still makes progress: each tick is bounded and the next invocation continues.

### Verifying the engine without spending money

`scripts/e2e-engine.mjs` starts the built app plus a local DeepSeek HTTP stub and drives the whole path through the real provider adapter:

```bash
npm run build
node scripts/e2e-engine.mjs
```

It asserts lead creation, draft creation, itemized usage, cron authorization and that no email was sent. It never contacts `api.deepseek.com`.

## 6. Assistant access

In **Settings → AI integrations**, create one key for ChatGPT and one for Claude.

- MCP URL: `https://leads.nomeriq.com/api/mcp`
- REST: `https://leads.nomeriq.com/api/agent/v1`
- OpenAPI for ChatGPT Actions: `https://leads.nomeriq.com/api/agent/openapi`
- Shared skill: `get_instructions` tool / Settings download

The keys do not have a send permission because no send permission exists. Keep them in the assistants' secure credential storage, not in prompts or documents.

## 7. Backups and retention

- Supabase point-in-time recovery / scheduled backups are the primary recovery mechanism. Enable them according to the plan.
- Growth also exposes an authenticated JSON export at `/api/backup`. It excludes password hashes, sessions, API-key hashes and encrypted mailbox credentials.
- Archiving a prospect adds the contact to the suppression list, cancels active drafts and keeps historical messages for audit.
- Retain only what the business needs. Remove stale data through the archive control and a documented retention policy.

## 8. Production verification

For CEC migrations 042–046, this generic checklist is superseded by the [CEC production rollout runbook](campaign-execution-center/PRODUCTION-ROLLOUT.md); do not execute the cron, campaign, Sandbox, send/test-email, or delivery-mode steps below.

After deployment:

- `/api/health` returns `ok: true` and `database: reachable`. For releases with build identity,
  both loopback and public responses must also report `commit` equal to the reviewed commit's
  `git rev-parse --short` value, and `builtAt` must be a valid build timestamp matching the compiled
  health route. An absent, `unknown` or mismatched identity fails verification; a matching checkout
  HEAD alone does not prove the running build is current. Perform these checks read-only without
  signing in; this health check does not authorize the separate write-capable acceptance steps below.
- Sign in and confirm the session cookie is `HttpOnly`, `Secure` and `SameSite=Lax`.
- Confirm `/dashboard`, `/leads`, `/email`, `/product-truth`, `/research` and `/settings` load with no 500s.
- **Settings → DeepSeek**: confirm the key status reads configured, run **Test connection**, and confirm the key itself is never displayed.
- Trigger the research cron by hand with the wrong secret and confirm `401`; with the right secret and confirm `200` plus `note: "Research only. No email was sent."`.
- Create a small DeepSeek target with a deliberately tiny budget, start it, and confirm the UI shows real spend, real candidate counters and a truthful **Why it stopped** line. Confirm a completed target does not restart from zero.
- Create a sandbox mailbox if no IONOS account is connected yet.
- Send one sandbox draft and simulate one reply. Confirm follow-ups cancel and the reply thread is preserved.
- Test one real email to your own business address before contacting prospects.
- Verify the unsubscribe link using a test suppression token.
- Disable sandbox mode only after the sender identity, postal address, footer and account health are correct.

## Cost shape

The intended production setup is one Vercel project, one small Supabase database, two cron entries (daily follow-ups at 07:00 UTC and the research worker every 5 minutes), and IONOS mail. No containers, queues, separate workers, Redis or paid enrichment API are required. DeepSeek usage is pay-per-call and hard-capped by each target's recorded budget.

## Restoring production safely

`scripts/legacy-import/restore-safe.sh` is the only supported way to put a dump back. It never writes into the
live database, and its order matters:

1. **Prove the dump before anything is created** — it must exist, be non-empty, and `pg_restore --list` must
   count table data. A restore with no usable dump is how a rollback destroys what it meant to protect.
2. **Restore into a NEW database** (`<target>__restore_<utc>`), owned by the app's role.
3. **Abort if `pg_restore` reports any error.** Never `--clean`, never ignore errors: a restore that prints
   `errors ignored: N` and carries on leaves a database nobody can trust.
4. **Verify before swapping** — read the counts from the new database and refuse to continue if it came back
   empty.
5. **Swap by renaming** — stop `growth.service`, terminate the remaining connections to the target, rename the
   live database aside to `<target>__old_<utc>`, then rename the restored one into its place. The previous
   database is kept, not dropped, so a bad restore is reversible by swapping back.
6. **Start the service and verify the counts.** Drop the `__old_` database only when you are satisfied.

Rehearse it against a throwaway database (`--target growth_restoretest --rehearsal`, which skips the service
changes) before trusting it, and note that `import-window.sh` is a one-off record of the 2026-11-05 migration,
not a tool to run again.

### The agent cannot run a restore — by design

`restore-safe.sh` and `rehearse.sh` are hard-denied to the agent in Hermes
(`approvals.deny`, rule `*restore-safe.sh*` and `*rehearse.sh*`), in both the `default`
and `growth` profiles. The deny rule is absolute: it fires at the tool layer, before
auto-approval, and cannot be waived by `--yolo`, `/yolo` or `approvals.mode=off`. This
is deliberate — a restore swaps the live database, so it is a founder decision every
time it happens, not something the agent should be able to reach on its own.

Because the rule matches the *word* anywhere in the command, the agent also cannot
`cat`, `grep` or `bash -n` these scripts; it reads them through its file-reading tool
instead. That is the accepted cost of an absolute rule.

**Emergency procedure (founder, by hand — the agent must not do any of this):**

1. The founder opens `C:\Users\Welcome\AppData\Local\hermes\config.yaml` and
   `...\profiles\growth\config.yaml` in an editor and deletes exactly one line from the
   `approvals: → deny:` list in each: the `- '*restore-safe.sh*'` entry. Leave every
   other rule in place. (`hermes config unset` is itself denied; edit the file.)
2. The founder tells the agent to run the restore. The agent runs
   `restore-safe.sh` (or `rehearse.sh`) with the verified dump.
3. Immediately after, the founder puts the two lines back — same indentation,
   `    - '*restore-safe.sh*'` under `deny:` — and confirms with
   `hermes config get approvals.deny`, which must show the rule again.

The rule stays out only for the duration of the approved restore; an unstaged window is
the failure mode this procedure exists to bound. To confirm the block is live at any
time: `hermes approvals test 'bash scripts/legacy-import/restore-safe.sh'` must report
`BLOCKED`.

## Applying migrations to production

`npm run db:migrate` writes to whatever database its environment points at. With nothing set it falls back to
the embedded PGlite and prints `Target: local embedded Postgres (PGlite)`. That happened on 2026-11-05: a deploy
ran it from a bare shell, so migrations 019-022 went into a throwaway embedded database while live kept running
code that expected them. Load the environment, and never run it from a bare shell:

```bash
sudo -n -u growth bash -c "set -a; . /home/growth/.growth.env; set +a; cd /home/growth/app && npm run db:migrate"
```

`scripts/migrate.ts` explicitly sets `AUTO_MIGRATE=true`; the shell-level value is not a safety gate for this
one-shot migration command. The preflight below must prove the intended PostgreSQL target and exact
pre-migration ledger before running it. The runner loads `.env.local` without overriding environment
values already supplied by `.growth.env`.

Assert the target BEFORE it applies anything, and abort otherwise:

```bash
sudo -n -u growth bash -c 'set -a; . /home/growth/.growth.env; set +a; cd /home/growth/app && node_modules/.bin/tsx scripts/check-database-target.ts'
```

This read-only guard accepts a PostgreSQL URL for database `growth` on either same-server PostgreSQL (`localhost`, `127.0.0.1` or `::1`, port 5432) or an approved Supabase hostname (`.supabase.com` or `.supabase.co`). It prints only `DATABASE_TARGET=approved_local_growth` or `DATABASE_TARGET=approved_supabase_growth`; otherwise it prints `DATABASE_TARGET=REFUSED` and exits nonzero. It never prints the URL, username or password. PGlite, other hosts, another database or scheme, and nonstandard local ports are refused. The classification logic is covered by `tests/database-target.test.ts`. The migration runner's later `Target: remote PostgreSQL / Supabase` line is only a coarse marker that `DATABASE_URL` is present, even for a local PostgreSQL URL; require both checks. If either check refuses, stop before continuing.

### Check the ledger against the schema before any deploy

`_migrations` records only the migrations the tool itself ran. Anything applied by hand - provisioning, the
import window's harness - is invisible to it, and the tool will try to apply every unrecorded file again, in
order, including ones that rewrite constraints. So before deploying:

```bash
sudo -u growth python3 /home/growth/app/scripts/pgx.py psql -d growth -X -A -t -c "SELECT id FROM _migrations ORDER BY id"
```

Every file in `src/db/migrations/` must appear there. For a migration whose effect is already present but
unrecorded, verify the effect itself - its columns, constraints, tables or schema - and only then record it:

```sql
INSERT INTO _migrations (id) VALUES ('014_founder_entered_email.sql') ON CONFLICT (id) DO NOTHING;
```

Never backfill on faith, and never record a migration you have not proved.

### The reviewed deploy script

The privileged half of a deploy (a service restart) is hard-denied to the agent, so it lives in the
repository at `scripts/deploy.sh`, reviewed by the founder once before its first run. The deploy
relies on nothing in `/tmp`: the database helper is `scripts/pgx.py`, which reads `DATABASE_URL` from
`/home/growth/.growth.env` and passes it through the process environment.

- **Never run it from inside the checkout.** The build step hard-resets `/home/growth/app`, which
  would replace the running file. The script refuses when its working directory is inside the
  checkout.
- **Run a copy outside the checkout**, taken from the exact reviewed commit, and only after its
  `sha256` matches the reviewed hash. The copy lives at `/home/growth/deploy/deploy.sh` with
  `/home/growth/deploy/SHA256SUMS` next to it, and the script refuses to run unless
  `sha256sum -c` passes there. **A changed script means a new hash and a new review.**
- **A migration is never applied by the script.** When any file in `src/db/migrations/` is missing
  from `_migrations`, the script refuses `restart` (and `all`, at the restart boundary) and prints
  the order: dump, build, the approved migration, then restart.

Routine deployments only (not CEC migrations 042–046); run:

```bash
cd / && sudo -n bash /home/growth/deploy/deploy.sh all
```

Steps are separately callable: `dump`, `build`, `restart`.

Reviewed `scripts/deploy.sh` sha256 (superseded 2026-11-07 by the revision below; kept here as a
record of what the server ran before that date):

```text
bb86e975a211864901579eee24a31a3aeab395a25c715aac3f1bac101358f8b6  scripts/deploy.sh
```

### Part 1 deployment-safety revision — founder-approved and live since 2026-11-07

The founder approved this revision on 2026-11-07 and reconfirmed it explicitly on 2026-11-08, in
his own words: "Haan, maine a8cc605 wala deploy script approve kiya tha" ("Yes, I approved the
a8cc605 deploy script"). It has been the installed, checksum-verified server copy at
`/home/growth/deploy/deploy.sh` since 2026-11-07. It is the **current authorized hash**. The
`bb86e975...` hash above is superseded, not current. Current `scripts/deploy.sh` SHA-256:

```text
a8cc605ca1dfe323f1b3b7ce1d123e1ae3f8197268fc9339399b2d37b593f8c6  scripts/deploy.sh
```

Any future deploy verifies the **running server's own copy** against this hash
(`sha256sum /home/growth/deploy/deploy.sh`) before using it, rather than assuming this file is
current; a changed script means a new hash recorded here and a fresh review before its first run.

This revision adds `prepare`: it takes and verifies a fresh database dump, fetches the committed
source and checks it out, but does **not** rebuild `.next`, install dependencies or restart the
running service. It refuses dependency changes before checkout. Its `build` also checks the migration
ledger **before** touching `.next`, not merely before restart.

#### Email-delivery mode release — migration 041

This release-specific procedure supplements the general `prepare` → migration → `build` → `restart` sequence above. The read-only production baseline at `2026-11-28T15:15:21Z` had 40 ledger rows through `040_research_job_unique_name.sql`; `041_email_delivery_mode.sql` and its column were absent. Re-run the exact live checks immediately before each write; stop on any unexplained drift. The measured baseline is not permission to assume live remains unchanged.
1. Run `cd / && sudo -n bash /home/growth/deploy/deploy.sh prepare`; independently verify the fresh `prepare` dump's path, size (at least `4,336,734` bytes), mode `600`, owner `growth:growth`, one link and at least 50 `TABLE DATA` entries using `stat` and `pg_restore --list`. Confirm the fetched checkout is the reviewed remote release and clean, while the service still serves the previous commit in Sandbox.
2. Take a second fresh dump immediately before migration with `cd / && sudo -n bash /home/growth/deploy/deploy.sh dump`; independently verify its path, size (at least `4,336,734` bytes), mode `600`, owner `growth:growth`, one link and at least 50 `TABLE DATA` entries using `stat` and `pg_restore --list`. Re-read the queue/campaign state and stop if any queued/sending work or non-completed campaign exists. Run the env-loaded migration command in **Applying migrations to production**. Require `Target: remote PostgreSQL / Supabase`; verify the full ledger moves from 40 to 41 rows and the new exact id is `041_email_delivery_mode.sql`, with no other pending migration. Execute these read-only queries through the existing `/home/growth/app/scripts/pgx.py` wrapper as `growth` (as in the ledger check above); do not write the mode directly in SQL.

   ```sql
   SELECT count(*) FROM _migrations;
   SELECT id FROM _migrations ORDER BY id;
   SELECT count(*) FROM _migrations WHERE id = '041_email_delivery_mode.sql';
   -- expect 41 ledger rows and exactly one matching new migration.

   SELECT column_name, data_type, is_nullable
     FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'workspace_settings'
      AND column_name = 'email_delivery_mode';
   -- expect exactly one row: email_delivery_mode | text | YES

   SELECT pg_get_constraintdef(oid)
     FROM pg_constraint
    WHERE conrelid = 'public.workspace_settings'::regclass
      AND conname = 'workspace_settings_email_delivery_mode_check';
   -- expect exactly one CHECK admitting NULL and only 'sandbox' or 'live'.

   SELECT email_delivery_mode FROM workspace_settings WHERE id = 'default';
   -- expect NULL until the founder selects a mode; health remains Sandbox.
   ```
3. Immediately before `build`, confirm the workstation remote tip and server checkout are the reviewed full SHA and the server checkout is clean. Run `deploy.sh build` only after migration parity passes. Before `restart`, confirm no research run is active; if one is, defer restart until it finishes. Keep the research timer/service enabled; do not stop, cancel or disable it. Verify both health endpoints, served release identity, database, 41-row migration ledger, schema, Sandbox mode, service/timers and packet-defined counts/queues.
4. Take a third fresh dump immediately before the separate setting change with `cd / && sudo -n bash /home/growth/deploy/deploy.sh dump`; independently verify it against the same path, size, mode, owner, link-count and TABLE DATA requirements above. Re-run the exact queue/campaign checks and stop if any queued/sending work or non-completed campaign exists. Only after independent review, post-deploy checks and this fresh verified backup, change mode using the authenticated founder UI. Do not use the API or SQL. Already-queued approved sends could flow after Live is selected. The mode change does not itself start a campaign or send mail; no test email, campaign action or email send is authorized as part of this release.

#### Campaign Execution Center release — migrations 042–046

The CEC release remains conditional on exact-tree independent GPT-6 Luna review, required CI, founder review of the committed hold utility, fresh verified backups and timestamped live preflights, and applicable tool approvals. For migrations 042–046, [`campaign-execution-center/PRODUCTION-ROLLOUT.md`](campaign-execution-center/PRODUCTION-ROLLOUT.md) is the sole operative release sequence and verification. It relies on this guide only for the approved deploy-script identity/checksum, database-target guard, migration-runner and backup procedures; it supersedes the generic `deploy.sh all` command and its dump/build/migrate/restart order, older migration 039/041 checklists, and the generic §8 **Production verification** checklist wherever they differ. Do not run those generic cron, research, campaign, Sandbox, or test/real-email steps for this release.

Follow the runbook's exact order: queue-preserving hold; fresh timestamped preflight; verified `prepare` backup/checkout; a fresh verified backup immediately before each migration, build, and restart; migrations 042–046 with exact ledger/schema readback; build and restart through the approved script; CEC verification while the hold remains active; restore only after every check passes.

While held, public health/login returning 503 is expected. Require loopback health 200 before stopping the app and again after the approved restart while Caddy remains held; loopback unavailability while the app service is stopped is expected. During restoration, the utility starts and verifies the four previously active timers while public Caddy still returns 503, then restores Caddy and requires public health and `/login` to return 200. If timer startup/readback fails, it stops timers started by that attempt while the 503 hold remains in place. If Caddy validation/reload/public-health verification fails after timer readback, it first reinstates and verifies the 503 hold while timers remain active, then stops timers started by that attempt. Any rollback failure is an explicit stop condition. No global `systemctl daemon-reload` or systemd manager reload is approved, required, or performed. This release authorizes no new/manual send, campaign approval/start/resume/cancel, test email, delivery-mode change, or queue consumption/advancement while held. After restoration, the sends timer may process only existing work already authorized under the existing approval gates. Rollback retains additive migrations; database restore/drop is out of scope. CEC-017/053 remain deferred until their separate acceptance criteria are met.

#### Historical migration 039 rollout (2026-11-07)

The numbered checklist and migration-specific expected values that follow document the earlier migration 039 deployment only. Do not use its 38→39 ledger expectation for the current 041 release or any future release; use a fresh release-specific baseline and schema readback.

1. Verify the exact approved script bytes and sibling `SHA256SUMS` outside the checkout.
2. Run `deploy.sh prepare`; verify the dump and expected checkout, and verify the existing `.next`
   build identifier and running process start time are unchanged.
3. Use the existing target assertion and env-loaded `npm run db:migrate` command in **Applying
   migrations to production** above. Immediately before it runs, require the live ledger to contain
   exactly the **38** files through `038_campaign_autostart.sql`, with
   `039_standalone_assistant_searches.sql` absent. **The live server already runs `8cf771f`, which
   shipped `035` through `038`, so all four are already applied and recorded on live** — this deploy
   adds only **039**. The 035-038 artefacts and readbacks below are retained for a fresh environment
   that has none of them; do not expect them to change on this deploy. The runner applies each file in
   numeric order and writes each ledger row in the same transaction; do not hand-write the ledger.
   This release has **one** new migration, so require it newly applied, the ledger to move from
   **38 to 39 rows**, and its `applied_at` to be no earlier than the recorded runner start. The runner
   prints all ledger rows first and the `Target` line last, so read back the full **39-row** output
   and require `Target: remote PostgreSQL / Supabase`.

   Read back 035's own artefacts (already applied and recorded on live; retained for a fresh
   environment): the three new tables (`mailbox_sync_leases`, `mailbox_sync_runs`,
   `mailbox_sync_journal`), the `mailbox_sync_journal_capture_seq` sequence, the indexes
   (`mailbox_sync_runs_account_idx`, `mailbox_sync_runs_active_idx`, `mailbox_sync_journal_run_idx`),
   row-level security on all three tables, the `mailbox_sync_capture_mutation` function and the
   `mailbox_sync_capture` triggers, plus unchanged pre-existing business counts.

   Read back 036's own artefacts (already applied and recorded on live; retained for a fresh
   environment) — the column and the index, by exact definition:

   ```sql
   SELECT data_type, is_identity, identity_generation
     FROM information_schema.columns
    WHERE table_schema='public' AND table_name='prospect_assessment_overrides'
      AND column_name='write_seq';
   -- expect exactly one row:  bigint | YES | BY DEFAULT

   SELECT indexdef FROM pg_indexes
    WHERE schemaname='public' AND indexname='prospect_assessment_overrides_write_order_idx';
   -- expect: CREATE INDEX ... ON public.prospect_assessment_overrides
   --         USING btree (prospect_id, field_name, decided_at DESC, write_seq DESC)
   ```

   Read back 037's own artefacts — the six new `campaigns` columns, the `campaign_run_journal`
   table with its `level` CHECK, and the three new indexes:

   ```sql
   SELECT column_name, data_type, is_nullable, column_default
     FROM information_schema.columns
    WHERE table_schema='public' AND table_name='campaigns'
      AND column_name IN ('scheduled_at','per_minute_cap','batch_size','filter_spec',
                          'consecutive_failures','last_error')
    ORDER BY column_name;
   -- expect exactly six rows:
   --   batch_size           | integer                  | NO  | 0
   --   consecutive_failures | integer                  | NO  | 0
   --   filter_spec          | jsonb                    | NO  | '{}'::jsonb
   --   last_error           | text                     | YES | (null)
   --   per_minute_cap       | integer                  | YES | (null)
   --   scheduled_at         | timestamp with time zone | YES | (null)

   -- per_minute_cap is integer and NULLABLE, and its CHECK admits NULL or 1..6 (an explicit 0 or 7+
   -- is refused, never clamped):
   SELECT pg_get_constraintdef(oid) AS def
     FROM pg_constraint
    WHERE conrelid='public.campaigns'::regclass AND contype='c'
      AND pg_get_constraintdef(oid) LIKE '%per_minute_cap%';
   -- expect exactly one row, a CHECK of the form
   --   CHECK ((per_minute_cap IS NULL OR ((per_minute_cap >= 1) AND (per_minute_cap <= 6))))

   SELECT column_name, data_type, is_nullable
     FROM information_schema.columns
    WHERE table_schema='public' AND table_name='campaign_run_journal'
    ORDER BY ordinal_position;
   -- expect exactly eight rows, in order: id uuid NO, campaign_id uuid NO, level text NO,
   --   item_id uuid YES, draft_id uuid YES, reason text NO, metadata jsonb NO, created_at NO

   -- The journal carries a level CHECK; 038 widens its accepted set, read there.
   SELECT count(*) AS level_checks
     FROM pg_constraint
    WHERE conrelid='public.campaign_run_journal'::regclass AND contype='c'
      AND pg_get_constraintdef(oid) LIKE '%level%';
   -- expect exactly 1

   SELECT indexname FROM pg_indexes
    WHERE schemaname='public'
      AND indexname IN ('outbound_sends_campaign_completed_idx','campaigns_due_idx',
                        'campaign_run_journal_campaign_idx')
    ORDER BY indexname;
   -- expect exactly three rows, one per named index
   ```

   Read back 038's own artefact — the widened journal `level` CHECK, read by its own definition (a
   name check alone would not prove the accepted values):

   ```sql
   SELECT
     def LIKE '%item_skipped%'    AS has_item_skipped,
     def LIKE '%system_failure%'  AS has_system_failure,
     def LIKE '%paused%'          AS has_paused,
     def LIKE '%resumed%'         AS has_resumed,
     def LIKE '%completed%'       AS has_completed,
     def LIKE '%auto_started%'    AS has_auto_started,
     def LIKE '%auto_start_held%' AS has_auto_start_held
   FROM (SELECT pg_get_constraintdef(oid) AS def
           FROM pg_constraint
          WHERE conrelid='public.campaign_run_journal'::regclass AND contype='c'
            AND pg_get_constraintdef(oid) LIKE '%auto_started%') s;
   -- expect exactly one row with all seven columns true
   ```

   Read back 039's own two artefacts — the relaxed nullability and the partial unique index by exact
   definition (039 records a standalone assistant search with no research target, and deduplicates it
   on the normalised query alone, because a `UNIQUE (job_id, query)` constraint cannot deduplicate
   rows whose `job_id` is NULL):

   ```sql
   SELECT is_nullable FROM information_schema.columns
    WHERE table_schema='public' AND table_name='research_queries' AND column_name='job_id';
   -- expect exactly one row:  YES

   SELECT indexdef FROM pg_indexes
    WHERE schemaname='public' AND indexname='research_queries_standalone_query_unique';
   -- expect exactly one row:
   --   CREATE UNIQUE INDEX research_queries_standalone_query_unique ON public.research_queries
   --   USING btree (query_key) WHERE (job_id IS NULL)
   ```

   Read back the ledger rows for all five (035-038 already present, 039 newly applied):

   ```sql
   SELECT id FROM _migrations WHERE id >= '035' ORDER BY id;
   -- expect exactly five rows, in numeric order:
   --   035_mailbox_sync_journal.sql
   --   036_override_write_order.sql
   --   037_campaign_batch_pacing.sql
   --   038_campaign_autostart.sql
   --   039_standalone_assistant_searches.sql
   ```

   All five migrations are additive (`CREATE TABLE/INDEX/SEQUENCE IF NOT EXISTS`, `ADD COLUMN IF NOT
   EXISTS`, guarded trigger/constraint creation; 036 adds one nullable identity column and one index;
   037 adds six nullable/defaulted columns, one table and three indexes; 038 only widens the journal's
   `level` CHECK to accept two further values and drops and re-adds nothing else; 039 only drops the
   `NOT NULL` on `research_queries.job_id` — no row, column or value is touched — and adds one partial
   unique index), so none is dropped or re-written and the pre-release code ignores them: the engine
   always writes a `job_id`, and the release's own readers treat a NULL `job_id` as a standalone
   assistant search. 035-038 are already live and retained; 039 is **retained on rollback** beside
   them.
   Stop if any migration other than 039 is pending, if it is missing or out of numeric order, or if
   any assertion differs.
4. Only after those checks, run `deploy.sh build` followed by `deploy.sh restart`, verify the exact
   commit, health, service, timers and baseline counts. **`growth-cron-sends.timer` must be active:**
   it is what calls `GET /api/cron/sends` (`runDueCampaigns`), so a scheduled campaign starts itself
   and ongoing sending continues only while that timer is running. Do not invoke sync, send or research
   as a probe.

There is no migration-in-restart or new schema-write mechanism. A failure stops before the next
step; retain additive schema and recipient holds, and use only an independently reviewed rollback.


#### Prospect Identity Synchronization V2 — migrations 047–056 (**RELEASED 2026-12-07**)

**Status: RELEASED.** This procedure has been executed. The steps below are retained as the
record of what ran and as the template for any future release of this schema; they are no longer a
pending checklist.

**Release identity.** `master` = `93841fdf254fc92a222439c26b2be0bae20dab83`, the merge of pull
request **#30** (`feat/prospect-identity-sync-v2`). The merge commit is **tree-identical** to the
reviewed candidate `8d93511e9eb93bdb45b6c29e39240e874e44c787` (tree
`e78975abc34592eb6c9d4114d36ad6f43ccdc597`), so the deployed code is exactly the code that was
reviewed, tested and CI-validated. The superseded target
`96b48c40d5aac7e01395d16fb846ea6df366cde3` / tree `02e3041e8c5d2ec207472eeb69e5a545e09f96ff` is
recorded here only for history.

**Verification at release (2026-12-07).** CI green on the exact candidate (run `47729244472`) and on
merged `master` (run `47731496439`). Local: `npm test` 221 files / 2,140 tests passed, 8 skipped,
exit 0; typecheck and production build pass. Production served identity `93841fd`, database
reachable; `growth.service` active with zero restarts and no error-level journal lines; ledger 56.
Data preserved exactly (prospects 718, drafts 529, messages 643, 6 active API keys, 41 access and 41
refresh OAuth tokens, **0 unbound**). The two pre-existing hosted integrations (`Claude`, `ChatGPT`)
kept their `client_secret_post` method, their grants and their live refresh tokens. Backups were
verified restorable twice in throwaway PostgreSQL clusters with zero warnings, including the
post-release dump, which already contains ledger 56 and every migration-owned object. All ten
verification probe clients were revoked (never deleted); zero pending clients remain.

**Hosted connector acceptance — COMPLETE for ChatGPT; Claude NOT RUN.** A founder-driven ChatGPT
session against `https://growth.nomeriq.info/api/mcp` passed all seven functional checks: production
instructions retrieved; tool inventory inspected; `list_prospect_identities` present; full export
returned 718 identities across two pages (500 + 218); 718 unique record identities and canonical
business identities with zero duplicates; incremental synchronization returned zero changes with
`has_more=false`; and no authentication, schema or compatibility errors were observed. No write tool
was invoked. **OAuth refresh and revocation were NOT exercised through the hosted ChatGPT client.**
**Claude hosted acceptance remains NOT RUN** — no Claude subscription is available. Those two
limitations are real and are not inferred away: the live `list_prospect_identities` protocol, the
OAuth server endpoints, and the existing Bearer integrations were each verified independently of the
hosted clients, and those independent results are recorded with the release. Hosting proxy header:
`TRUSTED_PROXY_IP_HEADER=x-real-ip` was confirmed against the running Caddyfile (`header_up X-Real-IP
{remote_host}`, Caddy overwrites the value, no CDN in front) and dynamic client registration returned
`201` after it was set. Re-check the proxy behaviour if the hosting path changes.

The candidate's migrations are append-only: `047`–`051` implement the identity change feed and guards; `052_oauth_grant_revocation.sql` adds OAuth grants/revocation state; `053_oauth_multiple_grants.sql` preserves simultaneous grants; `054_oauth_client_auth_methods.sql` persists supported OAuth client authentication methods; `055_oauth_registration_rate_limits.sql` adds the shared DCR rate-limit table/index; and `056_oauth_grant_binding_completion.sql` binds any token the previous revision wrote during the deploy window and only then enforces `grant_id NOT NULL`. Do not edit, reorder, delete, or manually reverse these migrations. Apply only the pending set proven by the fresh live ledger/schema comparison. Migration 055 is required before the new DCR route is enabled. If any unrelated migration is pending/missing, stop and obtain separate review.

**Why 052 is nullable and 056 exists.** `052` deliberately does not enforce `grant_id NOT NULL`. Between the migration step and the restart that follows it the **previous** revision is still serving, and that revision writes `oauth_tokens`/`oauth_refresh_tokens` without `grant_id`; enforcing NOT NULL there would break every token exchange and refresh for the length of the window. `056` therefore runs **after** the new revision is on disk: it creates a legacy grant for any still-unbound row, binds it, and only then adds the constraints. It is additive and safe to re-run. Do not collapse `056` back into `052`, and do not enforce NOT NULL before the restart.

1. **Read-only preflight.** Verify the live service's served commit/build identity, health and DB reachability; capture the ordered `_migrations` ledger, schema state for all migration-owned objects, and baseline counts/health indicators using approved read-only commands. Confirm this rollout target is the dedicated Growth production database, that no unexplained schema drift exists, and that the exact reviewed source tree and deployment script/checksum match this guide and the server's approved copy. Record timestamp and outputs without secrets. If the exact pre-release baseline cannot be established, stop.
2. **Prepare and verify backup.** Run the reviewed out-of-checkout deployment script's `prepare` step as described above. Independently record the resulting dump path and verify it is nonempty, owned by `growth:growth`, mode `600`, one link, and `pg_restore --list` shows table data. Confirm the prepared checkout is clean and exact while the currently serving app remains healthy. Immediately before migration, take another fresh dump using the approved `dump` step and repeat all verification; record path, size, timestamp, and table-data count. If either backup is unusable or any concurrent-state check fails, stop before migration.
3. **Migration.** Re-run the target guard with the loaded production environment and require the approved target result. Re-read the ordered migration ledger. Only if the ledger/schema comparison proves that the exact pending set is the applicable release migrations 047–055 (and no unrelated migration is missing), run the env-loaded migration command in “Applying migrations to production.” Never run from a bare shell. Read back the complete ledger and verify each applicable id exactly once, ordered, plus the 047–051 identity-feed/guard objects and behavior, the 052 OAuth grant/revocation schema (with `grant_id` still **nullable** at this point), the 053 simultaneous-grant indexes, the 054 persisted client-auth-method constraint/default, and the 055 `oauth_registration_rate_limits` table and window index. **Migration 056 is applied in step 4, after the new revision is on disk and before the restart** — never in this step. Prove migration 055 has been applied before enabling DCR; DCR otherwise fails closed at runtime. Verify the configured `TRUSTED_PROXY_IP_HEADER` is set by the hosting proxy to one sanitized client IP, not a caller-controlled forwarding chain. If any migration is already recorded, prove its effects rather than reapplying or recording it manually. Preserve all feed events and grant rows; no manual cleanup, checkpoint manipulation, or data deletion.
4. **Build, then 056, then restart.** After step-3 migration parity, take and independently verify a fresh dump immediately before `build`; confirm the server checkout and reviewed deploy target match the exact full SHA and clean tree. Use only the approved deployment script's `build`; never run migration-in-restart. Once the build is on disk, re-run the same env-loaded, target-guarded migration command and require that the **only** newly applied id is `056_oauth_grant_binding_completion.sql` — that command applies every pending migration, so if it reports applying anything else, stop: an unreviewed migration would have been applied. Read back that 056 was applied once, that no `oauth_tokens`/`oauth_refresh_tokens` row has a NULL `grant_id`, and that both columns are now NOT NULL. Before `restart`, take and independently verify another fresh dump, re-confirm the exact served/on-disk release and migration ledger (047–056), and check for active research work; defer restart if it would interrupt active work. Use only the approved deployment script's `restart`, not another service mechanism. Stop on any build, migration, service, or readback failure; do not continue to the next step.
5. **Post-deploy read-only checks.** Verify loopback and public health, exact served commit/build identity, database reachability, complete expected migration ledger, schema readbacks, and the before/after read-only baseline counts/health. Confirm MCP discovery/unauthenticated protection and OAuth metadata are served by the exact release, but do not issue production credentials or run production client acceptance. Do not run P4 fixture writes, identity mutations, email/send tests, or checkpoint updates. All client protocol/write-scope tests stay on the synthetic isolated stage. Record results and obtain independent final review; any mismatch is NO-GO.
6. **Rollback boundary.** The reviewed deploy script only fetches/checks out `origin/master`; it has no arbitrary-revision rollback command. Before any live rollout, independently prepare and review the exact code-rollback path (normally a reviewed revert commit on the deployment branch) and confirm it is compatible with retained additive migrations 047–056. Following failure, do not improvise a checkout/reset or run an unreviewed revert; use only that previously reviewed rollback with its own fresh verified backup and charter gates. Retain migrations 047–056 and all sync events/grants; never attempt an ad hoc SQL “down” migration or drop the feed. If database recovery is required, stop and use only the separately authorized, rehearsed `restore-safe.sh` workflow with a verified dump and fresh review/authorization; never overwrite the live DB in place. Re-verify health, exact served code, ledger, and baseline after a reviewed rollback; if safe recovery cannot be proved, keep the system stopped/held and escalate under the restore procedure.
