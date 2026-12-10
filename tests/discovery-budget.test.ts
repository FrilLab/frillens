import { describe, expect, it } from "vitest";
import {
  DiscoveryIdentityBudget,
  discoveryMetadataFits,
} from "../lib/assets/discovery-budget";

describe("discovery identity budget", () => {
  it("retains admission history independently of the active asset count", () => {
    const budget = new DiscoveryIdentityBudget();
    for (let index = 0; index < 250; index++) {
      expect(budget.admit(`https://example.test/rejected-${index}`)).toBe(true);
    }
    expect(budget.admit("https://example.test/valid.png")).toBe(true);
  });

  it("admits short metadata records beyond the old 1000-count cap", () => {
    expect(discoveryMetadataFits(1500, 1500 * 40)).toBe(true);
    expect(discoveryMetadataFits(1500, 1500 * 400)).toBe(false);
    expect(discoveryMetadataFits(4096, 4096 * 40)).toBe(false);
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
