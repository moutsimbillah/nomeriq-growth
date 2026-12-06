import { z } from "zod";
import { getDb } from "@/lib/db/client";
import { AppError } from "@/lib/utils";

const uuid = z.string().uuid();
const maxSignedBigint = 9_223_372_036_854_775_807n;
const legacyCursorSchema = z.object({
  version: z.literal(1),
  afterId: uuid,
  exportStartedAt: z.string().datetime({ offset: false }),
  totalCount: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
}).strict();
const inputSchema = z.object({
  limit: z.number().int().min(1).max(500).default(100),
  cursor: z.string().min(1).max(2048).optional(),
  checkpoint: z.string().max(19).regex(/^(0|[1-9][0-9]*)$/).optional(),
}).strict().refine((input) => !(input.cursor && input.checkpoint && !input.cursor.startsWith("i1.")), {
  message: "full-export cursor and checkpoint cannot be combined",
});

function invalidArguments(message: string): never {
  throw new AppError(`Invalid arguments: ${message}`, 400, "invalid_arguments");
}
function invalidCursor(message: string, code = "invalid_cursor"): never {
  throw new AppError(`${message} Restart the pagination operation if needed.`, 400, code);
}
function invalidCheckpoint(message: string): never {
  throw new AppError(`${message} Recover by performing a fresh full export and replacing the local cache atomically.`, 400, "invalid_checkpoint");
}
function encodeFullCursor(id: string, count: number, startedMs: number): string {
  return `p2.${id}.${count.toString(36)}.${startedMs.toString(36)}`;
}
function parseFullCursor(value: string): { afterId: string; totalCount: number; startedMs: number } {
  const match = /^p2\.([0-9a-f-]{36})\.([0-9a-z]+)\.([0-9a-z]+)$/i.exec(value);
  if (match) {
    const id = uuid.safeParse(match[1]);
    const totalCount = Number.parseInt(match[2], 36);
    const startedMs = Number.parseInt(match[3], 36);
    if (!id.success || !Number.isSafeInteger(totalCount) || totalCount < 0 || totalCount.toString(36) !== match[2] ||
        !Number.isSafeInteger(startedMs) || startedMs < 0 || startedMs.toString(36) !== match[3] ||
        !Number.isFinite(new Date(startedMs).getTime())) {
      return invalidCursor("Pagination cursor is malformed.");
    }
    return { afterId: match[1], totalCount, startedMs };
  }
  // Transition: accept already-issued v1 base64url cursors until they naturally expire.
  try {
    const decoded = Buffer.from(value, "base64url").toString("utf8");
    if (Buffer.from(decoded, "utf8").toString("base64url") !== value) return invalidCursor("Pagination cursor is not canonical.");
    const legacy = legacyCursorSchema.safeParse(JSON.parse(decoded));
    if (legacy.success) return {
      afterId: legacy.data.afterId,
      totalCount: legacy.data.totalCount,
      startedMs: Date.parse(legacy.data.exportStartedAt),
    };
  } catch { /* normalized below */ }
  if (/^[a-z][0-9]?\./i.test(value)) return invalidCursor("Pagination cursor version is unsupported.", "unsupported_cursor_version");
  return invalidCursor("Pagination cursor is malformed or incompatible.");
}
function encodeIncrementalCursor(afterSeq: string, watermark: string, since: string): string {
  return `i1.${afterSeq}.${watermark}.${since}`;
}
function parseIncrementalCursor(value: string) {
  const match = /^i1\.(0|[1-9][0-9]{0,18})\.(0|[1-9][0-9]{0,18})\.(0|[1-9][0-9]{0,18})$/.exec(value);
  if (!match) return invalidCursor("Incremental cursor is malformed or unsupported.", "unsupported_cursor_version");
  if ([match[1], match[2], match[3]].some((value) => BigInt(value) > maxSignedBigint)) {
    return invalidCursor("Incremental cursor exceeds the database sequence range.");
  }
  return { afterSeq: match[1], watermark: match[2], since: match[3] };
}

