/**
 * Minimal JSON-RPC 2.0 over NDJSON (newline-delimited JSON) — the ACP wire.
 *
 * The surface pi-acp needs is tiny (5 inbound methods + 1 outbound
 * notification), so this is hand-rolled rather than pulling in
 * @zed-industries/agent-client-protocol. buzz-acp itself speaks raw,
 * tolerant JSON-RPC (crates/buzz-acp/src/acp.rs), so this matches the
 * peer exactly.
 */
import * as readline from "node:readline";
import type { Readable, Writable } from "node:stream";
import * as log from "./log.js";

export type JsonRpcId = number | string | null;

export interface JsonRpcMessage {
  jsonrpc?: "2.0";
  id?: JsonRpcId;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

/** JSON-RPC error codes used by pi-acp. */
export const PARSE_ERROR = -32700;
export const INVALID_REQUEST = -32600;
export const METHOD_NOT_FOUND = -32601;
export const INVALID_PARAMS = -32602;
export const INTERNAL_ERROR = -32603;

/** Error type that maps onto a JSON-RPC error response. */
export class RpcError extends Error {
  code: number;
  data?: unknown;
  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.code = code;
    this.data = data;
  }
}

export type RequestHandler = (
  method: string,
  params: unknown,
) => Promise<unknown>;

/**
 * NDJSON JSON-RPC endpoint over a pair of streams (stdin/stdout).
 *
 * - Incoming requests (with id) are dispatched to `onRequest`; the resolved
 *   value becomes `result`, a thrown RpcError becomes `error`.
 * - Incoming notifications (no id) are dispatched to `onRequest` too; the
 *   result is discarded.
 * - `notify()` / nothing else is ever written to the output stream.
 */
export class JsonRpcEndpoint {
  private out: Writable;
  private onRequest: RequestHandler;
  private onEof: () => void;

  constructor(opts: {
    input: Readable;
    output: Writable;
    onRequest: RequestHandler;
    onEof: () => void;
  }) {
    this.out = opts.output;
    this.onRequest = opts.onRequest;
    this.onEof = opts.onEof;

    const rl = readline.createInterface({
      input: opts.input,
      crlfDelay: Infinity,
    });
    rl.on("line", (line) => this.handleLine(line));
    rl.on("close", () => this.onEof());
  }

  private handleLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;
    log.debug(`acp ← ${trimmed}`);

    let msg: JsonRpcMessage;
    try {
      msg = JSON.parse(trimmed) as JsonRpcMessage;
    } catch {
      this.writeMessage({
        jsonrpc: "2.0",
        id: null,
        error: { code: PARSE_ERROR, message: "Parse error" },
      });
      return;
    }

    if (typeof msg.method === "string") {
      const id = msg.id;
      void this.dispatch(msg.method, msg.params, id);
      return;
    }
    // A response from the client (e.g. to session/request_permission — which
    // we never send). Ignore.
  }

  private async dispatch(
    method: string,
    params: unknown,
    id: JsonRpcId | undefined,
  ): Promise<void> {
    try {
      const result = await this.onRequest(method, params);
      if (id !== undefined) {
        this.writeMessage({ jsonrpc: "2.0", id, result: result ?? {} });
      }
    } catch (e) {
      if (id === undefined) {
        log.warn(`notification handler for ${method} failed: ${String(e)}`);
        return;
      }
      if (e instanceof RpcError) {
        this.writeMessage({
          jsonrpc: "2.0",
          id,
          error: { code: e.code, message: e.message, data: e.data },
        });
      } else {
        this.writeMessage({
          jsonrpc: "2.0",
          id,
          error: {
            code: INTERNAL_ERROR,
            message: e instanceof Error ? e.message : String(e),
          },
        });
      }
    }
  }

  /** Send a notification (agent → client), e.g. session/update. */
  notify(method: string, params: unknown): void {
    this.writeMessage({ jsonrpc: "2.0", method, params });
  }

  private writeMessage(msg: JsonRpcMessage): void {
    const line = JSON.stringify(msg);
    log.debug(`acp → ${line}`);
    this.out.write(line + "\n");
  }
}
