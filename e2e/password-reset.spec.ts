import { readFile } from "node:fs/promises";
import { expect, test, type Page } from "@playwright/test";
import { generateSync } from "otplib";

test.describe.configure({ mode: "serial" });

const password = "Harbourlight-Reset-2";

async function csrf(page: Page) {
  const jar = await page.context().cookies();
  const token = jar.find((cookie) => cookie.name === "hl_csrf")?.value;
  expect(token).toBeTruthy();
  return token!;
}

async function postReset(page: Page, email: string) {
  const token = await csrf(page);
  return page.request.post("/api/auth/password-reset/request", {
    headers: {
      origin: "http://127.0.0.1:3000",
      "x-csrf-token": token,
    },
    data: { email, csrf: token },
  });
}

async function resetLink(email: string) {
  const raw = await readFile("private/dev-outbox.jsonl", "utf8");
  const match = raw
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as { to?: string; url?: string; type?: string })
    .reverse()
    .find((item) => item.to === email && item.type === "password_reset" && item.url?.includes("#"));
  expect(match?.url).toBeTruthy();
  return match!.url!;
}

test("reset links resist enumeration, expiry reuse, MFA bypass, and bursts", async ({ page }) => {
  const stamp = Date.now();
  const limited = `reset-limit-${stamp}@example.com`;
  await page.goto("/forgot-password");
  const forgot = page.url();
  expect(forgot).toContain("/forgot-password");
  const forgotResponse = await page.goto("/forgot-password");
  expect(forgotResponse?.headers()["referrer-policy"]).toBe("no-referrer");
  expect(forgotResponse?.headers()["cache-control"] ?? "").toContain("no-store");

  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const response = await postReset(page, limited);
    expect(response.status(), `attempt ${attempt}`).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true });
  }
  const blocked = await postReset(page, limited);
  expect(blocked.status()).toBe(429);

  const known = await postReset(page, "staff@harbourlight.example");
  const unknown = await postReset(page, `reset-missing-${stamp}@example.com`);
  expect(known.status()).toBe(200);
  expect(await known.json()).toEqual(await unknown.json());

  const employer = `reset-employer-${stamp}@example.com`;
  await page.goto("/register");
  await page.getByLabel("Name").fill("Reset Employer");
  await page.getByLabel("Email").fill(employer);
  await page.getByLabel("Password", { exact: true }).fill("Employer-Test-19");
  await page.getByRole("checkbox", { name: /privacy notice for creating/i }).check();
  await page.getByRole("button", { name: "Create account" }).click();
  await expect(page.getByText("If this email is available, the account is ready.")).toBeVisible();
  const verifyRaw = await readFile("private/dev-outbox.jsonl", "utf8");
  const verify = verifyRaw
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as { to?: string; url?: string; type?: string })
    .reverse()
    .find((item) => item.to === employer && item.url && item.type !== "password_reset");
  expect(verify?.url).toBeTruthy();
  await page.goto(verify!.url!);
  await page.waitForURL(/\/login/);

  await page.goto("/login");
  await page.getByLabel("Email").fill(employer);
  await page.getByLabel("Password").fill("Employer-Test-19");
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL(/\/employer/);
  await page.goto("/account/security");
  await page.getByRole("button", { name: "Start setup" }).click();
  const secret = (await page.getByTestId("totp-secret").textContent())?.trim() ?? "";
  expect(secret.length).toBeGreaterThan(8);
  await page.getByLabel("Code from the app").fill(generateSync({ secret, period: 30, epoch: Math.floor(Date.now() / 1000) }));
  await page.getByRole("button", { name: "Confirm" }).click();
  await expect(page.getByText("Two-factor authentication is on")).toBeVisible();
  const recovery = (await page.locator("ul.font-mono li").allTextContents()).map((item) => item.trim());
  expect(recovery.length).toBeGreaterThan(1);

  await page.goto("/forgot-password");
  await page.getByLabel("Email").fill(employer);
  await page.getByRole("button", { name: "Send reset link" }).click();
  await expect(page.getByText("If an account exists for that email")).toBeVisible();
  const link = await resetLink(employer);
  const resetResponse = await page.goto(link);
  expect(resetResponse?.headers()["referrer-policy"]).toBe("no-referrer");
  expect(resetResponse?.headers()["cache-control"] ?? "").toContain("no-store");
  await expect(page.getByLabel("New password")).toBeVisible();
  expect(page.url()).not.toContain("#");
  await page.getByLabel("New password").fill(password);
  await page.getByRole("button", { name: "Set new password" }).click();
  await expect(page.getByText("Enter the authentication code.")).toBeVisible();

  await page.getByLabel("Recovery code").fill(recovery[0]!);
  await page.getByRole("button", { name: "Set new password" }).click();
  await page.waitForURL(/\/login\?reset=1/);
  await expect(page.getByText("Password updated.")).toBeVisible();

  await page.goto("/dashboard");
  await page.waitForURL(/\/login/);

  await page.goto(link);
  await page.getByLabel("New password").fill("Harbourlight-Other-3");
  await page.getByLabel("Recovery code").fill(recovery[1]!);
  await page.getByRole("button", { name: "Set new password" }).click();
  await expect(page.getByText("not valid or has expired")).toBeVisible();

  const issued = await postReset(page, employer);
  expect(issued.status()).toBe(200);
  const older = await resetLink(employer);
  const newerResponse = await postReset(page, employer);
  expect(newerResponse.status()).toBe(200);
  const newer = await resetLink(employer);
  expect(newer).not.toBe(older);
  await page.goto(older);
  await page.getByLabel("New password").fill("Harbourlight-Other-3");
  await page.getByLabel("Recovery code").fill(recovery[1]!);
  await page.getByRole("button", { name: "Set new password" }).click();
  await expect(page.getByText("not valid or has expired")).toBeVisible();

  await page.goto("/login");
  await page.getByLabel("Email").fill(employer);
  await page.getByLabel("Password").fill(password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByText("Enter the authentication code.")).toBeVisible();
  await page.getByLabel("Recovery code").fill(recovery[1]!);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL(/\/employer/);

  let sawLimit = false;
  for (let index = 0; index < 25 && !sawLimit; index += 1) {
    const response = await postReset(page, `reset-ip-${stamp}-${index}@example.com`);
    if (response.status() === 429) sawLimit = true;
  }
  expect(sawLimit).toBe(true);
});
