import { Plugin } from "@opencode/plugin"
import { Bridge } from "./src/bridge"
import { resolveConfig } from "./src/config"
import { SessionManager } from "./src/sessions"
import { registerTools } from "./src/tools"

const pluginRoot = import.meta.dirname ?? new URL(".", import.meta.url).pathname
const instance = Math.random().toString(36).slice(2, 8)

export default Plugin.define({
  id: "cognee.memory",
  async setup(ctx) {
    const config = resolveConfig(ctx.options as Record<string, unknown>, pluginRoot)
    const bridge = new Bridge(config)
    const sessions = new SessionManager(ctx, bridge, config)
    bridge.log(
      `loaded: instance=${instance} location=${ctx.location.directory} ` +
        `base=${config.baseUrl} key=${config.apiKey ? "present" : "missing"} ` +
        `recall=${config.autoRecall} capture=${config.autoCapture} fileContext=${config.fileContext}`,
    )

    await ctx.session.hook("prompt", (event) => sessions.onPrompt(event))
    await ctx.session.hook("context", (event) => sessions.onContext(event))
    await ctx.session.hook("compaction", (event) => sessions.onCompaction(event))
    await ctx.session.hook("experimental.idle", (event) =>
      sessions.onIdle(String(event.sessionID)),
    )
    await ctx.tool.hook("execute.before", (event) => sessions.onToolBefore(event))
    await ctx.tool.hook("execute.after", (event) => sessions.onToolAfter(event))

    await registerTools(ctx, bridge, config)

    const controller = new AbortController()
    void (async () => {
      try {
        for await (const event of ctx.event.subscribe({ signal: controller.signal })) {
          if (event.type === "session.idle") await sessions.onIdle(event.data.sessionID)
          else if (event.type === "session.deleted") await sessions.onDeleted(event.data.sessionID)
          else if (event.type === "session.compaction.ended") {
            await sessions.onCompactionEnded(event.data.sessionID)
          }
        }
      } catch (error) {
        if (!controller.signal.aborted) {
          bridge.log(`event loop stopped: ${String(error).slice(0, 500)}`)
        }
      }
    })()

    return async () => {
      controller.abort()
      await sessions.shutdown()
    }
  },
})
