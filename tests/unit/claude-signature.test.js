import { describe, expect, it } from "vitest";
import { hasClaudeSignaturePrefix, isValidClaudeSignature } from "../../open-sse/utils/claudeSignature.js";

describe("hasClaudeSignaturePrefix", () => {
  it.each([
    ["prefix_empty", "", false],
    ["prefix_whitespace", "   ", false],
    ["prefix_e", "Eabc", true],
    ["prefix_r", "Rxyz", true],
    ["prefix_cache", "abc#Ezzz", true],
  ])("%s", (_case, input, expected) => {
    expect(hasClaudeSignaturePrefix(input)).toBe(expected);
  });
});

describe("isValidClaudeSignature", () => {
  it.each([
    ["valid_empty", "", false],
    ["valid_bad_prefix", "Xabcd", false],
    ["valid_e", "Eg==", true],
    ["valid_r", "RWc9PQ==", true],
    ["valid_r_wrong_marker", "RXc9PQ==", false],
  ])("%s", (_case, input, expected) => {
    expect(isValidClaudeSignature(input)).toBe(expected);
  });

  it("rejects signatures above 32 MiB", () => {
    expect(isValidClaudeSignature("E".repeat(32 * 1024 * 1024 + 1))).toBe(false);
  });
});
