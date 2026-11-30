"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import s from "./login.module.css";

export function LoginForm() {
  const router = useRouter();
  const [token, setToken] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (!token.trim() || busy) return;
    setBusy(true); setError("");
    try {
      const response = await fetch("/api/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token }) });
      const data = await response.json().catch(() => ({})) as { error?: string };
      if (!response.ok) { setError(data.error ?? "Sign-in failed."); return; }
      router.replace("/builder");
    } catch {
      setError("The server could not be reached.");
    } finally {
      setBusy(false);
    }
  }

  return <main className={s.page}>
    <form className={s.card} onSubmit={(event) => void submit(event)}>
      <div className={s.brand}><span className={s.mark}>W</span><span>Whittle</span></div>
      <h1>Sign in</h1>
      <p>This Whittle server is protected. Enter its access token, found in <code>/etc/whittle/whittle.env</code> on the server (<code>WHITTLE_ACCESS_TOKEN</code>).</p>
      <label htmlFor="token">Access token</label>
      <input id="token" type="password" autoComplete="current-password" autoFocus value={token} onChange={(event) => setToken(event.target.value)} />
      {error && <p className={s.error} role="alert">{error}</p>}
      <button type="submit" disabled={busy || !token.trim()}>{busy ? "Signing in..." : "Sign in"}</button>
      <small>You stay signed in on this browser for 30 days.</small>
    </form>
  </main>;
}
