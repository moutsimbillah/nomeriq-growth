import type { LeadFinding } from "@/lib/leads/model";
import { isSharedIdentityHost } from "@/lib/leads/identity";

/**
 * A minimal binary assessment for tests whose subject is something else.
 *
 * The backend still checks both mandatory findings and their source attribution. Optional
 * enrichment is deliberately absent so these fixtures exercise qualification without it.
 * A fixture using it is verified for the right reason
 * rather than through a legacy `qualificationStatus: "verified"` label, which now saves a candidate.
 */
export function assessmentFor(website: string, options: { email?: boolean; emailSourceUrl?: string } = {}) {
  const site = website.replace(/\/$/, "");
  const profileSource = isSharedIdentityHost(site);
  const observedAt = new Date().toISOString();
  const fact = (area: LeadFinding["area"]): LeadFinding => ({
    area,
    summary: `Synthetic official ${area} evidence observed on the provider's own site`,
    sourceUrl: area === "email" ? options.emailSourceUrl ?? `${site}/contact` : profileSource ? site : `${site}/signals`,
    observedAt,
    verdict: "present",
  });
  const areas: LeadFinding["area"][] = ["paid_signals"];
  if (options.email !== false) areas.push("email");
  return { assessedAt: observedAt, eligibility: "eligible" as const, findings: areas.map(fact) };
}
