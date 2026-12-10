import { describe, expect, it } from "vitest";
import { DiscoveryIdentityBudget } from "../lib/assets/discovery-budget";

describe("discovery identity budget", () => {
  it("retains admission history independently of the active asset count", () => {
    const budget = new DiscoveryIdentityBudget();
    for (let index = 0; index < 250; index++) {
      expect(budget.admit(`https://example.test/rejected-${index}`)).toBe(true);
    }
    expect(budget.admit("https://example.test/valid.png")).toBe(true);
  });

  it("bounds distinct identities without forgetting admitted entries", () => {
    const budget = new DiscoveryIdentityBudget();
    for (let index = 0; index < 4096; index++) {
      expect(budget.admit(`https://example.test/${index}`)).toBe(true);
    }
    expect(budget.admit("https://example.test/extra")).toBe(false);
    expect(budget.admit("https://example.test/0")).toBe(true);
    budget.clear();
    expect(budget.admit("https://example.test/extra")).toBe(true);
  });
});
