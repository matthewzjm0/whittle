import assert from "node:assert/strict";
import { hostAllowed } from "../lib/pipeline/http";
import { authorize, bearerToken, configuredToken, safeEqual, SESSION_MAX_AGE_MS, sessionValue, validSession } from "../lib/server/auth";

const TOKEN = "a-long-test-access-token-0123456789";

export function registerAuthTests(test: (name: string, run: () => void | Promise<void>) => void) {
  test("local mode allows the app but keeps the network MCP endpoint off", async () => {
    assert.equal(configuredToken({}), undefined);
    assert.equal(configuredToken({ WHITTLE_ACCESS_TOKEN: "   " }), undefined);
    assert.deepEqual(await authorize({ path: "/builder", token: undefined }), { action: "allow" });
    assert.deepEqual(await authorize({ path: "/api/pipeline", token: undefined }), { action: "allow" });
    assert.equal((await authorize({ path: "/mcp", token: undefined })).action, "misconfigured");
  });

  test("server mode requires the token for pages, APIs and MCP, except the login page and assets", async () => {
    assert.equal((await authorize({ path: "/builder", token: TOKEN })).action, "login");
    assert.equal((await authorize({ path: "/api/pipeline", token: TOKEN })).action, "unauthorized");
    assert.equal((await authorize({ path: "/mcp", token: TOKEN })).action, "unauthorized");
    for (const path of ["/login", "/api/login", "/_next/static/chunks/app.js", "/favicon.ico", "/manifest.webmanifest"]) {
      assert.deepEqual(await authorize({ path, token: TOKEN }), { action: "allow" }, path);
    }
    assert.equal((await authorize({ path: "/_next/data/x.json", token: TOKEN })).action, "login");
  });

  test("a valid bearer token or session cookie is accepted; wrong ones are not", async () => {
    assert.deepEqual(await authorize({ path: "/mcp", authorization: `Bearer ${TOKEN}`, token: TOKEN }), { action: "allow" });
    assert.equal((await authorize({ path: "/mcp", authorization: `Bearer ${TOKEN}x`, token: TOKEN })).action, "unauthorized");
    assert.equal((await authorize({ path: "/mcp", authorization: TOKEN, token: TOKEN })).action, "unauthorized");
    const cookie = await sessionValue(TOKEN);
    assert.ok(!cookie.includes(TOKEN));
    assert.deepEqual(await authorize({ path: "/builder", cookie, token: TOKEN }), { action: "allow" });
    assert.equal((await authorize({ path: "/builder", cookie: await sessionValue(`${TOKEN}-old`), token: TOKEN })).action, "login");
    assert.equal((await authorize({ path: "/builder", cookie: TOKEN, token: TOKEN })).action, "login");
  });

  test("session cookies expire on the server and cannot be forged by changing the time", async () => {
    const now = 1_800_000_000_000;
    const fresh = await sessionValue(TOKEN, now - 1000);
    assert.equal(await validSession(fresh, TOKEN, now), true);
    assert.equal(await validSession(await sessionValue(TOKEN, now - SESSION_MAX_AGE_MS - 1), TOKEN, now), false);
    assert.equal(await validSession(await sessionValue(TOKEN, now + 10 * 60_000), TOKEN, now), false);
    const [, mac] = fresh.split(".");
    assert.equal(await validSession(`${now}.${mac}`, TOKEN, now), false, "the issue time is covered by the MAC");
    assert.equal(await validSession("garbage", TOKEN, now), false);
    assert.equal((await authorize({ path: "/builder", cookie: await sessionValue(TOKEN, now - SESSION_MAX_AGE_MS - 1), token: TOKEN, now })).action, "login");
  });

  test("local mode accepts only loopback and listed hosts", () => {
    assert.equal(hostAllowed("localhost:3000", {}), true);
    assert.equal(hostAllowed("127.0.0.1:3000", {}), true);
    assert.equal(hostAllowed("192.168.1.20:3000", {}), false, "local mode is for this machine only");
    assert.equal(hostAllowed("[fd00::5]:3000", {}), false);
    assert.equal(hostAllowed("192.168.1.20:3000", { WHITTLE_ALLOWED_HOSTS: "192.168.1.20" }), true, "an operator can list a LAN address");
    assert.equal(hostAllowed("[::1]:3000", {}), true);
    assert.equal(hostAllowed("attacker.example:3000", {}), false);
    assert.equal(hostAllowed("whittle.lan:3000", { WHITTLE_ALLOWED_HOSTS: "whittle.lan" }), true);
    assert.equal(hostAllowed("attacker.example", { WHITTLE_ACCESS_TOKEN: "a-long-test-access-token-0123456789" }), true, "with a token, auth blocks rebinding");
  });

  test("short tokens are refused as misconfiguration and helpers behave", async () => {
    assert.equal((await authorize({ path: "/builder", token: "short" })).action, "misconfigured");
    assert.equal(bearerToken("bearer abc"), "abc");
    assert.equal(bearerToken("Basic abc"), undefined);
    assert.equal(safeEqual("abc", "abc"), true);
    assert.equal(safeEqual("abc", "abd"), false);
    assert.equal(safeEqual("abc", "abcd"), false);
  });
}
