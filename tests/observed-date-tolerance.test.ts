import { describe, expect, it } from "vitest";

import {
  OBSERVED_DATE_TOLERANCE_MS,
  findingSchema,
  observedDate,
} from "@/lib/leads/model";

/**
 * The future-date rule protects data integrity: an observation must never be recorded ahead of
 * the server clock. A small tolerance absorbs ordinary clock skew so that a timestamp the app
 * generated microseconds earlier in the same request is not rejected as "future". These tests pin
 * that the tolerance is small and that a genuinely future date is still refused.
 */
describe("observed-date clock-skew tolerance", () => {
  const finding = (observedAt: string) => ({
    area: "identity" as const,
    summary: "Synthetic official evidence",
    sourceUrl: "https://example.invalid/identity",
    observedAt,
    verdict: "present" as const,
  });

  it("is small enough that a genuinely future observation is still refused", () => {
    expect(OBSERVED_DATE_TOLERANCE_MS).toBeLessThanOrEqual(5_000);
    const wellAhead = new Date(Date.now() + OBSERVED_DATE_TOLERANCE_MS * 12).toISOString();
    expect(observedDate.safeParse(wellAhead).success).toBe(false);
    expect(findingSchema.safeParse(finding(wellAhead)).success).toBe(false);
    const tomorrow = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
    expect(observedDate.safeParse(tomorrow).success).toBe(false);
  });

  it("accepts a timestamp inside the skew window and one in the past", () => {
    const skewed = new Date(Date.now() + OBSERVED_DATE_TOLERANCE_MS).toISOString();
    expect(observedDate.safeParse(skewed).success).toBe(true);
    expect(findingSchema.safeParse(finding(skewed)).success).toBe(true);
    expect(observedDate.safeParse(new Date().toISOString()).success).toBe(true);
    expect(observedDate.safeParse("2026-01-01T00:00:00.000Z").success).toBe(true);
  });
});
