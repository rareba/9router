import { describe, expect, it } from "vitest";
import { getDeactivatedProviderIds, getStatusVariant } from "../../src/shared/utils/connectionStatus.js";

describe("getStatusVariant", () => {
  it.each([
    ["variant_active", [true, "active"], "success"],
    ["variant_success", [true, "success"], "success"],
    ["variant_error", [true, "expired"], "error"],
    ["variant_inactive", [false, "success"], "default"],
    ["variant_unknown", [true, "pending"], "default"],
  ])("%s", (_case, input, expected) => {
    expect(getStatusVariant(...input)).toBe(expected);
  });
});

describe("getDeactivatedProviderIds", () => {
  it.each([
    ["providers_all_disabled", [{"provider": "fixture-provider", "isActive": false}, {"provider": "fixture-provider", "isActive": false}], ["fixture-provider"]],
    ["providers_mixed", [{"provider": "fixture-provider", "isActive": false}, {"provider": "fixture-provider", "isActive": true}], []],
    ["providers_missing_flag", [{"provider": "fixture-provider", "isActive": false}, {"provider": "fixture-provider"}], []],
    ["providers_empty", [], []],
  ])("%s", (_case, input, expected) => {
    expect([...getDeactivatedProviderIds(input)].sort()).toEqual(expected);
  });
});
