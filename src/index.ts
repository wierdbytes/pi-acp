#!/usr/bin/env node
/**
 * pi-acp entrypoint: ACP (JSON-RPC 2.0 over NDJSON stdio) server upstream,
 * pi `--mode rpc` client downstream.
 *
 *   buzz-acp ──stdio(ACP)──→ pi-acp ──stdio(pi rpc JSONL)──→ pi --mode rpc
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import * as log from "./log.js";
import { configureLog } from "./log.js";
import { JsonRpcEndpoint } from "./jsonrpc.js";
import { resolveConfig, USAGE } from "./env.js";
import { AcpServer } from "./acp-server.js";

function readVersion(): string {
  try {
    const pkgPath = path.join(
      path.dirname(fileURLToPath(import.meta.url)),
      "..",
      "package.json",
    );
    const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as {
      version?: string;
    };
    return pkg.version ?? "0.0.0";
  } catch {
    return "0.0.0";
  }
}

async function main(): Promise<void> {
  let cfg;
  try {
    cfg = resolveConfig(process.argv.slice(2), process.env);
  } catch (e) {
    process.stderr.write(`pi-acp: ${e instanceof Error ? e.message : String(e)}\n`);
    process.exit(2);
  }
  const version = readVersion();
  if (cfg === "help") {
    process.stderr.write(USAGE + "\n");
    process.exit(0);
  }
  if (cfg === "version") {
    process.stdout.write(version + "\n");
    process.exit(0);
  }

  configureLog({ file: cfg.logFile, debug: cfg.debug });
  log.info(`pi-acp v${version} starting (pi: ${cfg.piBin})`);

  const server = new AcpServer(cfg, version, (method, params) =>
    endpoint.notify(method, params),
  );

  let exiting = false;
  const shutdown = async (code: number, why: string): Promise<never> => {
    if (exiting) process.exit(code);
    exiting = true;
    log.info(`shutting down (${why})`);
    // Bound total teardown so a wedged child can't keep us alive forever.
    await Promise.race([
      server.shutdown(),
      new Promise((r) => setTimeout(r, 10_000)),
    ]);
    process.exit(code);
  };

  const endpoint = new JsonRpcEndpoint({
    input: process.stdin,
    output: process.stdout,
    onRequest: (method, params) => server.handleRequest(method, params),
    // buzz-acp closing our stdin means the harness is done with us.
    onEof: () => void shutdown(0, "stdin closed"),
  });

  process.on("SIGTERM", () => void shutdown(143, "SIGTERM"));
  process.on("SIGINT", () => void shutdown(130, "SIGINT"));
  process.on("uncaughtException", (err) => {
    log.error(`uncaught exception: ${err.stack ?? String(err)}`);
    void shutdown(1, "uncaught exception");
  });

  process.stdin.resume();
}

void main();
