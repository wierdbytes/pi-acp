/**
 * Owns one `pi --mode rpc` child process: spawn, NDJSON stdout parsing,
 * command writes, response correlation, and teardown.
 *
 * pi rpc protocol (dist/modes/rpc/rpc-types.d.ts):
 * - commands are JSON lines on stdin, each may carry an `id`
 * - stdout emits `{type:"response", id?, command, success, ...}` acks plus
 *   a stream of AgentEvent objects (agent_start … agent_settled) and
 *   extension_ui_request messages.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as readline from "node:readline";
import * as log from "./log.js";

export interface PiResponse {
  type: "response";
  id?: string;
  command: string;
  success: boolean;
  data?: unknown;
  error?: string;
}

export type PiEventHandler = (event: Record<string, unknown>) => void;

interface PendingRequest {
  resolve: (resp: PiResponse) => void;
  reject: (err: Error) => void;
  timer?: NodeJS.Timeout;
}

export class PiProcess {
  private child: ChildProcess | undefined;
  private pending = new Map<string, PendingRequest>();
  private eventHandler: PiEventHandler | undefined;
  private exitHandler: ((code: number | null) => void) | undefined;
  private exited = false;

  constructor(
    private readonly bin: string,
    private readonly args: string[],
    private readonly cwd: string,
  ) {}

  get isAlive(): boolean {
    return this.child !== undefined && !this.exited;
  }

  onEvent(handler: PiEventHandler): void {
    this.eventHandler = handler;
  }

  onExit(handler: (code: number | null) => void): void {
    this.exitHandler = handler;
  }

  /** Spawn the child; resolves once the OS process exists. */
  spawn(): Promise<void> {
    log.info(
      `spawning: ${this.bin} ${this.args.map((a) => (a.includes(" ") ? JSON.stringify(a) : a)).join(" ")} (cwd=${this.cwd})`,
    );
    const child = spawn(this.bin, this.args, {
      cwd: this.cwd,
      // Inherit env: BUZZ_PRIVATE_KEY / BUZZ_RELAY_URL / BUZZ_AUTH_TAG and
      // PATH (with the buzz CLI) flow through to pi and its bash tool.
      env: process.env,
      stdio: ["pipe", "pipe", "inherit"],
    });
    this.child = child;

    const rl = readline.createInterface({
      input: child.stdout!,
      crlfDelay: Infinity,
    });
    rl.on("line", (line) => this.handleLine(line));

    child.on("exit", (code, signal) => {
      this.exited = true;
      log.info(`pi exited (code=${code}, signal=${signal ?? "none"})`);
      const err = new Error(`pi process exited (code=${code}, signal=${signal ?? "none"})`);
      for (const [, pending] of this.pending) {
        if (pending.timer) clearTimeout(pending.timer);
        pending.reject(err);
      }
      this.pending.clear();
      this.exitHandler?.(code);
    });

    return new Promise<void>((resolve, reject) => {
      child.once("spawn", () => resolve());
      child.once("error", (err) => {
        this.exited = true;
        reject(new Error(`failed to spawn ${this.bin}: ${err.message}`));
      });
    });
  }

  private handleLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;
    log.debug(`pi ← ${trimmed.length > 4000 ? trimmed.slice(0, 4000) + "…[truncated]" : trimmed}`);
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      log.warn(`ignoring non-JSON line from pi: ${trimmed.slice(0, 200)}`);
      return;
    }

    if (msg.type === "response") {
      const resp = msg as unknown as PiResponse;
      if (resp.id && this.pending.has(resp.id)) {
        const pending = this.pending.get(resp.id)!;
        this.pending.delete(resp.id);
        if (pending.timer) clearTimeout(pending.timer);
        pending.resolve(resp);
        return;
      }
      // Un-correlated response (no id) — nothing waits on it.
      return;
    }

    this.eventHandler?.(msg);
  }

  /** Fire-and-forget command write (no response correlation). */
  send(command: Record<string, unknown>): void {
    if (!this.isAlive) throw new Error("pi process is not running");
    const line = JSON.stringify(command);
    log.debug(`pi → ${line.length > 2000 ? line.slice(0, 2000) + "…[truncated]" : line}`);
    this.child!.stdin!.write(line + "\n");
  }

  /**
   * Send a command with an `id` and await pi's `{type:"response"}` ack.
   * Note: for `prompt` this ack means preflight succeeded, NOT turn end —
   * turn completion is signalled by the `agent_settled` event.
   */
  request(
    command: Record<string, unknown>,
    timeoutMs = 60_000,
  ): Promise<PiResponse> {
    const id = randomUUID();
    return new Promise<PiResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(
          new Error(
            `pi did not acknowledge ${String(command.type)} within ${timeoutMs}ms`,
          ),
        );
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.send({ ...command, id });
      } catch (e) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(e instanceof Error ? e : new Error(String(e)));
      }
    });
  }

  /**
   * Graceful teardown: SIGTERM (pi's rpc mode has a shutdown handler),
   * escalate to SIGKILL after `graceMs`. Resolves when the child is reaped.
   */
  async shutdown(graceMs = 5_000): Promise<void> {
    const child = this.child;
    if (!child || this.exited) return;
    await new Promise<void>((resolve) => {
      const killTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // already gone
        }
      }, graceMs);
      child.once("exit", () => {
        clearTimeout(killTimer);
        resolve();
      });
      try {
        child.kill("SIGTERM");
      } catch {
        clearTimeout(killTimer);
        resolve();
      }
    });
  }
}
