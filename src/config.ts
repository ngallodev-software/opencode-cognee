import { readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

export interface CogneeConfig {
  baseUrl: string
  localApiUrl: string
  apiKey: string
  dataset?: string
  python: string
  pluginRoot: string
  stateDir: string
  logPath: string
  autoRecall: boolean
  autoCapture: boolean
  fileContext: boolean
  startTimeoutMs: number
  recallTimeoutMs: number
  captureTimeoutMs: number
  compactTimeoutMs: number
  syncTimeoutMs: number
  toolTimeoutMs: number
}

/** Parse a shell-style env file (``export KEY=value`` lines). No expansion. */
export function parseEnvFile(text: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || line.startsWith("#")) continue
    const match = line.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$/)
    if (!match) continue
    let value = match[2].trim()
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1)
    }
    out[match[1]] = value
  }
  return out
}

/** The shared Cognee connection file; the same one the Claude/Codex hooks load. */
export function loadCogneeEnvFile(): Record<string, string> {
  try {
    return parseEnvFile(readFileSync(join(homedir(), ".cognee", ".env"), "utf8"))
  } catch {
    return {}
  }
}

export function resolveConfig(
  options: Record<string, unknown> | undefined,
  pluginRoot: string,
): CogneeConfig {
  const fileEnv = loadCogneeEnvFile()
  const opts = options ?? {}
  const str = (value: unknown): string =>
    typeof value === "string" && value.trim() ? value.trim() : ""
  const num = (value: unknown, fallback: number): number =>
    typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback
  const bool = (value: unknown, fallback: boolean): boolean =>
    typeof value === "boolean" ? value : fallback

  const localApiUrl =
    str(opts.localApiUrl) ||
    str(process.env.COGNEE_LOCAL_API_URL) ||
    str(fileEnv.COGNEE_LOCAL_API_URL)
  const baseUrl =
    str(opts.baseUrl) ||
    str(process.env.COGNEE_BASE_URL) ||
    str(fileEnv.COGNEE_BASE_URL) ||
    localApiUrl ||
    "http://localhost:8011"
  const apiKey =
    str(opts.apiKey) ||
    str(process.env.COGNEE_API_KEY) ||
    str(fileEnv.COGNEE_API_KEY)
  const dataset =
    str(opts.dataset) ||
    str(process.env.COGNEE_PLUGIN_DATASET) ||
    str(fileEnv.COGNEE_PLUGIN_DATASET) ||
    undefined
  const stateDir = join(homedir(), ".cognee-plugin", "opencode")

  return {
    baseUrl,
    localApiUrl,
    apiKey,
    dataset,
    python: str(opts.python) || "python3",
    pluginRoot,
    stateDir,
    logPath: join(stateDir, "opencode-plugin.log"),
    autoRecall: bool(opts.autoRecall, true),
    autoCapture: bool(opts.autoCapture, true),
    fileContext: bool(opts.fileContext, false),
    startTimeoutMs: num(opts.startTimeoutMs, 120_000),
    recallTimeoutMs: num(opts.recallTimeoutMs, 15_000),
    captureTimeoutMs: num(opts.captureTimeoutMs, 120_000),
    compactTimeoutMs: num(opts.compactTimeoutMs, 120_000),
    syncTimeoutMs: num(opts.syncTimeoutMs, 120_000),
    toolTimeoutMs: num(opts.toolTimeoutMs, 120_000),
  }
}
