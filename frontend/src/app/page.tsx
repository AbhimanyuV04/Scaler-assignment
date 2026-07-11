"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { API_URL, useAuth } from "@/lib/auth";

const SIGNAL_BLUE = "#3A76F0";

export default function OnboardingPage() {
  const router = useRouter();
  const { token, loading, login } = useAuth();

  const [mode, setMode] = useState<"login" | "register">("login");
  const [step, setStep] = useState<"phone" | "otp">("phone");
  const [phone, setPhone] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [otp, setOtp] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!loading && token) router.replace("/chats");
  }, [loading, token, router]);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setError("");

    if (step === "phone") {
      // mock "send code" — the backend accepts any 6-digit pin
      setStep("otp");
      return;
    }

    setBusy(true);
    try {
      const path = mode === "register" ? "/auth/register" : "/auth/login";
      const body =
        mode === "register"
          ? { username: phone, display_name: displayName, otp }
          : { username: phone, otp };
      const res = await fetch(`${API_URL}${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.detail ?? "Something went wrong");
      login(data.token, data.user);
      router.replace("/chats");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Network error");
      setBusy(false);
    }
  }

  if (loading || token) return null;

  return (
    <main className="flex min-h-screen items-center justify-center bg-neutral-100 px-4">
      <div className="w-full max-w-sm rounded-2xl bg-white p-8 shadow-sm">
        {/* Signal-style mark */}
        <div
          className="mx-auto mb-6 flex h-16 w-16 items-center justify-center rounded-full"
          style={{ backgroundColor: SIGNAL_BLUE }}
        >
          <svg viewBox="0 0 24 24" className="h-8 w-8 fill-white" aria-hidden>
            <path d="M12 2a10 10 0 1 0 4.9 18.7L21 22l-1.3-4.1A10 10 0 0 0 12 2Z" />
          </svg>
        </div>

        <h1 className="text-center text-2xl font-semibold text-neutral-900">
          {mode === "login" ? "Welcome back" : "Create your account"}
        </h1>
        <p className="mt-1 text-center text-sm text-neutral-500">
          {step === "phone"
            ? "Enter your phone number to get started"
            : `Enter the 6-digit code sent to ${phone}`}
        </p>

        <form onSubmit={submit} className="mt-6 space-y-4">
          {step === "phone" ? (
            <>
              <input
                type="tel"
                required
                placeholder="+1 555 010 0000"
                value={phone}
                onChange={(e) => setPhone(e.target.value)}
                className="w-full rounded-lg border border-neutral-300 px-4 py-3 text-neutral-900 outline-none focus:border-transparent focus:ring-2 focus:ring-[#3A76F0]"
              />
              {mode === "register" && (
                <input
                  type="text"
                  required
                  placeholder="Display name"
                  value={displayName}
                  onChange={(e) => setDisplayName(e.target.value)}
                  className="w-full rounded-lg border border-neutral-300 px-4 py-3 text-neutral-900 outline-none focus:border-transparent focus:ring-2 focus:ring-[#3A76F0]"
                />
              )}
            </>
          ) : (
            <input
              type="text"
              required
              autoFocus
              inputMode="numeric"
              pattern="\d{6}"
              maxLength={6}
              placeholder="123456"
              value={otp}
              onChange={(e) => setOtp(e.target.value.replace(/\D/g, ""))}
              className="w-full rounded-lg border border-neutral-300 px-4 py-3 text-center text-xl tracking-[0.5em] text-neutral-900 outline-none focus:border-transparent focus:ring-2 focus:ring-[#3A76F0]"
            />
          )}

          {error && <p className="text-sm text-red-600">{error}</p>}

          <button
            type="submit"
            disabled={busy}
            className="w-full rounded-full py-3 font-medium text-white transition-opacity hover:opacity-90 disabled:opacity-50"
            style={{ backgroundColor: SIGNAL_BLUE }}
          >
            {step === "phone" ? "Continue" : busy ? "Verifying..." : "Verify"}
          </button>
        </form>

        {step === "phone" ? (
          <button
            onClick={() => {
              setMode(mode === "login" ? "register" : "login");
              setError("");
            }}
            className="mt-4 w-full text-center text-sm font-medium"
            style={{ color: SIGNAL_BLUE }}
          >
            {mode === "login"
              ? "New here? Create an account"
              : "Already have an account? Sign in"}
          </button>
        ) : (
          <button
            onClick={() => {
              setStep("phone");
              setOtp("");
              setError("");
            }}
            className="mt-4 w-full text-center text-sm text-neutral-500"
          >
            ← Change phone number
          </button>
        )}
      </div>
    </main>
  );
}
