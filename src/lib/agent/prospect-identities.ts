import { z } from "zod";
import { getDb } from "@/lib/db/client";
import { AppError } from "@/lib/utils";

const utcTimestamp = z.string().datetime({ offset: false });
const cursorSchema = z.object({
  version: z.literal(1),
  afterId: z.string().uuid(),
  exportStartedAt: utcTimestamp,
  totalCount: z.number().int().nonnegative(),
}).strict();

const inputSchema = z.object({
  limit: z.number().int().min(1).max(500).default(100),
  cursor: z.string().min(1).max(2048).optional(),
}).strict();

function invalidArguments(message: string): never {
  throw new AppError(`Invalid arguments: ${message}`, 400, "invalid_arguments");
}

function encodeCursor(value: z.infer<typeof cursorSchema>): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}

function decodeCursor(value: string) {
  try {
    const decoded = cursorSchema.safeParse(JSON.parse(Buffer.from(value, "base64url").toString("utf8")));
    if (!decoded.success) invalidArguments("cursor is invalid.");
    return decoded.data;
  } catch (error) {
    if (error instanceof AppError) throw error;
    return invalidArguments("cursor is invalid.");
  }
}

type IdentityRow = {
  id: string;
  business_name: string;
  business_name_identity: string;
  aliases: Array<{ alias: string; identity: string }>;
  website_url: string | null;
  website_domain: string | null;
  emails: Array<{ email: string; identity: string; domain: string }>;
  email_domains: string[];
  instagram_key: string | null;
  instagram_url: string | null;
  youtube_key: string | null;
  youtube_url: string | null;
  telegram_key: string | null;
  telegram_url: string | null;
  x_key: string | null;
  x_url: string | null;
  linkedin_url: string | null;
  other_socials: unknown[];
  qualification_status: string;
  record_status: string;
  archived_at: Date | string | null;
  categories: unknown;
  created_at: Date | string;
  updated_at: Date | string;
};

function asIso(value: Date | string): string {
  return new Date(value).toISOString();
}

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
    id: row.id,
    business_name: row.business_name,
    business_name_identity: row.business_name_identity,
    aliases: row.aliases,
    website_url: row.website_url,
    // domain_key is Growth's canonical business-domain identity.
    website_domain: row.website_domain,
    emails: row.emails,
    email_domains: row.email_domains,
    instagram: row.instagram_key || row.instagram_url
      ? { identity: row.instagram_key, url: row.instagram_url }
      : null,
    youtube: row.youtube_key || row.youtube_url
      ? { identity: row.youtube_key, url: row.youtube_url }
      : null,
    telegram: row.telegram_key || row.telegram_url
      ? { identity: row.telegram_key, url: row.telegram_url }
      : null,
    x: row.x_key || row.x_url ? { identity: row.x_key, url: row.x_url } : null,
    other_socials: [
      ...(row.linkedin_url ? [{ platform: "linkedin", url: row.linkedin_url }] : []),
      ...safeOtherSocials(row.other_socials),
    ],
    qualification_status: row.qualification_status,
    record_status: row.record_status,
    archived_at: row.archived_at ? asIso(row.archived_at) : null,
    categories: row.categories,
    created_at: asIso(row.created_at),
    updated_at: asIso(row.updated_at),
  };
}

/**
 * Read a bounded page of prospect identities. Cursors advance by immutable,
 * unique prospect ID. Concurrent changes are not transactionally snapshotted;
 * callers should periodically refresh the complete cache.
 */
export async function listProspectIdentities(rawInput: Record<string, unknown>) {
  const parsed = inputSchema.safeParse(rawInput);
  if (!parsed.success) invalidArguments(parsed.error.issues.map((issue) => `${issue.path.join(".") || "input"} - ${issue.message}`).join("; "));

  let exportStartedAt: string;
  let afterId: string | null = null;
  let totalCount: number | null = null;

  if (parsed.data.cursor) {
    const cursor = decodeCursor(parsed.data.cursor);
    exportStartedAt = cursor.exportStartedAt;
    afterId = cursor.afterId;
    totalCount = cursor.totalCount;
  } else {
    exportStartedAt = new Date().toISOString();
  }

  const db = await getDb();
  if (totalCount === null) {
    const count = await db.query<{ total_count: string }>(
      "SELECT count(*)::text AS total_count FROM prospects",
    );
    totalCount = Number(count.rows[0]?.total_count ?? 0);
  }
  const page = await db.query<IdentityRow>(
    `SELECT p.id, p.business_name, p.name_key AS business_name_identity,
      p.website_url, p.domain_key AS website_domain,
      p.instagram_key, p.instagram_url, p.youtube_key, p.youtube_url,
      p.telegram_key, p.telegram_url, p.x_key, p.x_url, p.linkedin_url,
      p.other_socials, p.qualification_status, p.status AS record_status,
      p.archived_at, p.categories, p.created_at, p.updated_at,
      (SELECT COALESCE(jsonb_agg(jsonb_build_object(
          'alias', pa.alias, 'identity', pa.alias_key
        ) ORDER BY pa.alias_key), '[]'::jsonb)
         FROM prospect_aliases pa WHERE pa.prospect_id = p.id) AS aliases,
      (SELECT COALESCE(jsonb_agg(jsonb_build_object(
          'email', pe.email,
          'identity', pe.normalized_email,
          'domain', split_part(pe.normalized_email, '@', 2)
        ) ORDER BY pe.normalized_email), '[]'::jsonb)
         FROM prospect_emails pe WHERE pe.prospect_id = p.id) AS emails,
      (SELECT COALESCE(array_agg(DISTINCT split_part(pe.normalized_email, '@', 2)
          ORDER BY split_part(pe.normalized_email, '@', 2)), ARRAY[]::text[])
         FROM prospect_emails pe WHERE pe.prospect_id = p.id) AS email_domains
     FROM prospects p
     WHERE ($1::uuid IS NULL OR p.id > $1::uuid)
     ORDER BY p.id ASC
     LIMIT $2`,
    [afterId, parsed.data.limit + 1],
  );

  const hasMore = page.rows.length > parsed.data.limit;
  const selected = hasMore ? page.rows.slice(0, parsed.data.limit) : page.rows;
  const last = selected.at(-1);
  const nextCursor = hasMore && last
    ? encodeCursor({
        version: 1,
        afterId: last.id,
        exportStartedAt,
        totalCount,
      })
    : null;

  return {
    records: selected.map(identityRecord),
    total_count: totalCount,
    returned_count: selected.length,
    next_cursor: nextCursor,
    has_more: hasMore,
    // Informational request-start time only. Pages are not a transactional snapshot.
    snapshot_at: exportStartedAt,
  };
}
