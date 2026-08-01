/**
 * One ACP session = one `pi --mode rpc` child process (plan §6).
 *
 * Owns turn lifecycle:
 * - session/prompt → pi `prompt` (or `steer` when a turn is already live)
 * - pi AgentEvents → ACP `session/update` notifications
 * - `agent_settled` → resolve the in-flight session/prompt ({stopReason})
 * - session/cancel → pi `abort` → settle as "cancelled"
 * - extension_ui_request auto-responder so headless pi never blocks (plan §8)
 * - keepalive updates so buzz-acp's idle timer survives long silent tools
 */
import * as log from "./log.js";
import { INTERNAL_ERROR, INVALID_PARAMS, RpcError } from "./jsonrpc.js";
import type { PiProcess } from "./pi-process.js";
import {
  chunkFromMessageUpdate,
  agentThoughtChunk,
  sessionInfoUpdate,
  toolCallEnd,
  toolCallStart,
  toolCallUpdate,
} from "./translate.js";

export type StopReason = "end_turn" | "cancelled";

/** Subset of pi's Model shape we care about (rpc `get_available_models`). */
export interface PiModel {
  id: string;
  name?: string;
  provider: string;
}

interface PendingPrompt {
  resolve: (result: { stopReason: StopReason }) => void;
  reject: (err: Error) => void;
}

/** How long a silent stretch may last before we emit a keepalive update. */
const KEEPALIVE_AFTER_MS = 45_000;
const KEEPALIVE_CHECK_MS = 15_000;
/** Force-settle window after `abort` if pi never emits agent_settled. */
const CANCEL_FORCE_SETTLE_MS = 30_000;
/**
 * Budget for pi `set_model` / `get_available_models` acks. Must stay well
 * under buzz-acp's MODEL_SWITCH_TIMEOUT (5s) so buzz sees our error, not
 * its own timeout.
 */
const MODEL_RPC_TIMEOUT_MS = 4_000;
/** Fallback: settle if agent_end(willRetry=false) is not followed by agent_settled. */
const SETTLE_FALLBACK_MS = 15_000;

export class Session {
  private pendingPrompts: PendingPrompt[] = [];
  private runCounter = 0;
  private activeRunId: string | null = null;
  private cancelRequested = false;
  private activeTools = new Map<string, string>();
  private lastUpdateSentAt = Date.now();
  private lastToolProgressAt = 0;
  private keepaliveTimer: NodeJS.Timeout;
  private cancelForceTimer: NodeJS.Timeout | undefined;
  private settleFallbackTimer: NodeJS.Timeout | undefined;
  private closed = false;

  constructor(
    readonly id: string,
    private readonly pi: PiProcess,
    private readonly sendUpdateRaw: (update: Record<string, unknown>) => void,
  ) {
    pi.onEvent((ev) => this.handlePiEvent(ev));
    pi.onExit(() => this.handlePiExit());
    this.keepaliveTimer = setInterval(
      () => this.maybeKeepalive(),
      KEEPALIVE_CHECK_MS,
    );
    this.keepaliveTimer.unref?.();
  }

  get isAlive(): boolean {
    return !this.closed && this.pi.isAlive;
  }

  get currentRunId(): string | null {
    return this.activeRunId;
  }

  // -------------------------------------------------------------------------
  // ACP entrypoints
  // -------------------------------------------------------------------------

