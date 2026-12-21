import { NextResponse } from "next/server";
import { z } from "zod";
import { requireFounder } from "@/lib/auth/session";
import { assertSameOrigin } from "@/lib/auth/request";
import { fail, readJson } from "@/lib/api";
import { resetRevokedNom9Enrollment } from "@/lib/agent/nom9-enrollment";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export async function POST(request: Request) {
  try {
    assertSameOrigin(request);
    const founder = await requireFounder();
    const { companyId, agentId } = z.object({ companyId: z.uuid(), agentId: z.uuid() }).strict().parse(await readJson(request));
    await resetRevokedNom9Enrollment(companyId, agentId, founder.id);
    return NextResponse.json({ ok: true }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) { return fail(error); }
}
