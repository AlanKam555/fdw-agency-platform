"use client";

import { useEffect, useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { readCsrf } from "@/components/json-form";

export function ResetPasswordForm() {
  const router = useRouter();
  const [token, setToken] = useState("");
  const [ready, setReady] = useState(false);
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);
  const [needsCode, setNeedsCode] = useState(false);

  useEffect(() => {
    const raw = window.location.hash.replace(/^#/, "");
    if (raw) {
      window.history.replaceState(null, "", window.location.pathname + window.location.search);
    }
    queueMicrotask(() => {
      setToken(raw);
      setReady(true);
    });
  }, []);

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setPending(true);
    setError("");
    const data = new FormData(event.currentTarget);
    const body: Record<string, string> = {
      token,
      password: String(data.get("password") ?? ""),
      csrf: readCsrf(),
    };
    const code = String(data.get("code") ?? "").trim();
    const recoveryCode = String(data.get("recoveryCode") ?? "").trim();
    if (code) body.code = code;
    if (recoveryCode) body.recoveryCode = recoveryCode;
    const response = await fetch("/api/auth/password-reset/confirm", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-csrf-token": body.csrf,
      },
      body: JSON.stringify(body),
    });
    const result = (await response.json().catch(() => ({}))) as {
      error?: string;
      next?: string;
      mfa?: string;
    };
    setPending(false);
    if (!response.ok) {
      if (result.mfa === "totp") setNeedsCode(true);
      setError(result.error || "That reset link could not be used.");
      return;
    }
    router.push(result.next || "/login?reset=1");
  }

  if (!ready) {
    return <p className="text-sm">Loading the reset form.</p>;
  }

  if (!token) {
    return (
      <p className="text-sm">
        Open the reset link from the email in this browser. The link is used once and then it stops working.
      </p>
    );
  }

  return (
    <form className="grid gap-3" onSubmit={onSubmit}>
      <label className="label">
        New password
        <input className="field" name="password" type="password" autoComplete="new-password" required minLength={10} />
      </label>
      <p className="text-sm">Use 10 to 72 characters with an uppercase letter, a lowercase letter, and a number.</p>
      <label className="label">
        Authentication code
        <input className="field" name="code" inputMode="numeric" autoComplete="one-time-code" pattern="\d{6}" />
      </label>
      <label className="label">
        Recovery code
        <input className="field" name="recoveryCode" autoComplete="off" />
      </label>
      <p className="text-sm">
        {needsCode
          ? "This account uses an authenticator. Enter the current six-digit code, or one unused recovery code."
          : "If this account uses an authenticator, enter the current code or a recovery code. Otherwise leave both blank."}
      </p>
      {error ? <p className="text-sm text-red-800">{error}</p> : null}
      <button className="btn" type="submit" disabled={pending}>
        {pending ? "Saving…" : "Set new password"}
      </button>
    </form>
  );
}
