import { extractAdditionalContext, extractStopStored, extractSystemMessage, type Bridge } from "./bridge"
import type { CogneeConfig } from "./config"

interface SessionState {
  id: string
  cwd: string
  started?: Promise<void>
  recallQueue: Promise<void>[]
  pendingContext: string[]
  captureChain: Promise<unknown>
  idlePromise?: Promise<void>
  deletePromise?: Promise<void>
  needsStopSave: boolean
  hasUnconfirmedStopSave: boolean
  active: boolean
  ending: boolean
  ended: boolean
}

const TOOL_NAMES: Record<string, string> = {
  bash: "Bash",
  read: "Read",
  write: "Write",
  edit: "Edit",
  patch: "Edit",
  grep: "Grep",
  glob: "Glob",
  list: "LS",
  task: "Agent",
  webfetch: "WebFetch",
  websearch: "WebSearch",
  todowrite: "TodoWrite",
  todoread: "TodoRead",
  skill: "Skill",
}

function mapToolName(name: string): string {
  return TOOL_NAMES[name] ?? name.charAt(0).toUpperCase() + name.slice(1)
}

function clip(value: string, limit = 20_000): string {
  return value.length > limit ? `${value.slice(0, limit)}\n…[truncated ${value.length - limit} chars]` : value
}

function contentText(content: unknown): string {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  const parts: string[] = []
  for (const part of content) {
    if (!part || typeof part !== "object") continue
    const record = part as Record<string, unknown>
    if (record.type === "text" && typeof record.text === "string") parts.push(record.text)
    else if (record.type === "file" && typeof record.uri === "string") parts.push(`[file ${record.uri}]`)
  }
  return parts.join("\n")
}

/**
 * Maps OpenCode's V2 lifecycle onto the Claude/Codex hook pipeline that already
 * lives in this plugin's hooks/ directory.
 */
export class SessionManager {
  private readonly states = new Map<string, SessionState>()

  constructor(
    private readonly ctx: any,
    private readonly bridge: Bridge,
    private readonly config: CogneeConfig,
  ) {}

  private state(id: string): SessionState {
    let state = this.states.get(id)
    if (!state) {
      state = {
        id,
        cwd: this.ctx.location.directory,
        recallQueue: [],
        pendingContext: [],
        captureChain: Promise.resolve(),
        needsStopSave: false,
        hasUnconfirmedStopSave: false,
        active: false,
        ending: false,
        ended: false,
      }
      this.states.set(id, state)
    }
    return state
  }

  private payload(state: SessionState, extra: Record<string, unknown>): Record<string, unknown> {
    return { session_id: state.id, cwd: state.cwd, ...extra }
  }

  private queueContext(state: SessionState, stdout: string): void {
    const context = extractAdditionalContext(stdout)
    if (context) state.pendingContext.push(context)
    const message = extractSystemMessage(stdout)
    if (message) this.bridge.log(`system message (${state.id}): ${message.slice(0, 500)}`)
  }

  /** Run SessionStart once per launch (and again after a compaction). */
  private start(state: SessionState, source: "startup" | "compact"): Promise<void> {
    const run = (async () => {
      const result = await this.bridge.hook(
        "session-start.py",
        this.payload(state, { source, hook_event_name: "SessionStart" }),
        state.id,
        this.config.startTimeoutMs,
      )
      if (result.timedOut) this.bridge.log(`session-start timed out (${state.id})`)
      if (result.stderr.trim()) this.bridge.log(`session-start stderr: ${result.stderr.slice(0, 1000)}`)
      this.queueContext(state, result.stdout)
    })()
    state.started = run.catch((error) => {
      this.bridge.log(`session-start failed (${state.id}): ${String(error).slice(0, 500)}`)
    })
    return state.started
  }

