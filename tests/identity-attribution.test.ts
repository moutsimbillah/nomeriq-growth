import { describe, expect, it } from "vitest";
import { isBusinessProfileForName, isBusinessWebsiteUrl } from "@/lib/leads/identity";

describe("Unicode business-name attribution", () => {
  it("folds composed and decomposed accents consistently for official websites and public profiles", () => {
    expect(isBusinessWebsiteUrl("https://fenixtradingai.com", "Fénix Trading AI")).toBe(true);
    expect(isBusinessWebsiteUrl("https://fenixtradingai.com", "Fe\u0301nix Trading AI")).toBe(true);
    expect(isBusinessProfileForName("https://instagram.com/fenixtradingai", "Fénix Trading AI")).toBe(true);
    expect(isBusinessProfileForName("https://instagram.com/fenixtradingai", "Fe\u0301nix Trading AI")).toBe(true);
    expect(isBusinessProfileForName("https://instagram.com/fénixtradingai", "Fénix Trading AI")).toBe(true);
    expect(isBusinessProfileForName("https://instagram.com/fenix%2Ftradingai", "Fénix Trading AI")).toBe(false);
    expect(isBusinessProfileForName("https://instagram.com/fenix%5Ctradingai", "Fénix Trading AI")).toBe(false);
  });

  it("does not attribute unrelated domains or public profiles after accent folding", () => {
    expect(isBusinessWebsiteUrl("https://unrelatedsignals.com", "Fénix Trading AI")).toBe(false);
    expect(isBusinessProfileForName("https://instagram.com/unrelated-signals", "Fénix Trading AI")).toBe(false);
  });
});
