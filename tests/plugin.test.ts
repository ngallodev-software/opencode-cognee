import assert from "node:assert/strict"
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"

import { Bridge } from "../src/bridge"
import { resolveConfig } from "../src/config"
import { SessionManager } from "../src/sessions"

const envKeys = [
  "USERPROFILE",
  "HOME",
  "COGNEE_BASE_URL",
  "COGNEE_LOCAL_API_URL",
  "COGNEE_API_KEY",
  "COGNEE_BACKEND",
  "COGNEE_CLAUDE_BACKEND",
]

function withEnvironment(home, values, callback) {
  const previous = new Map(envKeys.map((key) => [key, process.env[key]]))
  for (const key of envKeys) delete process.env[key]
  process.env.USERPROFILE = home
  process.env.HOME = home
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  const restore = () => {
    for (const key of envKeys) {
      if (previous.get(key) === undefined) delete process.env[key]
      else process.env[key] = previous.get(key)
    }
  }
  try {
    const result = callback()
    if (result && typeof result.then === "function") return result.finally(restore)
    restore()
    return result
  } catch (error) {
    restore()
    throw error
  }
}

function makeHome(envText = "") {
  const home = mkdtempSync(join(tmpdir(), "opencode-cognee-test-"))
  mkdirSync(join(home, ".cognee"), { recursive: true })
  writeFileSync(join(home, ".cognee", ".env"), envText, "utf8")
  return home
}

