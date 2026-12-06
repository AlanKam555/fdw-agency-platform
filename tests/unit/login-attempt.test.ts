import { describe, expect, it } from "vitest";
import { loginAttemptDigest } from "@/lib/services/accounts";

describe("failed sign-in digest", () => {
  it("is stable for the same address and does not contain it", () => {
    const left = loginAttemptDigest("Ada@Example.com");
    const right = loginAttemptDigest("  ada@example.com ");
    expect(left).toBe(right);
    expect(left).not.toContain("ada@example.com");
    expect(left).not.toBe(loginAttemptDigest("other@example.com"));
    expect(left).toMatch(/^[a-f0-9]{64}$/);
  });
});
