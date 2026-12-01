// Access control for server mode. When WHITTLE_ACCESS_TOKEN is set, every page, API call and the MCP
// endpoint require it: browsers hold a session cookie set by /login, agents send
// `Authorization: Bearer <token>`. Without a token the app behaves as a single-user local tool and the
// network MCP endpoint stays disabled.

export const SESSION_COOKIE = "whittle_session";
/** Minimum token length accepted from the environment; shorter tokens are treated as misconfiguration. */
export const MIN_TOKEN_LENGTH = 16;

export type AuthDecision =
  | { action: "allow" }
  | { action: "login" }
  | { action: "unauthorized"; message: string }
  | { action: "misconfigured"; message: string };

/** Paths reachable without signing in: the login page and its API, and static assets the login page needs. */
const PUBLIC_PATHS = [/^\/login\/?$/, /^\/api\/login\/?$/, /^\/_next\/static\//, /^\/favicon\.ico$/, /^\/icon\.png$/, /^\/manifest\.webmanifest$/, /^\/whittle-icon-512\.png$/];

export function configuredToken(env: Readonly<Record<string, string | undefined>>): string | undefined {
  const token = env.WHITTLE_ACCESS_TOKEN?.trim();
  return token ? token : undefined;
}

function bytes(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

/** Constant-time comparison so response timing does not reveal how much of a guess was right. */
export function safeEqual(a: string, b: string): boolean {
  const left = bytes(a);
  const right = bytes(b);
  let diff = left.length ^ right.length;
  for (let i = 0; i < Math.max(left.length, right.length); i++) diff |= (left[i] ?? 0) ^ (right[i] ?? 0);
  return diff === 0;
}

/**
 * The session cookie value: an issue time plus an HMAC of it keyed by the token, so the cookie never contains
 * the token itself, changing the token signs everyone out, and the server enforces the 30-day lifetime.
 */
export const SESSION_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

async function sessionMac(token: string, issuedAt: number): Promise<string> {
  const key = await crypto.subtle.importKey("raw", bytes(token) as BufferSource, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, bytes(`whittle-session-v2:${issuedAt}`) as BufferSource));
  return Array.from(mac, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** `<issued-at>.<mac>`: the server checks the age itself, so an old or copied cookie stops working after 30 days. */
export async function sessionValue(token: string, issuedAt = Date.now()): Promise<string> {
  const at = Math.floor(issuedAt);
  return `${at}.${await sessionMac(token, at)}`;
}

export async function validSession(cookie: string, token: string, now = Date.now()): Promise<boolean> {
  const match = /^(\d{1,15})\.([0-9a-f]{64})$/.exec(cookie);
  if (!match) return false;
  const issuedAt = Number(match[1]);
  if (issuedAt > now + 5 * 60_000 || now - issuedAt > SESSION_MAX_AGE_MS) return false;
  return safeEqual(match[2], await sessionMac(token, issuedAt));
}

export function bearerToken(authorization: string | null | undefined): string | undefined {
  const match = /^Bearer\s+(\S+)\s*$/i.exec(authorization ?? "");
  return match?.[1];
}

/** Decides what to do with a request. Pure apart from hashing, so it is unit-tested directly. */
export async function authorize(request: {
  path: string;
  cookie?: string;
  authorization?: string | null;
  token: string | undefined;
  now?: number;
}): Promise<AuthDecision> {
  const { path, token } = request;
  const isMcp = path === "/mcp" || path.startsWith("/mcp/");
  if (!token) {
    // Local mode. The network MCP endpoint would otherwise be open to the whole network, so it needs a token.
    return isMcp ? { action: "misconfigured", message: "The network MCP endpoint is disabled. Set WHITTLE_ACCESS_TOKEN on the server to enable it." } : { action: "allow" };
  }
  if (token.length < MIN_TOKEN_LENGTH) return { action: "misconfigured", message: `WHITTLE_ACCESS_TOKEN must be at least ${MIN_TOKEN_LENGTH} characters.` };
  if (PUBLIC_PATHS.some((pattern) => pattern.test(path))) return { action: "allow" };
  const bearer = bearerToken(request.authorization);
  if (bearer && safeEqual(bearer, token)) return { action: "allow" };
  if (request.cookie && await validSession(request.cookie, token, request.now)) return { action: "allow" };
  // Browsers get the login page; APIs and agents get a plain 401.
  if (isMcp || path.startsWith("/api/")) return { action: "unauthorized", message: "Missing or invalid access token." };
  return { action: "login" };
}
