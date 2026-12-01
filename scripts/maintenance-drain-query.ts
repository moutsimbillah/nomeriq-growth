import type { DbClient } from "../src/lib/db/client";

export const UNCONFIRMED_SENT_COPY_COUNT_SQL = `SELECT count(*)::int AS count FROM messages m
  WHERE m.direction = 'outbound' AND m.is_sandbox = false
    AND m.sent_copy_saved_at IS NULL
    AND EXISTS (SELECT 1 FROM outbound_sends os
      WHERE os.draft_id = m.draft_id AND os.status IN ('accepted', 'uncertain'))`;

export async function countUnconfirmedSentCopies(
  db: Pick<DbClient, "query">,
): Promise<number> {
  const result = await db.query<{ count: number }>(UNCONFIRMED_SENT_COPY_COUNT_SQL);
  return Number(result.rows[0]?.count ?? 0);
}
