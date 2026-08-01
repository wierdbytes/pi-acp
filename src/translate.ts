/**
 * Translation between the ACP wire (buzz-acp) and pi's rpc protocol.
 *
 * ACP shapes verified against crates/buzz-acp/src/acp.rs
 * (build_prompt_params, handle_session_update) — see plan §3/§5.
 * pi shapes verified against @earendil-works/pi-coding-agent
 * dist/modes/rpc/rpc-types.d.ts and @earendil-works/pi-agent-core types.
 */

// ---------------------------------------------------------------------------
// ACP → pi: prompt text extraction
// ---------------------------------------------------------------------------

/**
 * Join ACP prompt content blocks into a single pi prompt message.
 * buzz-acp only ever sends `{type:"text", text}` blocks (build_prompt_params),
 * but be tolerant: pick up `.text` from any block that has it.
 */
export function extractPromptText(prompt: unknown): string {
  if (!Array.isArray(prompt)) return "";
  const parts: string[] = [];
  for (const block of prompt) {
    if (block && typeof block === "object") {
      const text = (block as Record<string, unknown>).text;
      if (typeof text === "string" && text.length > 0) parts.push(text);
    }
  }
  return parts.join("\n\n");
}

// ---------------------------------------------------------------------------
// pi → ACP: session/update payloads
// ---------------------------------------------------------------------------

/** ACP tool-call kinds (cosmetic — buzz-acp only logs them). */
const TOOL_KIND_MAP: Record<string, string> = {
  bash: "execute",
  read: "read",
  ls: "read",
  edit: "edit",
  write: "edit",
  grep: "search",
  find: "search",
  glob: "search",
  fetch: "fetch",
  web_fetch: "fetch",
  web_search: "fetch",
};

export function toolKind(toolName: string): string {
  return TOOL_KIND_MAP[toolName.toLowerCase()] ?? "other";
}

/** Short human-readable preview of tool args for the tool_call title. */
export function toolTitle(toolName: string, args: unknown): string {
  let preview: string | undefined;
  if (args && typeof args === "object") {
    const a = args as Record<string, unknown>;
    const candidate = a.command ?? a.path ?? a.pattern ?? a.url ?? a.file_path;
    if (typeof candidate === "string") preview = candidate;
  }
  if (!preview) return toolName;
  const flat = preview.replace(/\s+/g, " ").trim();
  return `${toolName}: ${flat.length > 120 ? flat.slice(0, 117) + "…" : flat}`;
}

export function agentMessageChunk(text: string): Record<string, unknown> {
  return {
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text },
  };
}

export function agentThoughtChunk(text: string): Record<string, unknown> {
  return {
    sessionUpdate: "agent_thought_chunk",
    content: { type: "text", text },
  };
}

/**
 * Normalize pi's `args: any` into the non-array JSON object ACP consumers
 * expect in `rawInput`.
 *
 * Buzz Desktop reads tool arguments via `extractToolArgs`
 * (desktop/src/features/agents/ui/agentSessionTranscriptHelpers.ts) which
 * checks `args | arguments | input | rawInput` and **ignores anything that is
 * not a plain object** — an array or a scalar silently degrades to `{}` and the
 * detail pane falls back to "Waiting for tool details.". Wrap those shapes
 * rather than dropping them.
 */
function rawInputFrom(args: unknown): Record<string, unknown> {
  if (args && typeof args === "object" && !Array.isArray(args)) {
    return args as Record<string, unknown>;
  }
  if (args === undefined || args === null) return {};
  return { value: args };
}

/**
 * Flatten a pi `AgentToolResult` into display text.
 *
 * pi's `tool_execution_end.result` is `AgentToolResult<T>` — `{ content:
 * (TextContent | ImageContent)[], details: T }` (@earendil-works/pi-agent-core
 * types.d.ts). Only the text blocks carry anything a transcript can show;
 * image blocks are named, not inlined. Strings and other shapes are tolerated
 * so a tool with a non-standard result still surfaces something.
 */
export function toolResultText(result: unknown): string {
  if (typeof result === "string") return result;
  if (!result || typeof result !== "object") return "";

  const content = (result as { content?: unknown }).content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const block of content) {
      if (!block || typeof block !== "object") continue;
      const b = block as { type?: string; text?: string };
      if (typeof b.text === "string" && b.text.length > 0) parts.push(b.text);
      else if (b.type === "image") parts.push("[image]");
    }
    if (parts.length > 0) return parts.join("\n");
  }

  try {
    return JSON.stringify(result, null, 2);
  } catch {
    return String(result);
  }
}