  onPrompt(event: any): void {
    const id = String(event?.sessionID ?? "")
    if (!id) return
    const state = this.state(id)
    if (state.ending || state.ended) return
    state.active = true
    const text = typeof event?.prompt?.text === "string" ? event.prompt.text : ""
    if (!text.trim()) return
    if (this.config.autoCapture) state.needsStopSave = true
    if (!state.started) void this.start(state, "startup")

    if (this.config.autoRecall) {
      const recall = (async () => {
        await state.started
        const result = await this.bridge.hook(
          "session-context-lookup.py",
          this.payload(state, { prompt: text, hook_event_name: "UserPromptSubmit" }),
          id,
          this.config.recallTimeoutMs,
        )
        if (result.stderr.trim()) {
          this.bridge.log(`recall stderr: ${result.stderr.slice(0, 1000)}`)
        }
        this.queueContext(state, result.stdout)
      })()
      state.recallQueue.push(
        recall.catch((error) => this.bridge.log(`recall failed: ${String(error).slice(0, 500)}`)),
      )
    }

    if (this.config.autoCapture) {
      const turnID = String(event?.messageID ?? "")
      state.captureChain = state.captureChain
        .then(async () => {
          await state.started
          const result = await this.bridge.hook(
            "store-user-prompt.py",
            this.payload(state, {
              prompt: text,
              hook_event_name: "UserPromptSubmit",
              turn_id: turnID,
            }),
            id,
            this.config.captureTimeoutMs,
          )
          if (result.stderr.trim()) {
            this.bridge.log(`store-user-prompt stderr: ${result.stderr.slice(0, 1000)}`)
          }
        })
        .catch((error) =>
          this.bridge.log(`store-user-prompt failed: ${String(error).slice(0, 500)}`),
        )
    }
  }

  async onContext(event: any): Promise<void> {
    const id = String(event?.sessionID ?? "")
    const state = this.states.get(id)
    if (!state) return
    if (state.recallQueue.length) {
      const queued = state.recallQueue.splice(0)
      await Promise.allSettled(queued)
    }
    const blocks = state.pendingContext.splice(0)
    for (const block of blocks) {
      const system = event?.system
      if (Array.isArray(system)) system.push({ type: "text", text: block })
    }
  }

  onToolAfter(event: any): void {
    if (!this.config.autoCapture) return
    const tool = String(event?.tool ?? "")
    if (tool.startsWith("cognee")) return
    const id = String(event?.sessionID ?? "")
    if (!id) return
    const state = this.state(id)
    if (state.ending || state.ended) return
    const input = event?.input ?? {}
    const response =
      event?.status === "completed" ? contentText(event?.result?.content) : String(event?.error?.message ?? "")
    const payload = this.payload(state, {
      hook_event_name: "PostToolUse",
      tool_name: mapToolName(tool),
      tool_input: input,
      tool_response: clip(response),
      tool_output: clip(response),
      turn_id: String(event?.messageID ?? ""),
    })
    state.captureChain = state.captureChain
      .then(async () => {
        await state.started
        const result = await this.bridge.hook(
          "store-to-session.py",
          payload,
          id,
          this.config.captureTimeoutMs,
        )
        if (result.stderr.trim()) {
          this.bridge.log(`store-to-session stderr: ${result.stderr.slice(0, 1000)}`)
        }
      })
      .catch((error) =>
        this.bridge.log(`store-to-session failed: ${String(error).slice(0, 500)}`),
      )
  }

  onToolBefore(event: any): void {
    if (!this.config.fileContext) return
    if (String(event?.tool ?? "") !== "read") return
    const id = String(event?.sessionID ?? "")
    if (!id) return
    const state = this.state(id)
    if (state.ending || state.ended) return
    const payload = this.payload(state, {
      hook_event_name: "PreToolUse",
      tool_name: "Read",
      tool_input: event?.input ?? {},
      turn_id: String(event?.messageID ?? ""),
    })
    state.captureChain = state.captureChain
      .then(async () => {
        await state.started
        const result = await this.bridge.hook("file-context.py", payload, id, 10_000)
        this.queueContext(state, result.stdout)
      })
      .catch((error) =>
        this.bridge.log(`file-context failed: ${String(error).slice(0, 500)}`),
      )
  }

  onCompaction(event: any): void {
    if (!this.config.autoCapture) return
    const id = String(event?.sessionID ?? "")
    if (!id) return
    const state = this.state(id)
    if (state.ending || state.ended) return
    const payload = this.payload(state, {
      hook_event_name: "PreCompact",
      trigger: String(event?.reason ?? ""),
    })
    state.captureChain = state.captureChain
      .then(async () => {
        await state.started
        const result = await this.bridge.hook(
          "pre-compact.py",
          payload,
          id,
          this.config.compactTimeoutMs,
        )
        if (result.stderr.trim()) this.bridge.log(`pre-compact stderr: ${result.stderr.slice(0, 1000)}`)
      })
      .catch((error) => this.bridge.log(`pre-compact failed: ${String(error).slice(0, 500)}`))
  }

  async onCompactionEnded(sessionID: string): Promise<void> {
    const state = this.states.get(sessionID)
    if (!state || state.ending || state.ended) return
    await state.captureChain
    await this.start(state, "compact")
  }

