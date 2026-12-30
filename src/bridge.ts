import { spawn } from "node:child_process"
import { appendFileSync, mkdirSync, renameSync, statSync } from "node:fs"
import { dirname, join } from "node:path"
import type { CogneeConfig } from "./config"

export interface RunResult {
  code: number | null
  stdout: string
  stderr: string
  timedOut: boolean
}

const MAX_OUTPUT = 1_000_000
const MAX_LOG_BYTES = 1_000_000

/** Extract ``hookSpecificOutput.additionalContext`` from a hook's stdout. */
export function extractAdditionalContext(stdout: string): string {
  const text = stdout.trim()
  if (!text) return ""
  try {
    const parsed = JSON.parse(text)
    const hso = parsed?.hookSpecificOutput
    const context = hso?.additionalContext
    return typeof context === "string" ? context.trim() : ""
  } catch {
    return ""
  }
}

/** Extract ``hookSpecificOutput.systemMessage`` from a hook's stdout. */
export function extractSystemMessage(stdout: string): string {
  const text = stdout.trim()
  if (!text) return ""
  try {
    const parsed = JSON.parse(text)
    const message = parsed?.hookSpecificOutput?.systemMessage ?? parsed?.systemMessage
    return typeof message === "string" ? message.trim() : ""
  } catch {
    return ""
  }
}

/** Extract the explicit Stop-save acknowledgement emitted by the OpenCode hook. */
export function extractStopStored(stdout: string): boolean | undefined {
  const text = stdout.trim()
  if (!text) return undefined
  try {
    const value = JSON.parse(text)?.cognee?.stopStored
    return typeof value === "boolean" ? value : undefined
  } catch {
    return undefined
  }
}

/**
 * Runs the existing Claude/Codex hook scripts unchanged, feeding them the
 * payload shape they already understand.
 */
export class Bridge {
  constructor(readonly config: CogneeConfig) {}

  envFor(sessionID: string): Record<string, string | undefined> {
    const env: Record<string, string | undefined> = {
      ...process.env,
      COGNEE_SESSION_KEY: sessionID,
      COGNEE_SESSION_PREFIX: "opencode",
      COGNEE_HOST_RUNTIME: "opencode",
      COGNEE_AGENT_NAME: "opencode-agent",
      COGNEE_BASE_URL: this.config.baseUrl,
      COGNEE_AUTO_CAPTURE: this.config.autoCapture ? "1" : "0",
      ...(this.config.localApiUrl
        ? {
            COGNEE_LOCAL_API_URL: this.config.localApiUrl,
            COGNEE_BACKEND: "local",
            COGNEE_CLAUDE_BACKEND: "local",
          }
        : {}),
      // The hooks' update check compares against the Claude Code marketplace
      // release, which says nothing about this plugin.
      COGNEE_UPDATE_CHECK: process.env.COGNEE_UPDATE_CHECK ?? "off",
    }
    if (this.config.apiKey) env.COGNEE_API_KEY = this.config.apiKey
    if (this.config.dataset) env.COGNEE_PLUGIN_DATASET = this.config.dataset
    return env
  }

  hook(
    script: string,
    payload: Record<string, unknown>,
    sessionID: string,
    timeoutMs: number,
    args: string[] = [],
  ): Promise<RunResult> {
    const root = this.config.pluginRoot
    return this.exec(
      this.config.python,
      [join(root, "hooks", "hook_runner.py"), join(root, "hooks", script), ...args],
      JSON.stringify(payload),
      sessionID,
      timeoutMs,
    )
  }

  script(
    script: string,
    args: string[],
    sessionID: string,
    timeoutMs: number,
    stdin = "",
  ): Promise<RunResult> {
    return this.exec(
      this.config.python,
      [join(this.config.pluginRoot, "hooks", script), ...args],
      stdin,
      sessionID,
      timeoutMs,
    )
  }

  private exec(
    command: string,
    args: string[],
    stdin: string,
    sessionID: string,
    timeoutMs: number,
  ): Promise<RunResult> {
    return new Promise((resolve) => {
      let stdout = ""
      let stderr = ""
      let timedOut = false
      let child
      try {
        child = spawn(command, args, {
          cwd: process.cwd(),
          env: this.envFor(sessionID),
          stdio: ["pipe", "pipe", "pipe"],
          windowsHide: true,
        })
      } catch (error) {
        resolve({ code: null, stdout, stderr: String(error), timedOut: false })
        return
      }
      const timer = setTimeout(() => {
        timedOut = true
        try {
          child.kill("SIGKILL")
        } catch {
          /* already gone */
        }
      }, timeoutMs)
      child.stdout.on("data", (chunk: Buffer) => {
        if (stdout.length < MAX_OUTPUT) stdout += chunk.toString("utf8")
      })
      child.stderr.on("data", (chunk: Buffer) => {
        if (stderr.length < MAX_OUTPUT) stderr += chunk.toString("utf8")
      })
      child.on("error", (error) => {
        stderr += String(error)
      })
      child.on("close", (code) => {
        clearTimeout(timer)
        if (timedOut) this.log(`timeout after ${timeoutMs}ms: ${command} ${args[0] ?? ""}`)
        resolve({ code, stdout, stderr, timedOut })
      })
      try {
        child.stdin.end(stdin)
      } catch {
        /* child already exited */
      }
    })
  }

  log(message: string): void {
    try {
      const path = this.config.logPath
      mkdirSync(dirname(path), { recursive: true })
      try {
        if (statSync(path).size > MAX_LOG_BYTES) renameSync(path, `${path}.1`)
      } catch {
        /* no log yet */
      }
      appendFileSync(path, `${new Date().toISOString()} ${message}\n`)
    } catch {
      /* logging must never break a hook */
    }
  }
}
