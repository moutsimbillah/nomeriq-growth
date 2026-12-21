import { NextResponse } from "next/server";
import { z } from "zod";
import { authorizeNom9Enrollment, enrollNom9Researcher } from "@/lib/agent/nom9-enrollment";
import { fail, readJson } from "@/lib/api";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const schema = z.object({ companyId: z.uuid(), agentId: z.uuid() }).strict();

export async function POST(request: Request) {
  try {
    const input = schema.parse(await readJson(request));
    const companyId = input.companyId.toLowerCase();
    const agentId = input.agentId.toLowerCase();
    authorizeNom9Enrollment(request, companyId, agentId);
    const result = await enrollNom9Researcher(companyId, agentId);
    return NextResponse.json({ ok: true, data: result }, {
      headers: { "Cache-Control": "no-store, private", "Pragma": "no-cache" },
    });
  } catch (error) { return fail(error); }
}