test("localApiUrl option selects the local endpoint and is the base URL fallback", () => {
  const home = makeHome("COGNEE_LOCAL_API_URL=http://file.example:8011\n")
  try {
    withEnvironment(home, { COGNEE_LOCAL_API_URL: "http://env.example:8011" }, () => {
      const config = resolveConfig({ localApiUrl: "http://127.0.0.1:8002" }, "plugin")
      assert.equal(config.localApiUrl, "http://127.0.0.1:8002")
      assert.equal(config.baseUrl, "http://127.0.0.1:8002")
    })
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("COGNEE_LOCAL_API_URL environment value overrides the shared env file", () => {
  const home = makeHome("COGNEE_LOCAL_API_URL=http://file.example:8011\n")
  try {
    withEnvironment(home, { COGNEE_LOCAL_API_URL: "http://env.example:8002" }, () => {
      const config = resolveConfig(undefined, "plugin")
      assert.equal(config.localApiUrl, "http://env.example:8002")
      assert.equal(config.baseUrl, "http://env.example:8002")
    })
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("COGNEE_LOCAL_API_URL in the shared env file is used when no override exists", () => {
  const home = makeHome("COGNEE_LOCAL_API_URL=http://file.example:8002\n")
  try {
    withEnvironment(home, {}, () => {
      const config = resolveConfig(undefined, "plugin")
      assert.equal(config.localApiUrl, "http://file.example:8002")
      assert.equal(config.baseUrl, "http://file.example:8002")
    })
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("Bridge explicitly selects local mode and propagates the capture switch", () => {
  const home = makeHome()
  try {
    withEnvironment(home, { COGNEE_BACKEND: "cloud", COGNEE_CLAUDE_BACKEND: "cloud" }, () => {
      const config = resolveConfig(
        { localApiUrl: "http://127.0.0.1:8002", autoCapture: false },
        "plugin",
      )
      const env = new Bridge(config).envFor("session-123")
      assert.equal(env.COGNEE_LOCAL_API_URL, "http://127.0.0.1:8002")
      assert.equal(env.COGNEE_BACKEND, "local")
      assert.equal(env.COGNEE_CLAUDE_BACKEND, "local")
      assert.equal(env.COGNEE_AUTO_CAPTURE, "0")
    })
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("autoCapture=false suppresses prompt, tool, idle, compaction and session-end writes", async () => {
  const home = makeHome()
  const calls = []
  try {
    await withEnvironment(home, {}, async () => {
      const config = resolveConfig(
        { autoRecall: false, autoCapture: false, fileContext: false },
        "plugin",
      )
      const bridge = {
        hook: async (script) => {
          calls.push(script)
          return { code: 0, stdout: "", stderr: "", timedOut: false }
        },
        log: () => {},
      }
      const ctx = {
        location: { directory: "C:\\repo" },
        session: { context: async () => [] },
      }
      const manager = new SessionManager(ctx, bridge, config)
      manager.onPrompt({
        sessionID: "capture-disabled",
        messageID: "message-1",
        prompt: { text: "do not persist this" },
      })
      manager.onToolAfter({
        sessionID: "capture-disabled",
        tool: "bash",
        status: "completed",
        input: { command: "echo secret" },
        result: { content: [{ type: "text", text: "secret" }] },
      })
      manager.onCompaction({ sessionID: "capture-disabled", reason: "automatic" })
      await manager.onIdle("capture-disabled")
      await manager.onDeleted("capture-disabled")
      await new Promise((resolve) => setImmediate(resolve))
      assert.deepEqual(calls, ["session-start.py"])
    })
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("autoCapture=true retains prompt, tool, stop and session-end capture", async () => {
  const home = makeHome()
  const calls = []
  try {
    await withEnvironment(home, {}, async () => {
      const config = resolveConfig(
        { autoRecall: false, autoCapture: true, fileContext: false },
        "plugin",
      )
      const bridge = {
        hook: async (script, payload, sessionID, timeoutMs, args = []) => {
          calls.push(script)
          const stdout =
            script === "store-to-session.py" && args.includes("--stop")
              ? JSON.stringify({ cognee: { stopStored: true } })
              : ""
          return { code: 0, stdout, stderr: "", timedOut: false }
        },
        log: () => {},
      }
      const ctx = {
        location: { directory: "C:\\repo" },
        session: {
          context: async () => [
            { type: "assistant", content: [{ type: "text", text: "assistant answer" }] },
          ],
        },
      }
      const manager = new SessionManager(ctx, bridge, config)
      manager.onPrompt({
        sessionID: "capture-enabled",
        messageID: "message-2",
        prompt: { text: "persist this test turn" },
      })
      manager.onToolAfter({
        sessionID: "capture-enabled",
        messageID: "message-2",
        tool: "bash",
        status: "completed",
        input: { command: "echo test" },
        result: { content: [{ type: "text", text: "test output" }] },
      })
      await manager.onIdle("capture-enabled")
      await manager.onDeleted("capture-enabled")
      assert.ok(calls.includes("store-user-prompt.py"))
      assert.ok(calls.includes("store-to-session.py"))
      assert.ok(calls.includes("send-unit.py"))
      assert.ok(calls.includes("credits-refresh.py"))
      assert.ok(calls.includes("sync-session-to-graph.py"))
    })
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("session-end sync waits for the in-flight OpenCode Stop-save acknowledgement", async () => {
  const home = makeHome()
  const calls = []
  let releaseStop!: () => void
  let signalStopStarted!: () => void
  let stopFinished = false
  const stopStarted = new Promise<void>((resolve) => {
    signalStopStarted = resolve
  })
  try {
    await withEnvironment(home, {}, async () => {
      const config = resolveConfig(
        { autoRecall: false, autoCapture: true, fileContext: false },
        "plugin",
      )
      const bridge = {
        hook: async (script, payload, sessionID, timeoutMs, args = []) => {
          calls.push({ script, args })
          if (script === "store-to-session.py" && args.includes("--stop")) {
            signalStopStarted()
            await new Promise<void>((resolve) => {
              releaseStop = resolve
            })
            stopFinished = true
            return {
              code: 0,
              stdout: JSON.stringify({ cognee: { stopStored: true } }),
              stderr: "",
              timedOut: false,
            }
          }
          if (script === "sync-session-to-graph.py") {
            assert.equal(stopFinished, true, "SessionEnd sync must follow persisted Stop QA")
          }
          return { code: 0, stdout: "", stderr: "", timedOut: false }
        },
        log: () => {},
      }
      const ctx = {
        location: { directory: "C:\\repo" },
        session: {
          context: async () => [
            { type: "assistant", content: [{ type: "text", text: "final answer" }] },
          ],
        },
      }
      const manager = new SessionManager(ctx, bridge, config)
      manager.onPrompt({
        sessionID: "ordered-finalization",
        messageID: "message-final",
        prompt: { text: "save this turn" },
      })

      const idle = manager.onIdle("ordered-finalization")
      await stopStarted
      const deletion = manager.onDeleted("ordered-finalization")
      await new Promise((resolve) => setImmediate(resolve))
      assert.equal(
        calls.some((call) => call.script === "sync-session-to-graph.py"),
        false,
        "final sync must remain blocked while Stop storage is pending",
      )

      releaseStop()
      await Promise.all([idle, deletion])
      const stopIndex = calls.findIndex(
        (call) => call.script === "store-to-session.py" && call.args.includes("--stop"),
      )
      const syncIndex = calls.findIndex((call) => call.script === "sync-session-to-graph.py")
      assert.ok(stopIndex >= 0)
      assert.ok(syncIndex > stopIndex)
    })
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("session-end sync is skipped when the final Stop-save is not acknowledged", async () => {
  const home = makeHome()
  const calls = []
  try {
    await withEnvironment(home, {}, async () => {
      const config = resolveConfig(
        { autoRecall: false, autoCapture: true, fileContext: false },
        "plugin",
      )
      const bridge = {
        hook: async (script, payload, sessionID, timeoutMs, args = []) => {
          calls.push({ script, args })
          if (script === "store-to-session.py" && args.includes("--stop")) {
            return {
              code: 0,
              stdout: JSON.stringify({ cognee: { stopStored: false } }),
              stderr: "",
              timedOut: false,
            }
          }
          return { code: 0, stdout: "", stderr: "", timedOut: false }
        },
        log: () => {},
      }
      const ctx = {
        location: { directory: "C:\\repo" },
        session: {
          context: async () => [
            { type: "assistant", content: [{ type: "text", text: "final answer" }] },
          ],
        },
      }
      const manager = new SessionManager(ctx, bridge, config)
      manager.onPrompt({
        sessionID: "unconfirmed-finalization",
        messageID: "message-final",
        prompt: { text: "save this turn" },
      })
      await manager.onIdle("unconfirmed-finalization")
      await manager.onDeleted("unconfirmed-finalization")
      assert.equal(
        calls.some((call) => call.script === "sync-session-to-graph.py"),
        false,
        "final improve must not read a snapshot whose final QA write was not confirmed",
      )
    })
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})
