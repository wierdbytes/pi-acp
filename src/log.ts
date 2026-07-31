/**
 * Logging for pi-acp.
 *
 * stdout is reserved for the ACP wire (NDJSON) — ALL diagnostics go to stderr
 * (which buzz-acp inherits, so logs show up in the harness terminal) and,
 * optionally, to a log file (PI_ACP_LOG_FILE / --log-file).
 */
import * as fs from "node:fs";

let logFilePath: string | undefined;
let debugEnabled = false;

export function configureLog(opts: { file?: string; debug?: boolean }): void {
  logFilePath = opts.file;
  debugEnabled = opts.debug ?? false;
}

function write(level: string, msg: string): void {
  const line = `[pi-acp ${new Date().toISOString()} ${level}] ${msg}`;
  process.stderr.write(line + "\n");
  if (logFilePath) {
    try {
      fs.appendFileSync(logFilePath, line + "\n");
    } catch {
      // best-effort
    }
  }
}

export function info(msg: string): void {
  write("info", msg);
}

export function warn(msg: string): void {
  write("warn", msg);
}

export function error(msg: string): void {
  write("error", msg);
}

/** Wire-level / verbose logging. Enabled via PI_ACP_DEBUG=1 or --debug. */
export function debug(msg: string): void {
  if (debugEnabled || logFilePath) write("debug", msg);
}
