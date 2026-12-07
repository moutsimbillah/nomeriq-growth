import { assertSameOrigin } from "@/lib/auth/request";
import { requireFounder } from "@/lib/auth/session";
import { fail, ok, readJson } from "@/lib/api";
import { getOAuthLifecycle, revokeOAuthClient, revokeOAuthGrant } from "@/lib/oauth/server";
import { AppError } from "@/lib/utils";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  try {
    await requireFounder();
    return ok(await getOAuthLifecycle(), { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return fail(error);
  }
}

export async function DELETE(request: Request) {
  try {
    assertSameOrigin(request);
    await requireFounder();
    const body = await readJson<{ client_id?: unknown; grant_id?: unknown }>(request);
    const clientId = typeof body.client_id === "string" ? body.client_id.trim() : "";
    const grantId = typeof body.grant_id === "string" ? body.grant_id.trim() : "";
    if (Boolean(clientId) === Boolean(grantId)) {
      throw new AppError("Provide exactly one of client_id or grant_id.", 400, "invalid_request");
    }
    const revoked = clientId
      ? await revokeOAuthClient(clientId)
      : await revokeOAuthGrant(grantId);
    if (!revoked) throw new AppError("OAuth client or grant not found.", 404, "not_found");
    return ok({ revoked: true });
  } catch (error) {
    return fail(error);
  }
}
