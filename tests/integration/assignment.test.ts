import { afterAll, describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import { prisma } from "@/lib/db";
import { hashPassword } from "@/lib/security/passwords";
import { issueSession } from "@/lib/auth/sessions";
import { encryptString } from "@/lib/crypto/field-encryption";
import { POST as revealCandidate } from "@/app/api/staff/candidates/[id]/sensitive/route";
import { POST as revealEmployer } from "@/app/api/staff/employers/[id]/sensitive/route";

const stamp = `assign-${Date.now()}`;
const staffEmail = `${stamp}-staff@harbourlight.example`;
const adminEmail = `${stamp}-admin@harbourlight.example`;
const employerEmail = `${stamp}-employer@harbourlight.example`;
const passport = "K1234567A";

function call(
  handler: (req: NextRequest, context: { params: Promise<{ id: string }> }) => Promise<Response>,
  path: string,
  token: string,
  csrf: string,
  body: unknown,
  id: string,
) {
  const request = new NextRequest(`http://localhost:3000${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: "http://localhost:3000",
      cookie: `hl_session=${token}; hl_csrf=${csrf}`,
      "x-csrf-token": csrf,
    },
    body: JSON.stringify(body),
  });
  return handler(request, { params: Promise.resolve({ id }) });
}

afterAll(async () => {
  await prisma.candidate.deleteMany({ where: { email: `${stamp}@helpers.example` } });
  await prisma.employer.deleteMany({ where: { email: employerEmail } });
  await prisma.user.deleteMany({ where: { email: { in: [staffEmail, adminEmail, employerEmail] } } });
  await prisma.$disconnect();
});

describe("staff assignment gate", () => {
  it("denies unassigned staff and allows an admin and an assigned staff member", async () => {
    const previous = process.env.STAFF_ASSIGNMENT_REQUIRED;
    delete process.env.STAFF_ASSIGNMENT_REQUIRED;
    const passwordHash = await hashPassword("Harbourlight-Dev-1");
    const staff = await prisma.user.create({
      data: { email: staffEmail, name: "Unassigned Staff", role: "STAFF", passwordHash, totpSetupDueAt: null },
    });
    const admin = await prisma.user.create({
      data: { email: adminEmail, name: "Assignment Admin", role: "ADMIN", passwordHash, totpSetupDueAt: null },
    });
    const employer = await prisma.employer.create({
      data: {
        fullName: "Assignment Household",
        email: employerEmail,
        phone: "+65 6000 1111",
        householdSize: 3,
        budgetMinSgd: 500,
        budgetMaxSgd: 800,
        startDate: new Date("2026-12-01"),
        housingType: "HDB",
        addressArea: "Tampines",
        nricEnc: encryptString("S1234567A"),
      },
    });
    const candidate = await prisma.candidate.create({
      data: {
        fullName: "Assignment Helper",
        email: `${stamp}@helpers.example`,
        nationality: "Philippines",
        dateOfBirth: new Date("1994-04-02"),
        sex: "FEMALE",
        educationYears: 10,
        experienceYears: 3,
        skills: ["CHILD_CARE"],
        languages: ["English"],
        salaryExpectationSgd: 600,
        availableFrom: new Date("2026-12-01"),
        passportNumberEnc: encryptString(passport),
      },
    });
    await prisma.shortlist.create({ data: { employerId: employer.id, candidateId: candidate.id } });

    const staffCsrf = "a".repeat(32);
    const staffSession = await issueSession({ user: staff, csrf: staffCsrf });
    const adminCsrf = "b".repeat(32);
    const adminSession = await issueSession({ user: admin, csrf: adminCsrf });
    const reason = {
      field: "passport",
      reasonCode: "IDENTITY_CHECK",
      reasonText: "Checking the passport before a filing.",
    };

    const denied = await call(
      revealCandidate,
      `/api/staff/candidates/${candidate.id}/sensitive`,
      staffSession.token,
      staffCsrf,
      reason,
      candidate.id,
    );
    expect(denied.status).toBe(403);
    expect(await denied.text()).not.toContain(passport);

    const householdDenied = await call(
      revealEmployer,
      `/api/staff/employers/${employer.id}/sensitive`,
      staffSession.token,
      staffCsrf,
      { ...reason, field: "nric" },
      employer.id,
    );
    expect(householdDenied.status).toBe(403);

    const adminReveal = await call(
      revealCandidate,
      `/api/staff/candidates/${candidate.id}/sensitive`,
      adminSession.token,
      adminCsrf,
      reason,
      candidate.id,
    );
    expect(adminReveal.status).toBe(200);
    expect(((await adminReveal.json()) as { value: string }).value).toBe(passport);

    await prisma.staffAssignment.create({ data: { staffId: staff.id, candidateId: candidate.id } });
    const allowed = await call(
      revealCandidate,
      `/api/staff/candidates/${candidate.id}/sensitive`,
      staffSession.token,
      staffCsrf,
      reason,
      candidate.id,
    );
    expect(allowed.status).toBe(200);
    const household = await call(
      revealEmployer,
      `/api/staff/employers/${employer.id}/sensitive`,
      staffSession.token,
      staffCsrf,
      { ...reason, field: "nric" },
      employer.id,
    );
    expect(household.status).toBe(200);

    if (previous === undefined) delete process.env.STAFF_ASSIGNMENT_REQUIRED;
    else process.env.STAFF_ASSIGNMENT_REQUIRED = previous;
  });
});
