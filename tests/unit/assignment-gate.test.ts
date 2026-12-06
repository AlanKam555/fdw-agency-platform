import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/log", () => ({ logEvent: vi.fn() }));

import { logEvent } from "@/lib/log";
import { assignmentRequired, resetAssignmentOptOutWarningForTests } from "@/lib/security/access-control";

const original = process.env.STAFF_ASSIGNMENT_REQUIRED;

afterEach(() => {
  if (original === undefined) delete process.env.STAFF_ASSIGNMENT_REQUIRED;
  else process.env.STAFF_ASSIGNMENT_REQUIRED = original;
  resetAssignmentOptOutWarningForTests();
  vi.mocked(logEvent).mockClear();
});

describe("staff assignment default", () => {
  it("is on when the variable is unset", () => {
    delete process.env.STAFF_ASSIGNMENT_REQUIRED;
    expect(assignmentRequired()).toBe(true);
    expect(logEvent).not.toHaveBeenCalled();
  });

  it("stays on for true and for an unrecognised value", () => {
    process.env.STAFF_ASSIGNMENT_REQUIRED = "true";
    expect(assignmentRequired()).toBe(true);
    process.env.STAFF_ASSIGNMENT_REQUIRED = "yes";
    expect(assignmentRequired()).toBe(true);
  });

  it("opts out only for false, 0, or off and warns once", () => {
    for (const value of ["false", "FALSE", "0", "off"]) {
      resetAssignmentOptOutWarningForTests();
      vi.mocked(logEvent).mockClear();
      process.env.STAFF_ASSIGNMENT_REQUIRED = value;
      expect(assignmentRequired()).toBe(false);
      expect(assignmentRequired()).toBe(false);
      expect(logEvent).toHaveBeenCalledTimes(1);
      expect(logEvent).toHaveBeenCalledWith("warn", "access.assignment_opt_out", {});
    }
  });
});
