import { configuredToken, safeEqual, sessionValue, SESSION_COOKIE } from "../../../lib/server/auth";

export const runtime = "nodejs";

const headers = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
const SESSION_DAYS = 30;

function sameOrigin(request: Request): boolean {
  const origin = request.headers.get("origin");
  const host = request.headers.get("host");
  if (!origin || !host) return false;
  try { return new URL(origin).host === host; } catch { return false; }
}

function secure(request: Request): boolean {
  return request.headers.get("x-forwarded-proto") === "https" || new URL(request.url).protocol === "https:";
}

/** Exchanges the access token for an HttpOnly session cookie. */
export async function POST(request: Request): Promise<Response> {
  const token = configuredToken(process.env);
  if (!token) return Response.json({ error: "Sign-in is not enabled on this server." }, { status: 404, headers });
  if (!sameOrigin(request)) return Response.json({ error: "A same-origin request is required." }, { status: 403, headers });
  let candidate = "";
  try {
    const body = await request.json() as { token?: unknown };
    if (typeof body.token === "string" && body.token.length <= 512) candidate = body.token.trim();
  } catch { /* handled below */ }
  if (!candidate || !safeEqual(candidate, token)) {
    // A fixed delay makes guessing slow without keeping per-client state.
    await new Promise((resolve) => setTimeout(resolve, 750));
    return Response.json({ error: "That access token is not correct." }, { status: 401, headers });
  }
  const cookie = [`${SESSION_COOKIE}=${await sessionValue(token)}`, "Path=/", "HttpOnly", "SameSite=Strict", `Max-Age=${SESSION_DAYS * 86400}`, ...(secure(request) ? ["Secure"] : [])].join("; ");
  return Response.json({ ok: true }, { headers: { ...headers, "Set-Cookie": cookie } });
}

/** Signs out by clearing the session cookie. */
export async function DELETE(request: Request): Promise<Response> {
  if (!sameOrigin(request)) return Response.json({ error: "A same-origin request is required." }, { status: 403, headers });
  return Response.json({ ok: true }, { headers: { ...headers, "Set-Cookie": `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0` } });
}
