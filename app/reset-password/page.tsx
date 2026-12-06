import type { Metadata } from "next";
import Link from "next/link";
import { ResetPasswordForm } from "@/components/reset-password-form";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Choose a new password",
  referrer: "no-referrer",
};

export default function ResetPasswordPage() {
  return (
    <div className="mx-auto max-w-md px-4 py-12">
      <h1 className="text-5xl">Choose a new password</h1>
      <noscript>
        <p className="mt-3 text-sm">
          JavaScript is required so the reset link stays in this browser and is not sent to the server as part of the page address.
        </p>
      </noscript>
      <div className="card mt-6 p-6">
        <ResetPasswordForm />
      </div>
      <p className="mt-4 text-sm">
        <Link className="underline" href="/forgot-password">
          Request a new link
        </Link>
      </p>
    </div>
  );
}
