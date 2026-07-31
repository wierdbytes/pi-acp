#!/usr/bin/env node
/**
 * Smoke driver for pi-acp. Plays the buzz-acp role over stdio.
 *
 * Usage:
 *   node scripts/smoke.mjs init     # milestone 1: initialize + authenticate
 *   node scripts/smoke.mjs session  # milestone 2: + session/new (spawns real pi)
 *   node scripts/smoke.mjs prompt   # milestones 3-4: + session/prompt (1 LLM call)
 *   node scripts/smoke.mjs cancel   # milestone 5: prompt then session/cancel
 *   node scripts/smoke.mjs model    # models catalog + session/set_model (no LLM call)
 */
import { spawn } from "node:child_process";
import * as readline from "node:readline";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const mode = process.argv[2] ?? "init";
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

const child = spawn(process.execPath, [path.join(root, "dist", "index.js"), "acp"], {
  stdio: ["pipe", "pipe", "inherit"],
  env: process.env,
});

const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
const pending = new Map();
let nextId = 0;
let updates = 0;

rl.on("line", (line) => {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    console.error(`[smoke] non-JSON on stdout: ${line}`);
    process.exitCode = 1;
    return;
  }
  if (msg.method === "session/update") {
    updates++;
    const u = msg.params?.update ?? {};
    const brief =
      u.sessionUpdate === "agent_message_chunk" || u.sessionUpdate === "agent_thought_chunk"
        ? JSON.stringify(u.content?.text ?? "")
        : JSON.stringify(u);
    console.error(`[smoke] update: ${u.sessionUpdate} ${brief.slice(0, 120)}`);
    return;
  }
  if (msg.id !== undefined && pending.has(msg.id)) {
    const { resolve, reject } = pending.get(msg.id);
    pending.delete(msg.id);
    if (msg.error) reject(new Error(`rpc error: ${JSON.stringify(msg.error)}`));
    else resolve(msg.result);
  }
});

function request(method, params, timeoutMs = 120_000) {
  const id = nextId++;
  const line = JSON.stringify({ jsonrpc: "2.0", id, method, params });
  console.error(`[smoke] → ${method}`);
  child.stdin.write(line + "\n");
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`${method} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    pending.set(id, {
      resolve: (v) => {
        clearTimeout(t);
        resolve(v);
      },
      reject: (e) => {
        clearTimeout(t);
        reject(e);
      },
    });
  });
}

function notifyRpc(method, params) {
  console.error(`[smoke] → ${method} (notification)`);
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
}

function assert(cond, msg) {
  if (!cond) {
    console.error(`[smoke] FAIL: ${msg}`);
    child.kill("SIGTERM");
    process.exit(1);
  }
}

try {
  const init = await request("initialize", {
    protocolVersion: 2,
    clientCapabilities: {},
    clientInfo: { name: "smoke", version: "0" },
  });
  console.error(`[smoke] initialize → ${JSON.stringify(init)}`);
  assert(init.protocolVersion === 2, "protocolVersion must be 2");
  assert(init.agentInfo?.name === "pi-acp", "agentInfo.name must be pi-acp");

  await request("authenticate", { methodId: "none" });
  console.error("[smoke] authenticate → ok");

  if (mode !== "init") {
    const cwd = process.env.SMOKE_CWD ?? process.cwd();
    const session = await request("session/new", {
      cwd,
      mcpServers: [],
      systemPrompt: "You are a smoke-test agent. Keep every reply under 10 words.",
    });
    console.error(`[smoke] session/new → ${JSON.stringify(session)}`);
    assert(typeof session.sessionId === "string" && session.sessionId.length > 0, "sessionId required");

    if (mode === "prompt") {
      const res = await request("session/prompt", {
        sessionId: session.sessionId,
        prompt: [{ type: "text", text: "Reply with exactly: OK" }],
      });
      console.error(`[smoke] session/prompt → ${JSON.stringify(res)}`);
      assert(res.stopReason === "end_turn", `expected end_turn, got ${res.stopReason}`);
      assert(updates > 0, "expected at least one session/update");
    }

    if (mode === "model") {
      const models = session.models;
      assert(models && Array.isArray(models.availableModels), "session/new must advertise models.availableModels");
      assert(models.availableModels.length > 0, "availableModels must be non-empty");
      assert(
        models.availableModels.every((m) => typeof m.modelId === "string" && m.modelId.includes("/")),
        "every modelId must be provider/id",
      );
      console.error(`[smoke] currentModelId=${models.currentModelId} available=${models.availableModels.length}`);

      // Switch to a model that differs from the current one.
      const target =
        models.availableModels.find((m) => m.modelId !== models.currentModelId) ??
        models.availableModels[0];
      const switched = await request("session/set_model", {
        sessionId: session.sessionId,
        modelId: target.modelId,
      });
      console.error(`[smoke] session/set_model(${target.modelId}) → ${JSON.stringify(switched)}`);
      assert(switched.modelId === target.modelId, "set_model must echo the applied modelId");

      // Unknown model must be rejected with a JSON-RPC error.
      let rejected = false;
      try {
        await request("session/set_model", {
          sessionId: session.sessionId,
          modelId: "no-such-provider/no-such-model",
        });
      } catch {
        rejected = true;
      }
      assert(rejected, "set_model with unknown model must fail");
    }

    if (mode === "cancel") {
      const promptP = request("session/prompt", {
        sessionId: session.sessionId,
        prompt: [
          {
            type: "text",
            text: "Run `sleep 60` with your bash tool, then say done.",
          },
        ],
      });
      // Give the turn time to start, then cancel.
      await new Promise((r) => setTimeout(r, 8_000));
      notifyRpc("session/cancel", { sessionId: session.sessionId });
      const res = await promptP;
      console.error(`[smoke] session/prompt (cancelled) → ${JSON.stringify(res)}`);
      assert(res.stopReason === "cancelled", `expected cancelled, got ${res.stopReason}`);
    }
  }

  console.error(`[smoke] PASS (${mode}, ${updates} update(s))`);
  child.stdin.end(); // pi-acp should shut down cleanly on EOF
  const code = await new Promise((r) => child.on("exit", r));
  assert(code === 0, `pi-acp exit code ${code}, expected 0`);
  process.exit(0);
} catch (e) {
  console.error(`[smoke] FAIL: ${e.message}`);
  child.kill("SIGTERM");
  process.exit(1);
}
