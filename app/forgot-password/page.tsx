import type { Metadata } from "next";
import Link from "next/link";
import { CaptchaField } from "@/components/captcha-field";
import { Honeypot } from "@/components/honeypot";
import { JsonForm } from "@/components/json-form";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Reset your password",
  referrer: "no-referrer",
};

export default function ForgotPasswordPage() {
  return (
    <div className="mx-auto max-w-md px-4 py-12">
      <h1 className="text-5xl">Reset your password</h1>
      <p className="mt-3 text-sm text-[var(--ink)]/80">
        Enter the email on the account. The response is the same whether or not that account exists.
      </p>
      <div className="card mt-6 p-6">
        <JsonForm
          action="/api/auth/password-reset/request"
          submitLabel="Send reset link"
          refresh={false}
          success="If an account exists for that email, a reset link is on its way. The link expires soon and works once."
        >
          <Honeypot />
          <CaptchaField />
          <label className="label">
            Email
            <input className="field" name="email" type="email" autoComplete="username" required />
          </label>
        </JsonForm>
      </div>
      <p className="mt-4 text-sm">
        <Link className="underline" href="/login">
          Back to sign in
        </Link>
      </p>
    </div>
  );
}
