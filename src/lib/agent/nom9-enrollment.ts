import { createHash, createPublicKey, randomBytes, randomUUID, verify } from "node:crypto";
import { decryptSecret, encryptSecret } from "@/lib/auth/crypto";
import { getDb } from "@/lib/db/client";
import { AppError } from "@/lib/utils";

export interface EnrollmentIdentity { companyId: string; agentId: string }
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const deny = () => new AppError("Enrollment is not authorized.", 403, "enrollment_denied");

// The Paperclip host signs a short-lived assertion only after checking its
// current lifecycle lease and the founder-approved researcher policy.
// The public key alone cannot issue assertions.
export function authorizeNom9Enrollment(request: Request, companyId: string, agentId: string): void {
  const publicKey = process.env.NOM9_ENROLLMENT_PUBLIC_KEY?.trim();
  const company = process.env.NOM9_ENROLLMENT_COMPANY_ID?.trim().toLowerCase();
  const token = request.headers.get("authorization")?.match(/^Bearer ([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/)?.slice(1);
  if (!publicKey || company !== companyId || !UUID.test(companyId) || !UUID.test(agentId) || !token) throw deny();
  try {
    const key = createPublicKey(publicKey);
    if (key.asymmetricKeyType !== "ed25519") throw deny();
    const [payload, signature] = token;
    const sig = Buffer.from(signature, "base64url");
    if (sig.length !== 64 || !verify(null, Buffer.from(payload), key, sig)) throw deny();
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as Record<string, unknown>;
    const now = Math.floor(Date.now() / 1000);
    if (claims.aud !== "nomeriq-growth:nom9-research-enrollment" ||
        claims.companyId !== companyId || claims.agentId !== agentId ||
        claims.role !== "researcher" || !Number.isSafeInteger(claims.iat) ||
        !Number.isSafeInteger(claims.exp) || Number(claims.iat) > now ||
        Number(claims.exp) <= now || Number(claims.exp) - Number(claims.iat) > 60 ||
        Number(claims.exp) <= Number(claims.iat)) throw deny();
  } catch { throw deny(); }
}

const RESEARCH_SCOPES = ["research:read", "research:write", "drafts:write", "progress:read", "product_truth:read"];

export async function enrollNom9Researcher(companyId: string, agentId: string): Promise<{ key: string; keyId: string }> {
  const db = await getDb();
  return db.transaction(async (tx) => {
    await tx.query(`INSERT INTO nom9_research_enrollments (company_id, agent_id)
      VALUES ($1, $2) ON CONFLICT DO NOTHING`, [companyId, agentId]);
    const row = (await tx.query<{ api_key_id: string | null; encrypted_key: string | null }>(
      `SELECT api_key_id, encrypted_key FROM nom9_research_enrollments
       WHERE company_id=$1 AND agent_id=$2 FOR UPDATE`, [companyId, agentId])).rows[0];
    if (!row) throw new Error("Enrollment reservation unavailable");
    if (row.api_key_id && row.encrypted_key) {
      const keyRow = (await tx.query<{ key_hash: string; revoked_at: unknown; expires_at: unknown }>(
        "SELECT key_hash, revoked_at, expires_at FROM api_keys WHERE id=$1", [row.api_key_id])).rows[0];
      if (!keyRow || keyRow.revoked_at || (keyRow.expires_at && new Date(String(keyRow.expires_at)).getTime() <= Date.now())) {
        throw new AppError("Enrollment was revoked or expired; administrator action is required.", 403, "enrollment_revoked");
      }
      const envelope = JSON.parse(decryptSecret(row.encrypted_key)) as { company: string; agent: string; key: string };
      if (envelope.company !== companyId || envelope.agent !== agentId ||
          createHash("sha256").update(envelope.key).digest("hex") !== keyRow.key_hash) {
        throw new Error("Enrollment binding mismatch");
      }
      return { key: envelope.key, keyId: row.api_key_id };
    }
    if (row.api_key_id || row.encrypted_key) throw new Error("Incomplete enrollment binding");
    const key = "ng_live_" + randomBytes(32).toString("base64url");
    const keyId = randomUUID();
    const encrypted = encryptSecret(JSON.stringify({ company: companyId, agent: agentId, key }));
    await tx.query(`INSERT INTO api_keys (id,name,assistant,key_prefix,key_hash,scopes,expires_at)
      VALUES ($1,$2,'hermes',$3,$4,$5::jsonb,now() + interval '90 days')`,
      [keyId, "NOM-9 researcher " + agentId, key.slice(0, 15), createHash("sha256").update(key).digest("hex"), JSON.stringify(RESEARCH_SCOPES)]);
    await tx.query(`UPDATE nom9_research_enrollments SET api_key_id=$3, encrypted_key=$4
      WHERE company_id=$1 AND agent_id=$2`, [companyId, agentId, keyId, encrypted]);
    await tx.query(`INSERT INTO audit_log (id,actor_type,actor_id,action,entity_type,entity_id,metadata)
      VALUES ($1,'service',$2,'nom9.research_enrolled','api_key',$3,$4::jsonb)`,
      [randomUUID(), companyId, keyId, JSON.stringify({ agentId })]);
    return { key, keyId };
  });
}

/** Founder-only recovery. Revocation is never silently undone by a lifecycle retry. */
export async function resetRevokedNom9Enrollment(companyId: string, agentId: string, founderId: string): Promise<void> {
  const db = await getDb();
  await db.transaction(async tx => {
    const row = (await tx.query<{ api_key_id: string | null }>(
      "SELECT api_key_id FROM nom9_research_enrollments WHERE company_id=$1 AND agent_id=$2 FOR UPDATE",
      [companyId, agentId])).rows[0];
    if (!row?.api_key_id) throw new AppError("Enrollment not found.", 404, "enrollment_missing");
    const key = (await tx.query<{ revoked_at: unknown; expires_at: unknown }>(
      "SELECT revoked_at, expires_at FROM api_keys WHERE id=$1 FOR UPDATE", [row.api_key_id])).rows[0];
    if (!key || (!key.revoked_at && (!key.expires_at || new Date(String(key.expires_at)).getTime() > Date.now())))
      throw new AppError("Only revoked or expired enrollments can be reset.", 409, "enrollment_active");
    await tx.query("UPDATE api_keys SET revoked_at=COALESCE(revoked_at,now()) WHERE id=$1", [row.api_key_id]);
    await tx.query("UPDATE nom9_research_enrollments SET api_key_id=NULL, encrypted_key=NULL WHERE company_id=$1 AND agent_id=$2",
      [companyId, agentId]);
    await tx.query(`INSERT INTO audit_log (id,actor_type,actor_id,action,entity_type,entity_id,metadata)
      VALUES ($1,'user',$2,'nom9.research_enrollment_reset','api_key',$3,$4::jsonb)`,
      [randomUUID(), founderId, row.api_key_id, JSON.stringify({ companyId, agentId })]);
  });
}
