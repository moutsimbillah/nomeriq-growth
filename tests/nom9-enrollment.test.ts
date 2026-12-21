import { generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { authorizeNom9Enrollment, enrollNom9Researcher, resetRevokedNom9Enrollment } from "@/lib/agent/nom9-enrollment";
import { authenticateApiKey, requireScope } from "@/lib/agent/apiKeys";
import { closeDb, getDb } from "@/lib/db/client";

const company = randomUUID(), agent = randomUUID();
const { privateKey, publicKey } = generateKeyPairSync("ed25519");
function request(id = agent, overrides: Record<string, unknown> = {}) {
  const now = Math.floor(Date.now() / 1000);
  const payload = Buffer.from(JSON.stringify({ aud: "nomeriq-growth:nom9-research-enrollment",
    companyId: company, agentId: id, role: "researcher", iat: now, exp: now + 30, ...overrides })).toString("base64url");
  const signature = sign(null, Buffer.from(payload), privateKey).toString("base64url");
  return new Request("https://example.test", { headers: { authorization: "Bearer " + payload + "." + signature } });
}
afterEach(() => vi.unstubAllEnvs());
afterAll(() => closeDb());
describe("NOM-9 researcher enrollment", () => {
  it("requires a signed, current, identity-bound assertion", () => {
    vi.stubEnv("NOM9_ENROLLMENT_PUBLIC_KEY", publicKey.export({type:"spki",format:"pem"}).toString());
    vi.stubEnv("NOM9_ENROLLMENT_COMPANY_ID", company);
    expect(() => authorizeNom9Enrollment(request(), company, agent)).not.toThrow();
    expect(() => authorizeNom9Enrollment(request(), company, randomUUID())).toThrow();
    expect(() => authorizeNom9Enrollment(request(agent, {role:"ceo"}), company, agent)).toThrow();
    expect(() => authorizeNom9Enrollment(request(agent, {exp:1}), company, agent)).toThrow();
    expect(() => authorizeNom9Enrollment(request(), randomUUID(), agent)).toThrow();
  });
  it("issues distinct scoped keys, reuses bindings and rejects revoked credentials", async () => {
    const first = await enrollNom9Researcher(company, agent);
    expect(await enrollNom9Researcher(company, agent)).toEqual(first);
    const second = await enrollNom9Researcher(company, randomUUID());
    expect(second.keyId).not.toBe(first.keyId);
    const identity = await authenticateApiKey(requestKey(first.key));
    expect(identity.scopes).toContain("research:write");
    expect(() => requireScope(identity, "followups:write")).toThrow();
    expect(() => requireScope(identity, "conversations:read")).toThrow();
    const db = await getDb();
    await db.query("UPDATE api_keys SET revoked_at=now() WHERE id=$1", [first.keyId]);
    await expect(enrollNom9Researcher(company, agent)).rejects.toThrow(/revoked/);
    await expect(authenticateApiKey(requestKey(first.key))).rejects.toThrow();
  });
});
function requestKey(key: string) {
  return new Request("https://example.test", { headers: { authorization: "Bearer " + key } });
}
it("requires explicit recovery for revoked credentials and issues a distinct replacement", async () => {
  const id = randomUUID();
  const initial = await enrollNom9Researcher(company, id);
  await expect(resetRevokedNom9Enrollment(company, id, randomUUID())).rejects.toThrow(/Only revoked/);
  const db = await getDb();
  await db.query("UPDATE api_keys SET revoked_at=now() WHERE id=$1", [initial.keyId]);
  await expect(enrollNom9Researcher(company, id)).rejects.toThrow(/revoked/);
  await resetRevokedNom9Enrollment(company, id, randomUUID());
  const next = await enrollNom9Researcher(company, id);
  expect(next.keyId).not.toBe(initial.keyId);
  await expect(authenticateApiKey(requestKey(initial.key))).rejects.toThrow();
  expect((await authenticateApiKey(requestKey(next.key))).scopes).toContain("research:write");
});
