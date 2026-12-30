import assert from "node:assert/strict"
import { test } from "node:test"
import { SessionManager } from "../src/sessions.ts"

const CONFIG = {
  autoCapture: true,
  autoRecall: false,
  fileContext: false,
  startTimeoutMs: 1_000,
  recallTimeoutMs: 1_000,
  captureTimeoutMs: 1_000,
  compactTimeoutMs: 1_000,
  syncTimeoutMs: 1_000,
} as any

function createHarness(stopAcknowledgements: boolean[]) {
  let stopCount = 0
  let syncCount = 0
  const logs: string[] = []

  const bridge = {
    async hook(script: string, _payload: any, _sessionID: string, _timeout: number, args: string[] = []) {
      if (script === "store-to-session.py" && args.includes("--stop")) {
        const stopStored = stopAcknowledgements[stopCount] ?? false
        stopCount += 1
        return {
          code: 0,
          stdout: JSON.stringify({ cognee: { stopStored } }),
          stderr: "",
          timedOut: false,
        }
      }

      if (script === "sync-session-to-graph.py") syncCount += 1
      return { code: 0, stdout: "", stderr: "", timedOut: false }
    },
    log(message: string) {
      logs.push(message)
    },
  }

  const context = {
    location: { directory: "C:/Projects/AI/OpenCodeCognee" },
    session: {
      context: async () => [
        { type: "assistant", content: [{ type: "text", text: "assistant answer" }] },
      ],
    },
  }

  const manager = new SessionManager(context as any, bridge as any, CONFIG)

  async function completeTurn(sessionID: string, turn: number) {
    manager.onPrompt({
      sessionID,
      messageID: `turn-${turn}`,
      prompt: { text: `prompt ${turn}` },
    })
    await manager.onIdle(sessionID)
  }

  return {
    manager,
    completeTurn,
    get stopCount() {
      return stopCount
    },
    get syncCount() {
      return syncCount
    },
    logs,
  }
}

test("a later successful Stop-save does not erase an earlier unacknowledged Stop-save", async () => {
  const sessionID = "stop-history-failed-then-success"
  const harness = createHarness([false, true])

  await harness.completeTurn(sessionID, 1)
  assert.equal(harness.stopCount, 1)
  assert.equal(harness.syncCount, 0)

  await harness.completeTurn(sessionID, 2)
  assert.equal(harness.stopCount, 2)

  await harness.manager.onDeleted(sessionID)
  assert.equal(
    harness.syncCount,
    0,
    "SessionEnd must remain fail-closed because turn 1 Stop-save was never acknowledged",
  )
  assert.ok(
    harness.logs.some((message) => message.includes("unconfirmed Stop save")),
    "the finalization log should explain that an earlier Stop save remains unconfirmed",
  )
})

test("SessionEnd sync still runs once when every Stop-save is acknowledged", async () => {
  const sessionID = "stop-history-all-success"
  const harness = createHarness([true, true])

  await harness.completeTurn(sessionID, 1)
  await harness.completeTurn(sessionID, 2)
  assert.equal(harness.stopCount, 2)

  await harness.manager.onDeleted(sessionID)
  assert.equal(harness.syncCount, 1)
})
