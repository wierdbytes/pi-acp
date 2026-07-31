/**
 * Configuration resolution for pi-acp.
 *
 * Everything is settable via CLI flags or PI_ACP_* env vars. BUZZ_* env vars
 * (BUZZ_PRIVATE_KEY, BUZZ_RELAY_URL, BUZZ_AUTH_TAG) are NOT read here — the
 * pi child inherits the full process environment, which is how the `buzz`
 * CLI run by pi's bash tool picks them up (plan §7).
 */

export interface PiAcpConfig {
  /** pi binary to spawn. Default: "pi" (resolved via PATH). */
  piBin: string;
  /** `--skill <path>` entries forwarded to pi (e.g. buzz's sprout-cli skill). */
  skills: string[];
  /** Raw extra args appended to the pi command line. */
  piArgs: string[];
  /** Optional `--model <value>` for pi. */
  model?: string;
  /** Optional `--thinking <level>` for pi. */
  thinking?: string;
  /** Optional debug log file. */
  logFile?: string;
  /** Verbose wire logging to stderr. */
  debug: boolean;
}

function splitList(value: string | undefined): string[] {
  if (!value) return [];
  return value
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

export const USAGE = `pi-acp — ACP adapter for the pi coding agent

Usage: pi-acp [acp] [options]

The leading "acp" positional is accepted and ignored (buzz-acp passes it by
default via BUZZ_ACP_AGENT_ARGS).

Options:
  --pi-bin <path>     pi binary to spawn (env: PI_ACP_PI_BIN, default: pi)
  --skill <path>      forward --skill to pi; repeatable (env: PI_ACP_SKILLS, comma-sep)
  --pi-arg <arg>      extra raw arg for pi; repeatable (env: PI_ACP_PI_ARGS, comma-sep)
  --model <value>     forward --model to pi (env: PI_ACP_MODEL)
  --thinking <level>  forward --thinking to pi (env: PI_ACP_THINKING)
  --log-file <path>   append debug log to file (env: PI_ACP_LOG_FILE)
  --debug             verbose wire logging on stderr (env: PI_ACP_DEBUG=1)
  --version           print version and exit
  --help              show this help

The pi child inherits the environment, so BUZZ_PRIVATE_KEY / BUZZ_RELAY_URL /
BUZZ_AUTH_TAG set by buzz-acp reach the \`buzz\` CLI automatically. Make sure
\`buzz\` is on PATH.`;

/**
 * Parse argv (after node + script) + env into a config.
 * Throws Error with a user-facing message on bad flags.
 */
export function resolveConfig(
  argv: string[],
  env: NodeJS.ProcessEnv,
): PiAcpConfig | "help" | "version" {
  const cfg: PiAcpConfig = {
    piBin: env.PI_ACP_PI_BIN || "pi",
    skills: splitList(env.PI_ACP_SKILLS),
    piArgs: splitList(env.PI_ACP_PI_ARGS),
    model: env.PI_ACP_MODEL || undefined,
    thinking: env.PI_ACP_THINKING || undefined,
    logFile: env.PI_ACP_LOG_FILE || undefined,
    debug: env.PI_ACP_DEBUG === "1" || env.PI_ACP_DEBUG === "true",
  };

  const takeValue = (flag: string, i: number): string => {
    const v = argv[i + 1];
    if (v === undefined) throw new Error(`${flag} requires a value`);
    return v;
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    switch (arg) {
      case "acp":
        // positional subcommand from BUZZ_ACP_AGENT_ARGS default — ignore
        break;
      case "--pi-bin":
        cfg.piBin = takeValue(arg, i++);
        break;
      case "--skill":
        cfg.skills.push(takeValue(arg, i++));
        break;
      case "--pi-arg":
        cfg.piArgs.push(takeValue(arg, i++));
        break;
      case "--model":
        cfg.model = takeValue(arg, i++);
        break;
      case "--thinking":
        cfg.thinking = takeValue(arg, i++);
        break;
      case "--log-file":
        cfg.logFile = takeValue(arg, i++);
        break;
      case "--debug":
        cfg.debug = true;
        break;
      case "--help":
      case "-h":
        return "help";
      case "--version":
      case "-v":
        return "version";
      default:
        throw new Error(`unknown argument: ${arg} (see pi-acp --help)`);
    }
  }
  return cfg;
}

/**
 * Build the pi command line for one ACP session.
 *
 * @param systemPrompt  ACP session/new.systemPrompt → --append-system-prompt
 * @param mcpConfigPath optional path to a generated mcp config file
 */
export function buildPiArgs(
  cfg: PiAcpConfig,
  systemPrompt: string | undefined,
  mcpConfigPath: string | undefined,
): string[] {
  const args = ["--mode", "rpc"];
  if (cfg.model) args.push("--model", cfg.model);
  if (cfg.thinking) args.push("--thinking", cfg.thinking);
  for (const skill of cfg.skills) args.push("--skill", skill);
  if (systemPrompt) args.push("--append-system-prompt", systemPrompt);
  if (mcpConfigPath) args.push("--mcp-config", mcpConfigPath);
  args.push(...cfg.piArgs);
  return args;
}
