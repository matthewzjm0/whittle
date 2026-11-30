#!/usr/bin/env node
// Entry point for the headless `whittle` CLI: process wiring only (argv, streams, signals, network
// adapters). Commands live in commands.ts and the MCP server in mcp/server.ts.
import { fstatSync } from "node:fs";
import { createComplete, executeCustomHttp } from "../lib/pipeline/provider";
import { LIMITS } from "../lib/pipeline/limits";
import { parseArgs, USAGE, UsageError } from "./args";
import { SetupError } from "./engine";
import { EXIT, runCommand, validateCommand, truthy } from "./commands";
import type { CommandIo } from "./commands";

const VERSION = "0.2.0";

/** Reads stdin only when something is piped or redirected from a file; a terminal or /dev/null is ignored. */
async function readStdin(): Promise<string | undefined> {
  let piped = false;
  try {
    const stat = fstatSync(0);
    piped = stat.isFIFO() || stat.isFile();
  } catch { /* No stdin. */ }
  if (!piped) return undefined;
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    const buffer = typeof chunk === "string" ? Buffer.from(chunk) : chunk as Buffer;
    size += buffer.length;
    if (size > LIMITS.inputChars * 4) throw new SetupError(`Standard input is larger than the ${LIMITS.inputChars}-character input limit.`);
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function main(argv: string[]): Promise<number> {
  // A closed pipe (for example `| head`) must not crash the run with EPIPE.
  process.stdout.on("error", () => {});
  let args;
  try { args = parseArgs(argv); }
  catch (error) {
    if (!(error instanceof UsageError)) throw error;
    process.stderr.write(`whittle: ${error.message}\n\n${USAGE}\n`);
    return EXIT.usage;
  }
  if (args.command === "help") { process.stdout.write(`${USAGE}\n`); return EXIT.ok; }
  if (args.command === "version") { process.stdout.write(`${VERSION}\n`); return EXIT.ok; }

  const io: CommandIo = {
    env: process.env,
    stdout: (text) => { process.stdout.write(text); },
    stderr: (text) => { process.stderr.write(text); },
    readStdin,
    cwd: process.cwd(),
  };

  if (args.command === "validate") return validateCommand(args, io);

  if (args.command === "mcp") {
    try {
      const { startMcpServer } = await import("./mcp/server");
      await startMcpServer({ ...(args.dir ? { dir: args.dir } : {}), version: VERSION });
      return -1; // The server keeps the process alive; it exits on its own.
    } catch (error) {
      process.stderr.write(`whittle: ${error instanceof UsageError ? error.message : "The MCP server failed to start."}\n`);
      return error instanceof UsageError ? EXIT.usage : EXIT.failed;
    }
  }

  const controller = new AbortController();
  let interrupts = 0;
  const onInterrupt = () => {
    interrupts++;
    if (interrupts === 1) {
      process.stderr.write("\n[whittle] stopping... (press Ctrl+C again to quit immediately)\n");
      controller.abort();
    } else {
      process.exit(EXIT.interrupted);
    }
  };
  process.on("SIGINT", onInterrupt);
  process.on("SIGTERM", onInterrupt);
  try {
    return await runCommand({ ...args, allowAgentTools: args.allowAgentTools || truthy(process.env.WHITTLE_ALLOW_AGENT_TOOLS) }, {
      ...io,
      complete: createComplete(),
      customHttp: executeCustomHttp,
      signal: controller.signal,
    });
  } catch (error) {
    process.stderr.write(`whittle: ${error instanceof UsageError ? error.message : "The run failed unexpectedly."}\n`);
    return EXIT.failed;
  } finally {
    process.off("SIGINT", onInterrupt);
    process.off("SIGTERM", onInterrupt);
  }
}

main(process.argv.slice(2)).then((code) => {
  if (code >= 0) process.exitCode = code;
}, () => {
  process.stderr.write("whittle: unexpected error.\n");
  process.exitCode = EXIT.failed;
});
