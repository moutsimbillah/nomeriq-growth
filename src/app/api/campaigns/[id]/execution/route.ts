import { NextResponse } from "next/server";
import { z } from "zod";
import { requireEditor } from "@/lib/auth/session";
import { fail } from "@/lib/api";
import { getCampaignExecutionData } from "@/lib/services/campaign-execution";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const querySchema = z
  .object({
    limit: z.coerce.number().int().min(1).max(100).default(25),
    offset: z.coerce.number().int().min(0).max(5000).default(0),
    status: z
      .enum([
        "queued",
        "processing",
        "accepted",
        "sandbox",
        "uncertain",
        "bounced",
        "failed",
        "skipped",
        "unclassified",
      ])
      .optional(),
    query: z.string().max(120).optional(),
    sender: z.string().max(120).optional(),
    prospect: z.string().max(120).optional(),
    type: z.string().max(120).optional(),
    reason: z.string().max(120).optional(),
    sort: z.enum(["position", "businessName", "sender", "type", "reason", "status", "lastActivity"]).default("position"),
    direction: z.enum(["asc", "desc"]).default("asc"),
    activityQuery: z.string().max(120).optional(),
    activityLimit: z.coerce.number().int().min(1).max(100).default(25),
    activityOffset: z.coerce.number().int().min(0).max(5000).default(0),
    eventLimit: z.coerce.number().int().min(1).max(100).default(25),
    eventOffset: z.coerce.number().int().min(0).max(5000).default(0),
    attemptLimit: z.coerce.number().int().min(1).max(100).default(25),
    attemptOffset: z.coerce.number().int().min(0).max(5000).default(0),
    runLimit: z.coerce.number().int().min(1).max(100).default(25),
    runOffset: z.coerce.number().int().min(0).max(5000).default(0),
    activityLevel: z
      .enum([
        "item_skipped",
        "system_failure",
        "paused",
        "resumed",
        "completed",
        "auto_started",
        "auto_start_held",
      ])
      .optional(),
  })
  .strict();

export async function GET(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  try {
    await requireEditor();
    const { id } = await context.params;
    const campaignId = z.string().uuid().parse(id);
    const params = Object.fromEntries(new URL(request.url).searchParams.entries());
    const input = querySchema.parse(params);
    const data = await getCampaignExecutionData(campaignId, input);
    return NextResponse.json({ ok: true, data });
  } catch (error) {
    return fail(error);
  }
}
