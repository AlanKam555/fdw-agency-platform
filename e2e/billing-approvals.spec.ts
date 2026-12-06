import { randomBytes } from "node:crypto";
import { expect, test, type APIRequest, type Page } from "@playwright/test";
import bcrypt from "bcryptjs";
import { Client } from "pg";

test.describe.configure({ mode: "serial" });

const password = "Harbourlight-Dev-1";

function id() {
  return `e2e${randomBytes(12).toString("hex")}`;
}

async function withDb<T>(run: (db: Client) => Promise<T>): Promise<T> {
  const db = new Client({ connectionString: process.env.DATABASE_URL });
  await db.connect();
  try {
    return await run(db);
  } finally {
    await db.end();
  }
}

async function signIn(page: Page, email: string) {
  await page.goto("/login");
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill(password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL(/\/(account\/security|dashboard)/);
}

async function signedIn(request: APIRequest, email: string) {
  const ctx = await request.newContext({ baseURL: "http://127.0.0.1:3000" });
  const home = await ctx.get("/login");
  expect(home.ok()).toBeTruthy();
  const before = await ctx.storageState();
  const csrf = before.cookies.find((cookie) => cookie.name === "hl_csrf")?.value ?? "";
  expect(csrf.length).toBeGreaterThanOrEqual(16);
  const logged = await ctx.post("/api/auth/login", {
    headers: { origin: "http://127.0.0.1:3000", "x-csrf-token": csrf },
    data: { email, password },
  });
  expect(logged.ok()).toBeTruthy();
  const after = await ctx.storageState();
  const next = after.cookies.find((cookie) => cookie.name === "hl_csrf")?.value ?? csrf;
  return {
    ctx,
    async post(path: string, data?: unknown) {
      return ctx.post(path, {
        headers: { origin: "http://127.0.0.1:3000", "x-csrf-token": next },
        data,
      });
    },
  };
}

test("staff submit an invoice and an administrator approves it", async ({ page }) => {
  const title = `E2E approval ${Date.now()}`;
  await signIn(page, "staff@harbourlight.example");
  await page.goto("/dashboard/contracts");
  await page.getByLabel("Employer").selectOption({ label: "Priya Menon" });
  await page.getByLabel("Title").fill(title);
  await page.getByLabel("Fee (SGD)").fill("80.00");
  await page.getByLabel("Starts").fill("2026-12-01");
  await page.getByRole("button", { name: "Save contract" }).click();
  await page.getByRole("link", { name: title }).click();
  await page.getByLabel("Amount (SGD)").fill("80.00");
  await page.getByRole("button", { name: "Save invoice" }).click();
  const invoice = page.locator("section").filter({ has: page.getByRole("heading", { level: 2, name: /INV-/ }) });
  const invoiceNumber = (await invoice.getByRole("heading", { level: 2 }).innerText()).trim();
  await invoice.getByLabel("Status").selectOption("ISSUED");
  await invoice.getByRole("button", { name: "Update status" }).click();
  await expect(page.getByText("Waiting for approval")).toBeVisible();

  await page.goto("/dashboard/billing/approvals");
  await expect(page.getByRole("heading", { name: "Your submissions" })).toBeVisible();
  await expect(page.getByText("INVOICE_ISSUE")).toBeVisible();
  await expect(page.locator("article").filter({ hasText: invoiceNumber }).getByRole("button", { name: "Approve" })).toHaveCount(0);

  await page.getByRole("button", { name: "Sign out" }).click();
  await page.waitForURL((url) => url.pathname === "/");
  await signIn(page, "admin@harbourlight.example");
  await page.goto("/dashboard/billing/approvals");
  const card = page.locator("article").filter({ hasText: invoiceNumber });
  await expect(card.getByText("From Jun Wei Lim")).toBeVisible();
  await card.getByRole("button", { name: "Approve" }).click();
  await expect(page.getByText("APPROVED").first()).toBeVisible();

  await page.goto("/dashboard/contracts");
  await page.getByRole("link", { name: title }).click();
  await expect(page.getByText(/ISSUED · SGD 80\.00/)).toBeVisible();

  await withDb(async (db) => {
    const contract = await db.query<{ id: string }>(`SELECT id FROM "ServiceContract" WHERE title = $1`, [title]);
    const contractId = contract.rows[0]?.id;
    if (!contractId) return;
    const invoices = await db.query<{ id: string }>(`SELECT id FROM "Invoice" WHERE "contractId" = $1`, [contractId]);
    const ids = [contractId, ...invoices.rows.map((row) => row.id)];
    await db.query(`DELETE FROM "BillingApproval" WHERE "entityId" = ANY($1::text[])`, [ids]);
    await db.query(`DELETE FROM "ServiceContract" WHERE id = $1`, [contractId]);
  });
});

test("approval rules hold over HTTP", async ({ playwright }) => {
  const stamp = `e2e-appr-${Date.now()}`;
  const passwordHash = await bcrypt.hash(password, 4);
  const staffId = id();
  const outsiderId = id();
  const adminId = id();
  const employerUserId = id();
  const employerId = id();
  await withDb(async (db) => {
    for (const row of [
      [staffId, `${stamp}-staff@harbourlight.example`, "E2E Maker", "STAFF"],
      [outsiderId, `${stamp}-out@harbourlight.example`, "E2E Outsider", "STAFF"],
      [adminId, `${stamp}-admin@harbourlight.example`, "E2E Admin", "ADMIN"],
      [employerUserId, `${stamp}-employer@harbourlight.example`, "E2E Employer", "EMPLOYER"],
    ] as const) {
      await db.query(
        `INSERT INTO "User" (id, email, "passwordHash", name, role, "emailVerifiedAt", "createdAt", "updatedAt")
         VALUES ($1, $2, $3, $4, $5::"Role", now(), now(), now())`,
        [row[0], row[1], passwordHash, row[2], row[3]],
      );
    }
    await db.query(
      `INSERT INTO "Employer"
        (id, "userId", "fullName", email, phone, "householdSize", "budgetMinSgd", "budgetMaxSgd", "startDate", "housingType", "addressArea", "languagesPreferred", "skillsRequired", "createdAt", "updatedAt")
       VALUES ($1, $2, 'E2E Household', $3, '+65 6000 5555', 2, 500, 800, '2026-12-01', 'HDB', 'Novena', '{}', '{}'::"Skill"[], now(), now())`,
      [employerId, employerUserId, `${stamp}-house@harbourlight.example`],
    );
  });

  const staff = await signedIn(playwright.request, `${stamp}-staff@harbourlight.example`);
  const outsider = await signedIn(playwright.request, `${stamp}-out@harbourlight.example`);
  const admin = await signedIn(playwright.request, `${stamp}-admin@harbourlight.example`);
  const employer = await signedIn(playwright.request, `${stamp}-employer@harbourlight.example`);

  try {
    const created = await staff.post("/api/staff/contracts", {
      employerId,
      title: "E2E rules",
      amount: "60.00",
      startsOn: "2026-12-01",
    });
    expect(created.status()).toBe(200);
    const contract = (await created.json()) as { id: string };
    const invoiced = await staff.post(`/api/staff/contracts/${contract.id}/invoices`, { amount: "60.00" });
    expect(invoiced.status()).toBe(200);
    const invoice = (await invoiced.json()) as { id: string };
    const issued = await staff.post(`/api/staff/invoices/${invoice.id}`, { status: "ISSUED" });
    expect(issued.status()).toBe(200);
    const pending = (await issued.json()) as { approvalId: string; payload: { amountCents: number } };

    const self = await staff.post(`/api/staff/billing/approvals/${pending.approvalId}/approve`, {
      payload: JSON.stringify(pending.payload),
    });
    expect(self.status()).toBe(403);

    const employerDenied = await employer.post(`/api/staff/billing/approvals/${pending.approvalId}/approve`, {
      payload: JSON.stringify(pending.payload),
    });
    expect(employerDenied.status()).toBe(403);

    const scoped = await outsider.post(`/api/staff/billing/approvals/${pending.approvalId}/approve`, {
      payload: JSON.stringify(pending.payload),
    });
    expect(scoped.status()).toBe(403);

    const tampered = await admin.post(`/api/staff/billing/approvals/${pending.approvalId}/approve`, {
      payload: JSON.stringify({ ...pending.payload, amountCents: pending.payload.amountCents + 1 }),
    });
    expect(tampered.status()).toBe(409);
    const stillPending = await withDb((db) => db.query<{ status: string }>(`SELECT status FROM "BillingApproval" WHERE id = $1`, [pending.approvalId]));
    expect(stillPending.rows[0]?.status).toBe("PENDING");

    const rejected = await admin.post(`/api/staff/billing/approvals/${pending.approvalId}/reject`, { reason: "Wrong amount." });
    expect(rejected.status()).toBe(200);

    const reissued = await staff.post(`/api/staff/invoices/${invoice.id}`, { status: "ISSUED" });
    const next = (await reissued.json()) as { approvalId: string; payload: unknown };
    const first = await admin.post(`/api/staff/billing/approvals/${next.approvalId}/approve`, {
      payload: JSON.stringify(next.payload),
    });
    expect(first.status()).toBe(200);
    const second = await admin.post(`/api/staff/billing/approvals/${next.approvalId}/approve`, {
      payload: JSON.stringify(next.payload),
    });
    expect(second.status()).toBe(200);
    expect(((await second.json()) as { already: boolean }).already).toBe(true);

    const paid = await staff.post(`/api/staff/invoices/${invoice.id}/payments`, {
      amount: "60.00",
      paidOn: "2026-12-03",
      method: "CASH",
      reference: "E2E",
    });
    const payment = (await paid.json()) as { approvalId: string; payload: unknown };
    await withDb((db) =>
      db.query(`UPDATE "BillingApproval" SET "expiresAt" = now() - interval '1 minute' WHERE id = $1`, [payment.approvalId]),
    );
    const expired = await admin.post(`/api/staff/billing/approvals/${payment.approvalId}/approve`, {
      payload: JSON.stringify(payment.payload),
    });
    expect(expired.status()).toBe(409);
    const expiredRow = await withDb((db) => db.query<{ status: string }>(`SELECT status FROM "BillingApproval" WHERE id = $1`, [payment.approvalId]));
    expect(expiredRow.rows[0]?.status).toBe("EXPIRED");
  } finally {
    await staff.ctx.dispose();
    await outsider.ctx.dispose();
    await admin.ctx.dispose();
    await employer.ctx.dispose();
    await withDb(async (db) => {
      const ids = [staffId, outsiderId, adminId, employerUserId];
      await db.query(`DELETE FROM "BillingApproval" WHERE "makerId" = ANY($1::text[]) OR "checkerId" = ANY($1::text[])`, [ids]);
      await db.query(`DELETE FROM "Employer" WHERE id = $1`, [employerId]);
      await db.query(`DELETE FROM "User" WHERE id = ANY($1::text[])`, [ids]);
    });
  }
});
