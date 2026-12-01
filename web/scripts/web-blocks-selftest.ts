// Web search and Fetch page custom blocks: HTML-to-text, redirect re-validation, truncation,
// SearXNG and Brave result formatting against loopback fixture servers, validation limits,
// key handling (never in output, errors, exports or saved state) and budget neutrality.
// No real network: every request goes to a 127.0.0.1 fixture or is refused before connecting.
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { runPipeline, withRunBudget } from "../lib/pipeline";
import { PipelineError } from "../lib/pipeline/limits";
import { createCustomHttp, fetchRedirectTarget } from "../lib/pipeline/provider";
import type { CustomBlockDefinition, CustomHttp, PipelineEvent, PipelineGraph, PipelineNode, StudioModel } from "../lib/pipeline/types";
import { validateCustomBlocks } from "../lib/pipeline/validation";
import {
  extractTitle, formatSearchResults, htmlToText, parseBraveResults, parseSearxngResults, pickUrl, truncateWithNote,
} from "../lib/pipeline/web";
import { applyKeys } from "../cli/keys";
import { createPipelineFile, createPipelineMarkdown } from "../components/pipeline/pipeline-file";
import { initialState, restoreState, serializeState } from "../components/pipeline/studio-state";

type Test = (name: string, run: () => Promise<void> | void) => void;

const BRAVE_KEY = "synthetic-brave-key-not-real";

const model: StudioModel = { id: "m", name: "m", model: "web-model", baseUrl: "https://api.example.com/v1", contextWindow: 8192 };
const node = (id: string, type: PipelineNode["type"], fields: Partial<PipelineNode> = {}): PipelineNode =>
  ({ id, type, x: 0, y: 0, label: id, ...fields });
const chain = (...nodes: PipelineNode[]): PipelineGraph => ({
  nodes, edges: nodes.slice(1).map((item, i) => ({ id: `e${i}`, from: nodes[i].id, to: item.id, port: "out" })),
});
const block = (id: string, action: CustomBlockDefinition["action"], apiKey?: string): CustomBlockDefinition =>
  ({ id, name: id, action, ...(apiKey ? { apiKey } : {}) });

type Fixture = { url: (path: string, host?: string) => string; requests: Array<{ url: string; token?: string }>; close: () => Promise<void> };

async function fixture(handler: (incoming: IncomingMessage, outgoing: ServerResponse, url: URL) => void): Promise<Fixture> {
  const requests: Fixture["requests"] = [];
  const server = createServer((incoming, outgoing) => {
    requests.push({ url: incoming.url ?? "", token: incoming.headers["x-subscription-token"] as string | undefined });
    handler(incoming, outgoing, new URL(incoming.url ?? "/", "http://fixture.invalid"));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    url: (path, host = "127.0.0.1") => `http://${host}:${port}${path}`,
    requests,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    },
  };
}

const call = (execute: CustomHttp, definition: CustomBlockDefinition, value = "current") =>
  execute({ definition, input: "seed", value, variables: new Map([["topic", "otters"]]), signal: new AbortController().signal });

async function rejectsWith(promise: Promise<unknown>, message: RegExp, secret?: string): Promise<void> {
  let caught: unknown;
  try { await promise; } catch (error) { caught = error; }
  assert.ok(caught instanceof PipelineError, `expected a PipelineError, got ${String(caught)}`);
  assert.match((caught as Error).message, message);
  if (secret) assert.equal((caught as Error).message.includes(secret), false);
}

const ARTICLE = `<!doctype html><html><head><title>Otters &amp; Rivers</title><style>body{color:red}</style>
<script>document.write("never run")</script></head><body>
<nav><a href="/home">Home</a> <a href="/about">About</a></nav>
<svg><text>vector label</text></svg>
<h1>River otters</h1>
<p>Otters live in <a href="/rivers?x=1#top">rivers</a> &mdash; and eat fish&#33; &#x263A;</p>
<ul><li>Playful</li><li>Social &lt;mostly&gt;</li></ul>
<noscript>enable js</noscript>
<p>Read <a href="https://example.org/more">https://example.org/more</a>.</p>
<footer>Copyright footer</footer>
</body></html>`;

