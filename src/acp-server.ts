/**
 * ACP server surface (plan §3): initialize / authenticate / session/new /
 * session/prompt / session/cancel, plus the non-standard
 * `_goose/unstable/session/steer` used by buzz-acp for non-cancelling
 * mid-turn injection.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import * as log from "./log.js";
import {
  INTERNAL_ERROR,
  INVALID_PARAMS,
  METHOD_NOT_FOUND,
  RpcError,
} from "./jsonrpc.js";
import { buildPiArgs, type PiAcpConfig } from "./env.js";
import { PiProcess } from "./pi-process.js";
import { Session, type PiModel } from "./session.js";
import { extractPromptText, mcpConfigFromAcp } from "./translate.js";

/** How long session/new waits for pi's rpc loop to become responsive. */
const SESSION_READY_TIMEOUT_MS = 60_000;

type NotifyFn = (method: string, params: unknown) => void;

export class AcpServer {
  private sessions = new Map<string, Session>();
  private tmpDirs: string[] = [];
  private shuttingDown = false;

  constructor(
    private readonly cfg: PiAcpConfig,
    private readonly version: string,
    private readonly notify: NotifyFn,
  ) {}

  /** JSON-RPC dispatch — wired into JsonRpcEndpoint.onRequest. */
  async handleRequest(method: string, params: unknown): Promise<unknown> {
    const p = (params ?? {}) as Record<string, unknown>;
    switch (method) {
      case "initialize":
        return this.initialize();
      case "authenticate":
        // pi self-authenticates via ~/.pi/agent/auth.json — nothing to do.
        return {};
      case "session/new":
        return this.sessionNew(p);
      case "session/prompt":
        return this.sessionPrompt(p);
      case "session/cancel":
        // Notification in practice (no id) — buzz-acp fire-and-forgets it.
        this.getSession(p).cancel();
        return {};
      case "session/set_model": {
        // Unstable ACP path buzz-acp uses when the desired model appears in
        // the `models.availableModels` we advertise from session/new.
        const modelId = p.modelId;
        if (typeof modelId !== "string" || modelId.length === 0) {
          throw new RpcError(INVALID_PARAMS, "missing modelId");
        }
        return this.getSession(p).setModel(modelId);
      }
      case "_goose/unstable/session/steer": {
        const session = this.getSession(p);
        await session.steer(extractPromptText(p.prompt), p.expectedRunId);
        return {};
      }
      default:
        throw new RpcError(METHOD_NOT_FOUND, `Method not found: ${method}`);
    }
  }

  private initialize(): Record<string, unknown> {
    // protocolVersion MUST be >= 2: buzz-acp only forwards systemPrompt in
    // session/new when the agent reports v2+ (pool.rs::session_new_system_prompt).
    return {
      protocolVersion: 2,
      agentCapabilities: {
        loadSession: false,
        promptCapabilities: {
          image: false,
          audio: false,
          embeddedContext: false,
        },
      },
      agentInfo: { name: "pi-acp", version: this.version },
      authMethods: [],
    };
  }

  private async sessionNew(
    p: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const cwd =
      typeof p.cwd === "string" && p.cwd.length > 0 ? p.cwd : process.cwd();
    const systemPrompt =
      typeof p.systemPrompt === "string" && p.systemPrompt.length > 0
        ? p.systemPrompt
        : undefined;

    // ACP mcpServers → pi-mcp-adapter config file (requires the
    // pi-mcp-adapter extension to be installed so pi knows --mcp-config).
    let mcpConfigPath: string | undefined;
    const mcpConfig = mcpConfigFromAcp(p.mcpServers);
    if (mcpConfig) {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-acp-"));
      this.tmpDirs.push(dir);
      mcpConfigPath = path.join(dir, "mcp-config.json");
      fs.writeFileSync(mcpConfigPath, JSON.stringify(mcpConfig, null, 2));
      log.info(`wrote mcp config for ${Object.keys((mcpConfig.mcpServers as object) ?? {}).length} server(s) → ${mcpConfigPath}`);
    }

    const args = buildPiArgs(this.cfg, systemPrompt, mcpConfigPath);
    const pi = new PiProcess(this.cfg.piBin, args, cwd);
    try {
      await pi.spawn();
      // Readiness probe: get_state proves the rpc loop is up and gives us
      // pi's own session id for traceability.
      const state = await pi.request(
        { type: "get_state" },
        SESSION_READY_TIMEOUT_MS,
      );
      const stateData =
        state.success && state.data
          ? (state.data as Record<string, unknown>)
          : {};
      const piSessionId =
        typeof stateData.sessionId === "string"
          ? stateData.sessionId
          : randomUUID();

      const sessionId = `pi-${piSessionId}`;
      const session = new Session(sessionId, pi, (update) =>
        this.notify("session/update", { sessionId, update }),
      );
      this.sessions.set(sessionId, session);

      // Advertise pi's model catalog (unstable ACP `models` state) so
      // buzz-acp's resolve_model_switch_method can match its configured
      // model and apply it via session/set_model. Best-effort: a failure
      // here must not block session creation.
      const models = await this.modelState(session, stateData);
      log.info(`session ${sessionId} ready (cwd=${cwd})`);
      return models ? { sessionId, models } : { sessionId };
    } catch (e) {
      await pi.shutdown().catch(() => {});
      throw new RpcError(
        INTERNAL_ERROR,
        `failed to start pi: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  }

  private async sessionPrompt(
    p: Record<string, unknown>,
  ): Promise<{ stopReason: string }> {
    const session = this.getSession(p);
    const text = extractPromptText(p.prompt);
    return session.prompt(text);
  }

  /**
   * Build the session/new `models` object:
   * `{ currentModelId, availableModels: [{ modelId, name }] }` with ACP model
   * ids in pi's canonical `provider/id` form (same shape buzz stores in its
   * per-agent `model` field).
   */
  private async modelState(
    session: Session,
    stateData: Record<string, unknown>,
  ): Promise<Record<string, unknown> | undefined> {
    try {
      const available = await session.availableModels();
      const availableModels = available
        .filter((m) => typeof m.id === "string" && typeof m.provider === "string")
        .map((m) => ({
          modelId: `${m.provider}/${m.id}`,
          name: m.name ?? m.id,
        }));
      if (availableModels.length === 0) return undefined;

      const current = stateData.model as PiModel | undefined;
      const currentModelId =
        current && typeof current.provider === "string" && typeof current.id === "string"
          ? `${current.provider}/${current.id}`
          : undefined;
      return currentModelId
        ? { currentModelId, availableModels }
        : { availableModels };
    } catch (e) {
      log.warn(
        `failed to fetch pi model catalog — session continues without model switching: ${e instanceof Error ? e.message : String(e)}`,
      );
      return undefined;
    }
  }

  private getSession(p: Record<string, unknown>): Session {
    const sessionId = p.sessionId;
    if (typeof sessionId !== "string") {
      throw new RpcError(INVALID_PARAMS, "missing sessionId");
    }
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw new RpcError(INVALID_PARAMS, `unknown sessionId: ${sessionId}`);
    }
    return session;
  }

  /** Kill all pi children and clean up temp files. Idempotent. */
  async shutdown(): Promise<void> {
    if (this.shuttingDown) return;
    this.shuttingDown = true;
    const sessions = [...this.sessions.values()];
    this.sessions.clear();
    if (sessions.length > 0) {
      log.info(`shutting down ${sessions.length} session(s)`);
    }
    await Promise.allSettled(sessions.map((s) => s.close()));
    for (const dir of this.tmpDirs.splice(0)) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // best-effort
      }
    }
  }
}