type IdentityRow = {
  id: string; business_name: string; business_name_identity: string;
  aliases: Array<{ alias: string; identity: string }>;
  website_url: string | null; website_domain: string | null;
  emails: Array<{ email: string; identity: string; domain: string }>;
  email_domains: string[]; instagram_key: string | null; instagram_url: string | null;
  youtube_key: string | null; youtube_url: string | null; telegram_key: string | null;
  telegram_url: string | null; x_key: string | null; x_url: string | null;
  linkedin_url: string | null; other_socials: unknown[]; qualification_status: string;
  record_status: string; archived_at: Date | string | null; categories: unknown;
  created_at: Date | string; updated_at: Date | string;
  duplicate_of_id?: string | null; duplicate_of_name?: string | null;
  linked_duplicate_ids?: string[];
};
function asIso(value: Date | string): string { return new Date(value).toISOString(); }
function safeOtherSocials(value: unknown): Array<{ platform: string; url: string }> {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => {
    if (!entry || typeof entry !== "object") return [];
    const candidate = entry as Record<string, unknown>;
    if (typeof candidate.platform !== "string" || typeof candidate.url !== "string") return [];
    return [{ platform: candidate.platform, url: candidate.url }];
  });
}
function identityRecord(row: IdentityRow) {
  return {
    id: row.id, business_name: row.business_name,
    business_name_identity: row.business_name_identity, aliases: row.aliases,
    website_url: row.website_url, website_domain: row.website_domain,
    emails: row.emails, email_domains: row.email_domains,
    instagram: row.instagram_key || row.instagram_url ? { identity: row.instagram_key, url: row.instagram_url } : null,
    youtube: row.youtube_key || row.youtube_url ? { identity: row.youtube_key, url: row.youtube_url } : null,
    telegram: row.telegram_key || row.telegram_url ? { identity: row.telegram_key, url: row.telegram_url } : null,
    x: row.x_key || row.x_url ? { identity: row.x_key, url: row.x_url } : null,
    other_socials: [...(row.linkedin_url ? [{ platform: "linkedin", url: row.linkedin_url }] : []), ...safeOtherSocials(row.other_socials)],
    qualification_status: row.qualification_status, record_status: row.record_status,
    archived_at: row.archived_at ? asIso(row.archived_at) : null,
    categories: row.categories, created_at: asIso(row.created_at), updated_at: asIso(row.updated_at),
    duplicate_of: row.duplicate_of_id ? { id: row.duplicate_of_id, business_name: row.duplicate_of_name } : null,
    linked_duplicate_ids: row.linked_duplicate_ids ?? [],
  };
}
const identitySelect = `SELECT p.id, p.business_name, p.name_key AS business_name_identity,
  p.website_url, p.domain_key AS website_domain,
  p.instagram_key, p.instagram_url, p.youtube_key, p.youtube_url,
  p.telegram_key, p.telegram_url, p.x_key, p.x_url, p.linkedin_url,
  p.other_socials, p.qualification_status, p.status AS record_status,
  p.archived_at, p.categories, p.created_at, p.updated_at,
  (SELECT COALESCE(jsonb_agg(jsonb_build_object('alias', pa.alias, 'identity', pa.alias_key) ORDER BY pa.alias_key), '[]'::jsonb)
   FROM prospect_aliases pa WHERE pa.prospect_id = p.id) AS aliases,
  (SELECT COALESCE(jsonb_agg(jsonb_build_object('email', pe.email, 'identity', pe.normalized_email,
    'domain', split_part(pe.normalized_email, '@', 2)) ORDER BY pe.normalized_email), '[]'::jsonb)
   FROM prospect_emails pe WHERE pe.prospect_id = p.id) AS emails,
  (SELECT COALESCE(array_agg(DISTINCT split_part(pe.normalized_email, '@', 2)
    ORDER BY split_part(pe.normalized_email, '@', 2)), ARRAY[]::text[])
   FROM prospect_emails pe WHERE pe.prospect_id = p.id) AS email_domains,
  (SELECT l.canonical_prospect_id::text FROM prospect_duplicate_links l WHERE l.prospect_id=p.id AND l.restored_at IS NULL LIMIT 1) AS duplicate_of_id,
  (SELECT cp.business_name FROM prospect_duplicate_links l JOIN prospects cp ON cp.id=l.canonical_prospect_id
    WHERE l.prospect_id=p.id AND l.restored_at IS NULL LIMIT 1) AS duplicate_of_name,
  (SELECT COALESCE(array_agg(l.prospect_id::text ORDER BY l.prospect_id), ARRAY[]::text[])
   FROM prospect_duplicate_links l WHERE l.canonical_prospect_id=p.id AND l.restored_at IS NULL) AS linked_duplicate_ids
 FROM prospects p`;

type IdentityRecord = ReturnType<typeof identityRecord>;
type FullExportResponse = {
  records: IdentityRecord[]; total_count: number; returned_count: number;
  next_cursor: string | null; has_more: boolean; snapshot_at: string;
  sync_checkpoint: string | null; checkpoint_note: string;
};
type IncrementalResponse = {
  changes: Array<{ change_seq: string; id: string; operation: string; record: IdentityRecord | null }>;
  returned_count: number; has_more: boolean; next_cursor: string | null;
  checkpoint: string | null; checkpoint_note: string; from_checkpoint: string; watermark: string;
};

/** Full exports are keyset-paged by immutable UUID. Their change watermark and the incremental feed
 * form a convergence protocol, not a cross-request database snapshot. */