  async onIdle(sessionID: string): Promise<void> {
    const state = this.states.get(sessionID)
    if (!state || state.ended) return
    if (!state.active) {
      await state.idlePromise
      return
    }

    state.active = false
    const idle = this.finishIdle(state, sessionID)
    state.idlePromise = idle
    try {
      await idle
    } finally {
      if (state.idlePromise === idle) state.idlePromise = undefined
    }
  }

  private async finishIdle(state: SessionState, sessionID: string): Promise<void> {
    // Auto-capture off must suppress Stop-hook writes as well as prompt/tool capture.
    if (!this.config.autoCapture) return
    await state.captureChain
    const assistant = await this.lastAssistantText(sessionID)
    const payload = this.payload(state, {
      hook_event_name: "Stop",
      assistant_message: assistant,
      last_assistant_message: assistant,
    })

    const stopResult = await this.bridge.hook(
      "store-to-session.py",
      payload,
      sessionID,
      this.config.captureTimeoutMs,
      ["--stop"],
    )
    const acknowledgement = extractStopStored(stopResult.stdout)
    const stopStored =
      !stopResult.timedOut && stopResult.code === 0 && acknowledgement === true
    if (state.needsStopSave) {
      state.needsStopSave = !stopStored
      if (!stopStored) {
        // A later successful turn cannot prove that this earlier QA write was persisted.
        state.hasUnconfirmedStopSave = true
        this.bridge.log(
          "Stop save not confirmed (" + sessionID + "): code=" + String(stopResult.code) +
            " timedOut=" + String(stopResult.timedOut) +
            " acknowledgement=" + String(acknowledgement),
        )
      }
    }
    if (stopResult.stderr.trim()) {
      this.bridge.log("store-to-session.py stderr: " + stopResult.stderr.slice(0, 1000))
    }

    for (const script of ["send-unit.py", "credits-refresh.py"]) {
      const result = await this.bridge.hook(
        script,
        payload,
        sessionID,
        this.config.captureTimeoutMs,
      )
      if (result.stderr.trim()) {
        this.bridge.log(script + " stderr: " + result.stderr.slice(0, 1000))
      }
    }
  }

  async onDeleted(sessionID: string): Promise<void> {
    const state = this.states.get(sessionID)
    if (!state || state.ended) return
    if (state.deletePromise) {
      await state.deletePromise
      return
    }

    state.ending = true
    const deletion = this.finishDelete(state, sessionID)
    state.deletePromise = deletion
    await deletion
  }

  private async finishDelete(state: SessionState, sessionID: string): Promise<void> {
    // Deletion / plugin unload can race session.idle: await the Stop save first.
    if (state.active) await this.onIdle(sessionID)
    else await state.idlePromise
    await state.captureChain

    if (this.config.autoCapture) {
      if (state.needsStopSave || state.hasUnconfirmedStopSave) {
        this.bridge.log(
          "SessionEnd sync skipped (" + sessionID + "): " +
            (state.hasUnconfirmedStopSave
              ? "one or more unconfirmed Stop saves remain"
              : "final Stop save was not confirmed"),
        )
      } else {
        const result = await this.bridge.hook(
          "sync-session-to-graph.py",
          this.payload(state, { hook_event_name: "SessionEnd" }),
          sessionID,
          this.config.syncTimeoutMs,
          ["--session-end"],
        )
        if (result.stderr.trim()) {
          this.bridge.log("sync stderr: " + result.stderr.slice(0, 1000))
        }
        if (result.timedOut || result.code !== 0) {
          this.bridge.log(
            "SessionEnd hook failed (" + sessionID + "): code=" +
              String(result.code) + " timedOut=" + String(result.timedOut),
          )
        }
      }
    }

    state.ended = true
    this.states.delete(sessionID)
  }

  async shutdown(): Promise<void> {
    await Promise.allSettled([...this.states.keys()].map((id) => this.onDeleted(id)))
  }

  private async lastAssistantText(sessionID: string): Promise<string> {
    try {
      const messages: any[] = await this.ctx.session.context({ sessionID })
      for (let index = messages.length - 1; index >= 0; index -= 1) {
        const message = messages[index]
        if (!message || message.type !== "assistant") continue
        const content = Array.isArray(message.content) ? message.content : []
        const text = content
          .filter((part: any) => part?.type === "text" && typeof part.text === "string")
          .map((part: any) => part.text)
          .join("\n")
          .trim()
        if (text) return text
      }
    } catch (error) {
      this.bridge.log(`session.context failed: ${String(error).slice(0, 500)}`)
    }
    return ""
  }
}