export function registerWebBlockTests(test: Test): void {
  test("web: HTML to text drops scripts and chrome, keeps headings, lists and absolute links, decodes entities", () => {
    const text = htmlToText(ARTICLE, "https://site.example/blog/post");
    assert.equal(extractTitle(ARTICLE), "Otters & Rivers");
    assert.match(text, /^# River otters$/m);
    assert.match(text, /Otters live in rivers \(https:\/\/site\.example\/rivers\?x=1\) — and eat fish! ☺/);
    assert.match(text, /^- Playful$/m);
    assert.match(text, /^- Social <mostly>$/m);
    // A link whose text is its URL is not repeated.
    assert.match(text, /Read https:\/\/example\.org\/more\./);
    for (const dropped of ["never run", "color:red", "Home", "About", "vector label", "enable js", "Copyright footer", "Otters & Rivers"]) {
      assert.equal(text.includes(dropped), false, `${dropped} should be dropped`);
    }
  });

  test("web: HTML to text ignores javascript: links, drops unclosed scripts and stays linear on hostile markup", () => {
    const text = htmlToText(`<p><a href="javascript:alert(1)">Click</a> and <a href='#x'>jump</a></p><script>secret()`, "https://a.example/");
    assert.equal(text, "Click and jump");
    const prefersMain = htmlToText(`<p>sidebar junk</p><main><p>${"Main body text. ".repeat(20)}</p></main>`, "https://a.example/");
    assert.equal(prefersMain.includes("sidebar junk"), false);
    const started = Date.now();
    for (const piece of ["<a ", "<script>", "<!--", "<h1>", "<p x=\"", "<"]) htmlToText(piece.repeat(200_000), "https://a.example/");
    assert.ok(Date.now() - started < 5000, "hostile markup should convert in linear time");
  });

  test("web: picks the first URL, truncates with an explicit note", () => {
    assert.equal(pickUrl("  https://a.example/x?y=1  "), "https://a.example/x?y=1");
    assert.equal(pickUrl("1. **T**\n   https://b.example/page.\n   snippet https://c.example"), "https://b.example/page");
    assert.equal(pickUrl("no links here"), undefined);
    assert.equal(truncateWithNote("short", 10), "short");
    const cut = truncateWithNote("x".repeat(1200), 500);
    assert.ok(cut.startsWith("x".repeat(500)));
    assert.match(cut, /\[Truncated: showing the first 500 of 1200 characters\.\]$/);
  });

  test("web: search parsers keep valid results and format a numbered list with the query last", () => {
    const searx = parseSearxngResults({ results: [
      { title: "<b>One</b>", url: "https://one.example/", content: "First &amp; best" },
      { title: "Bad", url: "javascript:alert(1)", content: "x" },
      { title: "Two", url: "https://two.example/a b", content: "space in url" },
      "junk",
    ] });
    assert.deepEqual(searx, [{ title: "One", url: "https://one.example/", snippet: "First & best" }]);
    const brave = parseBraveResults({ web: { results: [{ title: "B", url: "https://b.example/", description: "<strong>bold</strong> text" }] } });
    assert.deepEqual(brave, [{ title: "B", url: "https://b.example/", snippet: "bold text" }]);
    assert.equal(parseBraveResults(null).length, 0);
    const text = formatSearchResults("see https://query.example", [...searx, ...brave], 5);
    assert.equal(text, "1. **One**\n   https://one.example/\n   First & best\n\n2. **B**\n   https://b.example/\n   bold text\n\nQuery: see https://query.example");
    assert.equal(pickUrl(text), "https://one.example/");
    assert.equal(formatSearchResults("q", [], 3), "No search results.\n\nQuery: q");
  });

  test("web: redirect targets are re-validated (no private, loopback-from-public, plain http or credentials)", () => {
    const publicPage = new URL("https://news.example/a/b");
    assert.equal(fetchRedirectTarget("/c?d=1#frag", publicPage, false).href, "https://news.example/c?d=1");
    assert.equal(fetchRedirectTarget("https://other.example/x", publicPage, false).href, "https://other.example/x");
    for (const location of [
      "https://10.0.0.1/", "https://192.168.1.20/admin", "https://169.254.169.254/latest/meta-data", "https://[fd00::1]/",
      "http://other.example/", "http://127.0.0.1:8080/", "https://localhost/", "https://user:pass@other.example/",
      "ftp://other.example/", "", undefined, ["https://other.example/"],
    ]) {
      assert.throws(() => fetchRedirectTarget(location, publicPage, false), { message: /redirected too many times or to a blocked location/ }, String(location));
    }
    // Loopback stays reachable only when the original request was loopback.
    assert.equal(fetchRedirectTarget("http://127.0.0.1:9/next", new URL("http://127.0.0.1:8/"), true).href, "http://127.0.0.1:9/next");
    assert.throws(() => fetchRedirectTarget("https://10.1.2.3/", new URL("http://127.0.0.1:8/"), true), PipelineError);
  });

  test("web: validation accepts the new kinds and rejects bad fields, limits and misplaced keys", () => {
    validateCustomBlocks([
      block("f1", { kind: "fetch" }),
      block("f2", { kind: "fetch", urlTemplate: "https://example.org/{{value}}", maxChars: 500 }),
      block("s1", { kind: "search", provider: "searxng", baseUrl: "https://search.example.org/searx", count: 10, queryTemplate: "{{topic}}" }),
      block("s2", { kind: "search", provider: "searxng", baseUrl: "http://localhost:8888" }),
      block("s3", { kind: "search", provider: "brave", count: 1 }, BRAVE_KEY),
    ]);
    const bad: unknown[] = [
      block("x", { kind: "fetch", maxChars: 499 } as never),
      block("x", { kind: "fetch", maxChars: 100_001 } as never),
      block("x", { kind: "fetch", maxChars: 1000.5 } as never),
      block("x", { kind: "fetch", urlTemplate: "x".repeat(2049) } as never),
      block("x", { kind: "fetch", method: "POST" } as never),
      block("x", { kind: "fetch" }, BRAVE_KEY),
      block("x", { kind: "search", provider: "google", baseUrl: "https://g.example" } as never),
      block("x", { kind: "search", provider: "searxng" } as never),
      block("x", { kind: "search", provider: "searxng", baseUrl: "http://192.168.1.10:8888" }),
      block("x", { kind: "search", provider: "searxng", baseUrl: "http://search.example.org" }),
      block("x", { kind: "search", provider: "searxng", baseUrl: "https://search.example.org/?q=1" }),
      block("x", { kind: "search", provider: "searxng", baseUrl: "https://10.0.0.8" }),
      block("x", { kind: "search", provider: "searxng", baseUrl: "https://search.example.org" }, BRAVE_KEY),
      block("x", { kind: "search", provider: "brave", baseUrl: "https://evil.example" } as never),
      block("x", { kind: "search", provider: "brave", count: 0 } as never),
      block("x", { kind: "search", provider: "brave", count: 11 } as never),
      block("x", { kind: "search", provider: "brave" }, "has space"),
    ];
    for (const definition of bad) assert.throws(() => validateCustomBlocks([definition]), PipelineError, JSON.stringify(definition));
  });

  test("web: Brave keys stay memory-only (stripped from saved state and exports, read from WHITTLE_BLOCK_KEY_<ID> in the CLI)", () => {
    const brave = block("brave-search", { kind: "search", provider: "brave" }, BRAVE_KEY);
    const fetchPage = block("fetch-page", { kind: "fetch" });
    const state = { ...initialState(), customBlocks: [brave, fetchPage] };
    const saved = serializeState(state);
    assert.equal(saved.includes(BRAVE_KEY), false);
    assert.equal(restoreState(saved).customBlocks.find((item) => item.id === brave.id)?.apiKey, undefined);
    const graph = chain(node("s", "start"), node("b", "custom", { customBlockId: brave.id }), node("f", "custom", { customBlockId: fetchPage.id }), node("o", "output"));
    const file = createPipelineFile({ name: "Web", input: "otters", graph }, [], [brave, fetchPage], [BRAVE_KEY]);
    assert.equal(file.includes(BRAVE_KEY), false);
    const markdown = createPipelineMarkdown(file);
    assert.match(markdown, /web search via Brave Search \(api\.search\.brave\.com, needs your API key\), 5 results/);
    assert.match(markdown, /fetch page: GET \{\{value\}\}, up to 20000 characters/);
    const { customBlocks, report } = applyKeys([], [{ ...brave, apiKey: "discarded" }, fetchPage], { WHITTLE_BLOCK_KEY_BRAVE_SEARCH: BRAVE_KEY });
    assert.equal(customBlocks[0].apiKey, BRAVE_KEY);
    assert.equal(customBlocks[1].apiKey, undefined);
    assert.deepEqual(report.blocks.map((item) => item.variable), ["WHITTLE_BLOCK_KEY_BRAVE_SEARCH"]);
    assert.equal(JSON.stringify(report).includes(BRAVE_KEY), false);
  });

  test("web: Fetch page follows re-pinned redirects, extracts text, truncates and rejects unsupported content", async () => {
    const server = await fixture((incoming, outgoing, url) => {
      const redirect = (location: string) => { outgoing.writeHead(302, { Location: location }); outgoing.end(`moved ${BRAVE_KEY}`); };
      switch (url.pathname) {
        case "/page": outgoing.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }); outgoing.end(ARTICLE); break;
        case "/r1": redirect("/r2"); break;
        case "/r2": redirect("/page#section"); break;
        case "/loop": redirect(`/loop?n=${Number(url.searchParams.get("n") ?? 0) + 1}`); break;
        case "/to-private-ip": redirect("https://10.0.0.1/admin"); break;
        case "/to-private-dns": redirect("https://intranet.example.com/"); break;
        case "/to-metadata": redirect("http://169.254.169.254/latest/meta-data"); break;
        case "/long": outgoing.writeHead(200, { "Content-Type": "text/plain" }); outgoing.end("word ".repeat(1000)); break;
        case "/json": outgoing.writeHead(200, { "Content-Type": "application/json" }); outgoing.end('{"a":[1,2]}'); break;
        case "/image": outgoing.writeHead(200, { "Content-Type": "image/png" }); outgoing.end("PNG"); break;
        case "/missing": outgoing.writeHead(404, { "Content-Type": "text/plain" }); outgoing.end(`not found ${BRAVE_KEY}`); break;
        default: outgoing.writeHead(500); outgoing.end();
      }
    });
    try {
      const lookups: string[] = [];
      const resolve = async (hostname: string) => {
        lookups.push(hostname);
        return [{ address: hostname === "localhost" ? "127.0.0.1" : "10.0.0.5", family: 4 }];
      };
      const execute = createCustomHttp({ allowLoopback: true, resolve, loopbackFromData: true });
      const fetchBlock = block("fetch", { kind: "fetch" });
      // Without the test hook, a URL that comes from data (here the block's input) may not reach this machine,
      // even with loopback enabled; a literal URL in the block may.
      await rejectsWith(call(createCustomHttp({ allowLoopback: true, resolve }), fetchBlock, server.url("/page", "localhost")), /Loopback endpoints are disabled/);
      assert.match(await call(createCustomHttp({ allowLoopback: true, resolve }), block("literal", { kind: "fetch", urlTemplate: server.url("/page", "localhost") })), /^# Otters & Rivers/);
      lookups.length = 0;

      const page = await call(execute, fetchBlock, `Top result:\n${server.url("/r1", "localhost")}\nmore text`);
      assert.ok(page.startsWith(`# Otters & Rivers\nURL: ${server.url("/page", "localhost")}\n\n# River otters`), page);
      assert.equal(page.includes("never run"), false);
      assert.deepEqual(lookups, ["localhost", "localhost", "localhost"], "every hop is resolved and pinned again");

      const before = server.requests.length;
      await rejectsWith(call(execute, fetchBlock, server.url("/loop")), /redirected too many times/);
      assert.equal(server.requests.length - before, 4, "the original request plus three redirects");
      for (const path of ["/to-private-ip", "/to-private-dns", "/to-metadata"]) {
        const sent = server.requests.length;
        await rejectsWith(call(execute, fetchBlock, server.url(path)), /blocked location/, BRAVE_KEY);
        assert.equal(server.requests.length - sent, 1, `${path} must not reach a second host`);
      }
      assert.ok(lookups.includes("intranet.example.com"), "a redirected hostname is resolved and refused");

      const truncated = await call(execute, block("short", { kind: "fetch", urlTemplate: server.url("/long?q={{topic}}"), maxChars: 500 }));
      assert.match(truncated, /^URL: http:\/\/127\.0\.0\.1:\d+\/long\?q=otters\n\n(word ){99}word\n\n\[Truncated: showing the first 500 of 4999 characters\.\]$/);
      assert.match(await call(execute, fetchBlock, server.url("/json")), /"a": \[\n\s+1,/);
      await rejectsWith(call(execute, fetchBlock, server.url("/image")), /not HTML, plain text or JSON/);
      await rejectsWith(call(execute, fetchBlock, server.url("/missing")), /returned an error \(HTTP 404\)/, BRAVE_KEY);
      await rejectsWith(call(execute, fetchBlock, "no url here"), /needs an https:\/\/ URL/);
      await rejectsWith(call(execute, fetchBlock, "http://plain.example/"), /Endpoint must use HTTPS/);
      await rejectsWith(call(createCustomHttp({ allowLoopback: false }), fetchBlock, server.url("/page")), /Loopback endpoints are disabled/);
      await rejectsWith(call(createCustomHttp({ resolve: async () => [{ address: "192.168.0.10", family: 4 }] }), fetchBlock, "https://lan.example/"),
        /blocked or unsafe address/);
    } finally { await server.close(); }
  });

  test("web: SearXNG and Brave searches format results; the Brave key goes only in its header", async () => {
    const server = await fixture((incoming, outgoing, url) => {
      if (url.pathname === "/searx/search") {
        outgoing.writeHead(200, { "Content-Type": "application/json" });
        outgoing.end(JSON.stringify({ results: [
          { title: "Otter facts", url: "https://otters.example/facts", content: `About ${url.searchParams.get("q")} (${url.searchParams.get("format")})` },
          { title: "Rivers", url: "https://rivers.example/", content: "Wet" },
          { title: "Third", url: "https://third.example/", content: "" },
        ] }));
      } else if (url.pathname === "/res/v1/web/search") {
        outgoing.writeHead(200, { "Content-Type": "application/json" });
        outgoing.end(JSON.stringify({ web: { results: [{ title: "Brave hit", url: "https://brave.example/", description: `<strong>${url.searchParams.get("q")}</strong> x${url.searchParams.get("count")}` }] } }));
      } else if (url.pathname === "/brave-error/res/v1/web/search") {
        outgoing.writeHead(401, { "Content-Type": "application/json" });
        outgoing.end(JSON.stringify({ error: `bad token ${incoming.headers["x-subscription-token"]}` }));
      } else if (url.pathname === "/garbage/search") {
        outgoing.writeHead(200, { "Content-Type": "application/json" });
        outgoing.end("not json");
      } else { outgoing.writeHead(404); outgoing.end(); }
    });
    try {
      const execute = createCustomHttp({ allowLoopback: true, braveEndpoint: server.url("/res/v1/web/search") });
      const searx = block("searx", { kind: "search", provider: "searxng", baseUrl: server.url("/searx/"), queryTemplate: "{{topic}}   in {{value}}", count: 2 });
      const searxText = await call(execute, searx, "rivers");
      assert.equal(searxText, "1. **Otter facts**\n   https://otters.example/facts\n   About otters in rivers (json)\n\n2. **Rivers**\n   https://rivers.example/\n   Wet\n\nQuery: otters in rivers");
      assert.match(server.requests[server.requests.length - 1].url, /^\/searx\/search\?q=otters\+in\+rivers&format=json$/);
      assert.equal(server.requests[server.requests.length - 1].token, undefined);

      const brave = block("brave", { kind: "search", provider: "brave", count: 3 }, BRAVE_KEY);
      const braveText = await call(execute, brave, "sea otters");
      assert.equal(braveText, "1. **Brave hit**\n   https://brave.example/\n   sea otters x3\n\nQuery: sea otters");
      assert.equal(server.requests[server.requests.length - 1].token, BRAVE_KEY);
      assert.equal(braveText.includes(BRAVE_KEY), false);
      assert.equal(server.requests[server.requests.length - 1].url.includes(BRAVE_KEY), false);

      await rejectsWith(call(createCustomHttp({ allowLoopback: true, braveEndpoint: server.url("/brave-error/res/v1/web/search") }), brave, "q"),
        /search service returned an error \(HTTP 401\)/, BRAVE_KEY);
      await rejectsWith(call(execute, block("brave", { kind: "search", provider: "brave" }), "q"), /Brave Search needs an API key/);
      const sent = server.requests.length;
      await rejectsWith(call(execute, block("empty", { kind: "search", provider: "searxng", baseUrl: server.url("/searx") }), " \n "), /non-empty query/);
      assert.equal(server.requests.length, sent);
      await rejectsWith(call(execute, block("garbage", { kind: "search", provider: "searxng", baseUrl: server.url("/garbage") }), "q"), /invalid or oversized response/);
    } finally { await server.close(); }
  });

  test("web: search → fetch run in a pipeline without model calls or budget spend, and keys never reach events", async () => {
    const server = await fixture((_incoming, outgoing, url) => {
      if (url.pathname === "/search") {
        outgoing.writeHead(200, { "Content-Type": "application/json" });
        outgoing.end(JSON.stringify({ web: { results: [{ title: "Page", url: "https://page.example/article", description: "d" }] } }));
      } else { outgoing.writeHead(404); outgoing.end(); }
    });
    try {
      const brave = block("brave", { kind: "search", provider: "brave" }, BRAVE_KEY);
      const fetchPage = block("fetch", { kind: "fetch" });
      const execute = createCustomHttp({ allowLoopback: true, braveEndpoint: server.url("/search") });
      const fetched: string[] = [];
      // The fetch hop is answered in memory: page.example is not resolvable offline.
      const customHttp: CustomHttp = async (request) => {
        if (request.definition.action.kind !== "fetch") return execute(request);
        fetched.push(pickUrl(request.value) ?? "");
        return "# Page\nURL: https://page.example/article\n\nArticle text";
      };
      let modelCalls = 0;
      const budget = withRunBudget(async () => { modelCalls++; return { text: "unused" }; }, { maxModelCalls: 1, maxCostUsd: 0.01 });
      const events: PipelineEvent[] = [];
      try {
        for await (const event of runPipeline({
          graph: chain(node("s", "start"), node("b", "custom", { customBlockId: brave.id }), node("f", "custom", { customBlockId: fetchPage.id }), node("o", "output")),
          models: [model], customBlocks: [brave, fetchPage], input: "otters", maxOutputTokens: 64,
          complete: budget.complete, customHttp, signal: budget.signal,
        })) events.push(event);
      } finally { budget.dispose(); }
      const done = events[events.length - 1];
      assert.equal(done.type, "complete", JSON.stringify(done));
      assert.equal(done.output, "# Page\nURL: https://page.example/article\n\nArticle text");
      assert.deepEqual(fetched, ["https://page.example/article"]);
      assert.equal(modelCalls, 0);
      assert.deepEqual(budget.spent().modelCalls, 0);
      assert.equal(budget.spent().cost, 0);
      assert.equal(budget.stopReason(), undefined);
      assert.equal(JSON.stringify(events).includes(BRAVE_KEY), false);
    } finally { await server.close(); }
  });
}