  /**
   * Handle `session/prompt`. Resolves with the ACP stop reason once pi
   * emits `agent_settled` (or the turn is cancelled).
   *
   * If a turn is already in flight (buzz-acp normally never does this, but
   * be robust), the message is injected via pi's `steer` and this request
   * settles together with the running turn.
   */
  async prompt(text: string): Promise<{ stopReason: StopReason }> {
    if (!this.isAlive) {
      throw new RpcError(INTERNAL_ERROR, "pi process is not running");
    }
    if (!text) {
      throw new RpcError(INVALID_PARAMS, "prompt contains no text blocks");
    }

    if (this.activeRunId) {
      log.info(`session ${this.id}: prompt while turn in flight → pi steer`);
      const resp = await this.pi.request({ type: "steer", message: text });
      if (!resp.success) {
        throw new RpcError(INTERNAL_ERROR, `pi steer failed: ${resp.error ?? "unknown error"}`);
      }
      return this.registerPendingPrompt();
    }

    this.activeRunId = `run-${++this.runCounter}`;
    this.cancelRequested = false;
    this.sendUpdate(sessionInfoUpdate(this.activeRunId));

    const result = this.registerPendingPrompt();
    let resp;
    try {
      resp = await this.pi.request({ type: "prompt", message: text });
    } catch (e) {
      this.failRun(e instanceof Error ? e : new Error(String(e)));
      throw new RpcError(
        INTERNAL_ERROR,
        `pi prompt failed: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
    if (!resp.success) {
      const err = new RpcError(
        INTERNAL_ERROR,
        `pi rejected prompt: ${resp.error ?? "unknown error"}`,
      );
      this.failRun(err);
      throw err;
    }
    return result;
  }

  /**
   * Handle `_goose/unstable/session/steer` — non-cancelling mid-turn
   * injection. buzz-acp targets this at the `activeRunId` we advertise via
   * session_info_update.
   */
  async steer(text: string, expectedRunId: unknown): Promise<void> {
    if (!this.isAlive) {
      throw new RpcError(INTERNAL_ERROR, "pi process is not running");
    }
    if (!this.activeRunId) {
      throw new RpcError(INVALID_PARAMS, "no active run to steer into");
    }
    if (
      typeof expectedRunId === "string" &&
      expectedRunId !== this.activeRunId
    ) {
      throw new RpcError(
        INVALID_PARAMS,
        `expectedRunId ${expectedRunId} does not match active run ${this.activeRunId}`,
      );
    }
    if (!text) {
      throw new RpcError(INVALID_PARAMS, "steer contains no text blocks");
    }
    const resp = await this.pi.request({ type: "steer", message: text });
    if (!resp.success) {
      throw new RpcError(INTERNAL_ERROR, `pi steer failed: ${resp.error ?? "unknown error"}`);
    }
    log.info(`session ${this.id}: steered active run ${this.activeRunId}`);
  }

  /**
   * Handle `session/set_model` (unstable ACP path used by buzz-acp).
   *
   * ACP model ids are `provider/model-id` (matching pi's `--model` syntax and
   * the ids we advertise in session/new `models.availableModels`). A bare id
   * without a provider is resolved against pi's available models.
   */
  async setModel(acpModelId: string): Promise<{ modelId: string }> {
    if (!this.isAlive) {
      throw new RpcError(INTERNAL_ERROR, "pi process is not running");
    }
    let provider: string;
    let modelId: string;
    const slash = acpModelId.indexOf("/");
    if (slash > 0) {
      provider = acpModelId.slice(0, slash);
      modelId = acpModelId.slice(slash + 1);
    } else {
      // Bare model id — find its provider in pi's catalog.
      const models = await this.availableModels();
      const match = models.find((m) => m.id === acpModelId);
      if (!match) {
        throw new RpcError(
          INVALID_PARAMS,
          `model not found in pi's available models: ${acpModelId}`,
        );
      }
      provider = match.provider;
      modelId = match.id;
    }
    const resp = await this.pi.request(
      { type: "set_model", provider, modelId },
      MODEL_RPC_TIMEOUT_MS,
    );
    if (!resp.success) {
      throw new RpcError(
        INVALID_PARAMS,
        `pi set_model failed for ${provider}/${modelId}: ${resp.error ?? "unknown error"}`,
      );
    }
    log.info(`session ${this.id}: model switched to ${provider}/${modelId}`);
    return { modelId: `${provider}/${modelId}` };
  }

  /** Query pi's model catalog (`get_available_models`). */
  async availableModels(): Promise<PiModel[]> {
    const resp = await this.pi.request(
      { type: "get_available_models" },
      MODEL_RPC_TIMEOUT_MS,
    );
    if (!resp.success) {
      throw new RpcError(
        INTERNAL_ERROR,
        `pi get_available_models failed: ${resp.error ?? "unknown error"}`,
      );
    }
    const data = (resp.data ?? {}) as Record<string, unknown>;
    return Array.isArray(data.models) ? (data.models as PiModel[]) : [];
  }

  /** Handle `session/cancel` (notification). */
  cancel(): void {
    if (!this.activeRunId) {
      log.info(`session ${this.id}: cancel with no active run — ignoring`);
      return;
    }
    log.info(`session ${this.id}: cancelling run ${this.activeRunId}`);
    this.cancelRequested = true;
    if (this.pi.isAlive) {
      try {
        this.pi.send({ type: "abort" });
      } catch (e) {
        log.warn(`session ${this.id}: abort send failed: ${String(e)}`);
      }
    }
    // Safety valve: if pi never settles after abort, settle ourselves so
    // buzz-acp's cancel drain gets its {stopReason:"cancelled"} response.
    if (!this.cancelForceTimer) {
      this.cancelForceTimer = setTimeout(() => {
        if (this.activeRunId) {
          log.warn(`session ${this.id}: no agent_settled after abort — force-settling`);
          this.settle();
        }
      }, CANCEL_FORCE_SETTLE_MS);
      this.cancelForceTimer.unref?.();
    }
  }

  /** Tear the session down (harness shutdown / stdin EOF). */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.keepaliveTimer);
    this.clearTimers();
    const err = new Error("session closed");
    for (const p of this.pendingPrompts.splice(0)) p.reject(err);
    await this.pi.shutdown();
  }

  // -------------------------------------------------------------------------
  // pi event stream
  // -------------------------------------------------------------------------

  private handlePiEvent(ev: Record<string, unknown>): void {
    // Any post-agent_end activity means the run is still moving — disarm the
    // settle fallback (agent_end re-arms it below when appropriate).
    if (this.settleFallbackTimer) {
      clearTimeout(this.settleFallbackTimer);
      this.settleFallbackTimer = undefined;
    }

    switch (ev.type) {
      case "message_update": {
        const chunk = chunkFromMessageUpdate(ev.assistantMessageEvent);
        if (chunk) this.sendUpdate(chunk);
        break;
      }
      case "tool_execution_start": {
        const toolCallId = String(ev.toolCallId ?? "");
        const toolName = String(ev.toolName ?? "tool");
        this.activeTools.set(toolCallId, toolName);
        // ⚠ tool_call explicitly resets buzz-acp's idle timer — critical for
        // long-running tools (plan §5.2).
        this.sendUpdate(toolCallStart(toolCallId, toolName, ev.args));
        break;
      }
      case "tool_execution_update": {
        // Throttled progress → in_progress (keeps idle timer fresh without
        // flooding the wire on chatty bash output).
        const now = Date.now();
        if (now - this.lastToolProgressAt > 2_000) {
          this.lastToolProgressAt = now;
          this.sendUpdate(
            toolCallUpdate(String(ev.toolCallId ?? ""), "in_progress"),
          );
        }
        break;
      }
      case "tool_execution_end": {
        const toolCallId = String(ev.toolCallId ?? "");
        this.activeTools.delete(toolCallId);
        this.sendUpdate(
          toolCallEnd(toolCallId, ev.isError === true, ev.result),
        );
        break;
      }
      case "agent_end": {
        // Not the end of the ACP turn: pi may auto-retry (willRetry=true) or
        // start a queued follow-up run. Only agent_settled settles the prompt
        // (plan §4.3/§8) — but arm a fallback in case settled never arrives.
        if (ev.willRetry !== true && this.activeRunId) {
          this.settleFallbackTimer = setTimeout(() => {
            if (this.activeRunId) {
              log.warn(
                `session ${this.id}: agent_end without agent_settled for ${SETTLE_FALLBACK_MS}ms — settling`,
              );
              this.settle();
            }
          }, SETTLE_FALLBACK_MS);
          this.settleFallbackTimer.unref?.();
        }
        break;
      }
      case "agent_settled": {
        this.settle();
        break;
      }
      case "extension_ui_request": {
        this.autoAnswerUiRequest(ev);
        break;
      }
      default:
        // agent_start / turn_* / message_start|end / queue_update /
        // compaction_* / auto_retry_* — no ACP mapping needed.
        break;
    }
  }

  /**
   * Headless auto-responder for pi extension UI requests (plan §8):
   * confirm→true, input→"", select/editor→cancelled. Fire-and-forget
   * methods (notify/setStatus/setWidget/setTitle/set_editor_text) need no
   * response (verified in rpc-mode.js — only dialog methods await one).
   */
  private autoAnswerUiRequest(ev: Record<string, unknown>): void {
    const id = ev.id;
    const method = ev.method;
    if (typeof id !== "string") return;
    let response: Record<string, unknown> | undefined;
    switch (method) {
      case "confirm":
        response = { type: "extension_ui_response", id, confirmed: true };
        break;
      case "input":
        response = { type: "extension_ui_response", id, value: "" };
        break;
      case "select":
      case "editor":
        response = { type: "extension_ui_response", id, cancelled: true };
        break;
      default:
        return; // fire-and-forget methods
    }
    log.info(`session ${this.id}: auto-answering extension_ui_request ${String(method)} (${String(ev.title ?? "")})`);
    try {
      this.pi.send(response);
    } catch (e) {
      log.warn(`session ${this.id}: ui auto-answer failed: ${String(e)}`);
    }
  }

  private handlePiExit(): void {
    if (this.closed) return;
    this.clearTimers();
    const err = new RpcError(INTERNAL_ERROR, "pi process exited unexpectedly");
    const pending = this.pendingPrompts.splice(0);
    if (pending.length > 0) {
      log.error(`session ${this.id}: pi exited with ${pending.length} in-flight prompt(s)`);
    }
    for (const p of pending) p.reject(err);
    if (this.activeRunId) {
      this.activeRunId = null;
      this.sendUpdate(sessionInfoUpdate(null));
    }
  }

  // -------------------------------------------------------------------------
  // Turn settlement
  // -------------------------------------------------------------------------

  private registerPendingPrompt(): Promise<{ stopReason: StopReason }> {
    return new Promise<{ stopReason: StopReason }>((resolve, reject) => {
      this.pendingPrompts.push({ resolve, reject });
    });
  }

  private settle(): void {
    if (!this.activeRunId) return;
    const stopReason: StopReason = this.cancelRequested
      ? "cancelled"
      : "end_turn";
    log.info(`session ${this.id}: run ${this.activeRunId} settled (${stopReason})`);
    this.clearTimers();
    this.activeRunId = null;
    this.cancelRequested = false;
    this.activeTools.clear();
    this.sendUpdate(sessionInfoUpdate(null));
    for (const p of this.pendingPrompts.splice(0)) p.resolve({ stopReason });
  }

  /** Abort a run that failed to start: reject pendings, clear run state. */
  private failRun(err: Error): void {
    this.clearTimers();
    this.activeRunId = null;
    this.cancelRequested = false;
    this.sendUpdate(sessionInfoUpdate(null));
    for (const p of this.pendingPrompts.splice(0)) p.reject(err);
  }

  private clearTimers(): void {
    if (this.cancelForceTimer) {
      clearTimeout(this.cancelForceTimer);
      this.cancelForceTimer = undefined;
    }
    if (this.settleFallbackTimer) {
      clearTimeout(this.settleFallbackTimer);
      this.settleFallbackTimer = undefined;
    }
  }

  // -------------------------------------------------------------------------
  // Keepalive
  // -------------------------------------------------------------------------

  private sendUpdate(update: Record<string, unknown>): void {
    this.lastUpdateSentAt = Date.now();
    this.sendUpdateRaw(update);
  }

  /**
   * buzz-acp's idle timer resets on any stdout line from the agent. During
   * long fully-silent stretches (a sleeping bash call, slow model), emit a
   * small update so the turn is not culled by BUZZ_ACP_IDLE_TIMEOUT.
   */
  private maybeKeepalive(): void {
    if (!this.activeRunId || this.closed) return;
    if (Date.now() - this.lastUpdateSentAt < KEEPALIVE_AFTER_MS) return;
    const firstTool = this.activeTools.keys().next();
    if (!firstTool.done) {
      this.sendUpdate(toolCallUpdate(firstTool.value, "in_progress"));
    } else {
      this.sendUpdate(agentThoughtChunk("…"));
    }
    log.debug(`session ${this.id}: keepalive update sent`);
  }
}