export function listProspectIdentities(rawInput: { checkpoint: string; cursor?: string; limit?: number }): Promise<IncrementalResponse>;
export function listProspectIdentities(rawInput?: { checkpoint?: undefined; cursor?: string; limit?: number }): Promise<FullExportResponse>;
export function listProspectIdentities(rawInput: Record<string, unknown>): Promise<FullExportResponse | IncrementalResponse>;
export async function listProspectIdentities(rawInput: Record<string, unknown> = {}) {
  const parsed = inputSchema.safeParse(rawInput);
  if (!parsed.success) {
    if (rawInput.checkpoint !== undefined) invalidCheckpoint("Checkpoint is malformed.");
    if (rawInput.cursor !== undefined) invalidCursor("Pagination cursor or argument combination is invalid.");
    invalidArguments(parsed.error.issues.map((issue) => `${issue.path.join(".") || "input"} - ${issue.message}`).join("; "));
  }
  if (parsed.data.cursor?.startsWith("i1.") && parsed.data.checkpoint === undefined) invalidCheckpoint("Continue incremental paging with the original completed checkpoint.");
  if (parsed.data.checkpoint !== undefined) return listIdentityChanges(parsed.data);

  const cursor = parsed.data.cursor ? parseFullCursor(parsed.data.cursor) : null;
  const db = await getDb();
  const exportStartedAt = cursor ? new Date(cursor.startedMs).toISOString() : new Date().toISOString();
  const countResult = cursor ? null : await db.query<{ count: string; watermark: string }>(
    `SELECT (SELECT count(*)::text FROM prospects) AS count,
       COALESCE((SELECT last_seq::text FROM identity_sync_clock WHERE singleton=true), '0') AS watermark`,
  );
  const totalCount = cursor?.totalCount ?? Number(countResult?.rows[0]?.count ?? 0);
  const watermark = cursor ? null : countResult?.rows[0]?.watermark ?? "0";
  const page = await db.query<IdentityRow>(
    `${identitySelect} WHERE ($1::uuid IS NULL OR p.id > $1::uuid) ORDER BY p.id ASC LIMIT $2`,
    [cursor?.afterId ?? null, parsed.data.limit + 1],
  );
  const hasMore = page.rows.length > parsed.data.limit;
  const selected = hasMore ? page.rows.slice(0, parsed.data.limit) : page.rows;
  const last = selected.at(-1);
  return {
    records: selected.map(identityRecord), total_count: totalCount,
    returned_count: selected.length,
    next_cursor: hasMore && last ? encodeFullCursor(last.id, totalCount, cursor?.startedMs ?? Date.parse(exportStartedAt)) : null,
    has_more: hasMore, snapshot_at: exportStartedAt,
    sync_checkpoint: watermark,
    checkpoint_note: "Save sync_checkpoint only after the complete export is applied. Reconcile incremental changes from this watermark to converge changes during paging.",
  };
}

async function listIdentityChanges(input: z.infer<typeof inputSchema>) {
  const cursor = input.cursor ? parseIncrementalCursor(input.cursor) : null;
  const since = cursor?.since ?? input.checkpoint!;
  if (cursor && input.checkpoint !== since) invalidCheckpoint("Incremental cursor does not match the supplied checkpoint.");
  if (BigInt(since) > maxSignedBigint) invalidCheckpoint("Checkpoint is unsupported.");
  const db = await getDb();
  const liveWatermark = (await db.query<{ watermark: string }>(
    "SELECT COALESCE((SELECT last_seq::text FROM identity_sync_clock WHERE singleton=true), '0') AS watermark",
  )).rows[0]?.watermark ?? "0";
  const watermark = cursor?.watermark ?? liveWatermark;
  if (BigInt(since) > BigInt(watermark)) invalidCheckpoint("Checkpoint is ahead of Growth or unsupported.");
  if (BigInt(watermark) > BigInt(liveWatermark)) invalidCursor("Incremental cursor watermark is ahead of Growth.");
  if (cursor && (BigInt(cursor.afterSeq) < BigInt(since) || BigInt(cursor.afterSeq) > BigInt(watermark))) invalidCursor("Incremental cursor is outside its checkpoint boundary.");
  const after = cursor?.afterSeq ?? since;
  const changes = await db.query<{ change_seq: string; prospect_id: string; operation: string }>(
    `SELECT changes.change_seq::text, changes.prospect_id::text, changes.operation FROM prospect_identity_changes AS changes
      WHERE changes.change_seq > $1::bigint AND changes.change_seq <= $2::bigint
      ORDER BY changes.change_seq ASC LIMIT $3`, [after, watermark, input.limit + 1],
  );
  const hasMore = changes.rows.length > input.limit;
  const selected = hasMore ? changes.rows.slice(0, input.limit) : changes.rows;
  const ids = [...new Set(selected.filter((row) => row.operation !== "delete").map((row) => row.prospect_id))];
  const records = ids.length ? await db.query<IdentityRow>(`${identitySelect} WHERE p.id = ANY($1::uuid[])`, [ids]) : { rows: [] as IdentityRow[] };
  const recordsById = new Map(records.rows.map((row) => [row.id, identityRecord(row)]));
  const items = selected.map((change) => ({
    change_seq: change.change_seq,
    id: change.prospect_id,
    operation: recordsById.has(change.prospect_id) ? "upsert" : "delete",
    record: recordsById.get(change.prospect_id) ?? null,
  }));
  const last = selected.at(-1);
  return {
    changes: items, returned_count: items.length, has_more: hasMore,
    next_cursor: hasMore && last ? encodeIncrementalCursor(last.change_seq, watermark, since) : null,
    checkpoint: hasMore ? null : watermark,
    checkpoint_note: hasMore ? "Do not advance checkpoint until every page through this fixed watermark is applied." : "Batch complete; atomically apply all changes before persisting this checkpoint.",
    from_checkpoint: since, watermark,
  };
}
