import assert from "node:assert/strict";
import { authorize, bearerToken, configuredToken, safeEqual, sessionValue } from "../lib/server/auth";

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

  test("short tokens are refused as misconfiguration and helpers behave", async () => {
    assert.equal((await authorize({ path: "/builder", token: "short" })).action, "misconfigured");
    assert.equal(bearerToken("bearer abc"), "abc");
    assert.equal(bearerToken("Basic abc"), undefined);
    assert.equal(safeEqual("abc", "abc"), true);
    assert.equal(safeEqual("abc", "abd"), false);
    assert.equal(safeEqual("abc", "abcd"), false);
  });
}
