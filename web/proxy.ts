import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { authorize, configuredToken, SESSION_COOKIE } from "./lib/server/auth";

/** Server-mode access control; see lib/server/auth.ts. Does nothing when WHITTLE_ACCESS_TOKEN is unset (local mode). */
export async function proxy(request: NextRequest) {
  const decision = await authorize({
    path: request.nextUrl.pathname,
    cookie: request.cookies.get(SESSION_COOKIE)?.value,
    authorization: request.headers.get("authorization"),
    token: configuredToken(process.env),
  });
  if (decision.action === "allow") return NextResponse.next();
  const headers = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
  if (decision.action === "login") {
    const login = new URL("/login", request.url);
    return NextResponse.redirect(login);
  }
  const status = decision.action === "unauthorized" ? 401 : 503;
  return NextResponse.json({ error: decision.message }, {
    status,
    headers: decision.action === "unauthorized" ? { ...headers, "WWW-Authenticate": 'Bearer realm="whittle"' } : headers,
  });
}

export const config = {
  // Everything except Next's image optimizer; static chunks are allowed inside authorize().
  matcher: ["/((?!_next/image).*)"],
};