export function toolCallStart(
  toolCallId: string,
  toolName: string,
  args: unknown,
): Record<string, unknown> {
  return {
    sessionUpdate: "tool_call",
    toolCallId,
    title: toolTitle(toolName, args),
    kind: toolKind(toolName),
    status: "pending",
    // Without `rawInput` the client has no arguments to render. Buzz's own
    // agent sends the same field (crates/buzz-agent/src/agent.rs::emit_pending).
    rawInput: rawInputFrom(args),
  };
}

export function toolCallUpdate(
  toolCallId: string,
  status: "in_progress" | "completed" | "failed",
): Record<string, unknown> {
  return { sessionUpdate: "tool_call_update", toolCallId, status };
}

/**
 * Terminal `tool_call_update`, carrying the tool's output.
 *
 * A status-only terminal update leaves the client with a tool row it can never
 * fill in. `content` is the ACP-standard carrier; `rawOutput` is the structured
 * fallback consumers read when `content` is absent. Buzz's own agent emits both
 * (crates/buzz-agent/src/agent.rs::emit_completed / emit_failed).
 */
export function toolCallEnd(
  toolCallId: string,
  isError: boolean,
  result: unknown,
): Record<string, unknown> {
  const text = toolResultText(result);
  const update: Record<string, unknown> = {
    sessionUpdate: "tool_call_update",
    toolCallId,
    status: isError ? "failed" : "completed",
    rawOutput: { isError, ...(text ? { text } : {}) },
  };
  if (text) {
    update.content = [{ type: "content", content: { type: "text", text } }];
  }
  return update;
}

/**
 * `session_info_update` carrying `_meta.goose.activeRunId` — buzz-acp reads
 * this (acp.rs::handle_session_update) to enable the non-cancelling
 * `_goose/unstable/session/steer` path. Emit with a run id at turn start and
 * with null once the turn settles.
 */
export function sessionInfoUpdate(
  activeRunId: string | null,
): Record<string, unknown> {
  return {
    sessionUpdate: "session_info_update",
    _meta: { goose: { activeRunId } },
  };
}

// ---------------------------------------------------------------------------
// pi assistantMessageEvent → chunk
// ---------------------------------------------------------------------------

/**
 * Split a pi `message_update` event into an ACP chunk update, or undefined
 * for events that don't map (tool-call deltas, start/end markers).
 *
 * assistantMessageEvent union (pi-ai types.d.ts): text_delta / thinking_delta
 * carry `.delta`; everything else is structural.
 */
export function chunkFromMessageUpdate(
  assistantMessageEvent: unknown,
): Record<string, unknown> | undefined {
  if (!assistantMessageEvent || typeof assistantMessageEvent !== "object") {
    return undefined;
  }
  const ev = assistantMessageEvent as { type?: string; delta?: string };
  if (typeof ev.delta !== "string" || ev.delta.length === 0) return undefined;
  if (ev.type === "text_delta") return agentMessageChunk(ev.delta);
  if (ev.type === "thinking_delta") return agentThoughtChunk(ev.delta);
  return undefined;
}

// ---------------------------------------------------------------------------
// ACP mcpServers → pi --mcp-config file content
// ---------------------------------------------------------------------------

interface AcpMcpServer {
  name?: string;
  command?: string;
  args?: string[];
  env?: Array<{ name?: string; value?: string }>;
}

/**
 * Convert ACP `session/new.mcpServers` (stdio variant, env as [{name,value}])
 * into pi-mcp-adapter config file JSON ({mcpServers: {name: {command, args,
 * env: {k:v}}}}).
 * Returns undefined when there is nothing to configure.
 */
export function mcpConfigFromAcp(
  mcpServers: unknown,
): Record<string, unknown> | undefined {
  if (!Array.isArray(mcpServers) || mcpServers.length === 0) return undefined;
  const servers: Record<string, unknown> = {};
  let count = 0;
  for (const raw of mcpServers as AcpMcpServer[]) {
    if (!raw || typeof raw !== "object") continue;
    const name = typeof raw.name === "string" && raw.name ? raw.name : undefined;
    const command = typeof raw.command === "string" ? raw.command : undefined;
    if (!name || !command) continue;
    const env: Record<string, string> = {};
    for (const entry of raw.env ?? []) {
      if (entry && typeof entry.name === "string") {
        env[entry.name] = typeof entry.value === "string" ? entry.value : "";
      }
    }
    servers[name] = {
      command,
      args: Array.isArray(raw.args) ? raw.args : [],
      ...(Object.keys(env).length > 0 ? { env } : {}),
    };
    count++;
  }
  if (count === 0) return undefined;
  return { mcpServers: servers };
}
