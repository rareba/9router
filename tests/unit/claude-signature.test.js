import { describe, it, expect } from "vitest";
import { hasClaudeSignaturePrefix, isValidClaudeSignature } from "../../open-sse/utils/claudeSignature.js";

const eForm = Buffer.from([0x12]).toString("base64");
const rForm = Buffer.from(eForm).toString("base64");

describe("hasClaudeSignaturePrefix", () => {
  it.each(["", " \t\n", "Xzzz"])("rejects %j", (signature) => {
    expect(hasClaudeSignaturePrefix(signature)).toBe(false);
  });

  it.each(["Ezzz", "Rzzz", "abc#Ezzz"])("accepts %j", (signature) => {
    expect(hasClaudeSignaturePrefix(signature)).toBe(true);
  });
});

describe("isValidClaudeSignature", () => {
  it.each(["", " \t\n", "Xzzz"])("rejects %j", (signature) => {
    expect(isValidClaudeSignature(signature)).toBe(false);
  });

  it("rejects a marker-valid signature longer than 32 MiB", () => {
    const signature = "EgAA" + "A".repeat(32 * 1024 * 1024);
    expect(isValidClaudeSignature(signature)).toBe(false);
  });

  it("accepts an E-form with the Claude marker", () => {
    expect(isValidClaudeSignature(eForm)).toBe(true);
  });

  it("accepts an R-form wrapping a valid E-form", () => {
    expect(isValidClaudeSignature(rForm)).toBe(true);
  });

  it("rejects an R-form wrapping an E-form with the wrong marker", () => {
    const wrongMarker = Buffer.from([0x13]).toString("base64");
    expect(isValidClaudeSignature(Buffer.from(wrongMarker).toString("base64"))).toBe(false);
  });
});
