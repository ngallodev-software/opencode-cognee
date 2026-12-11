import type { Bridge } from "./bridge"
import type { CogneeConfig } from "./config"

function clip(value: string, limit = 20_000): string {
  return value.length > limit ? `${value.slice(0, limit)}\n…[truncated ${value.length - limit} chars]` : value
}

function output(result: { stdout: string; stderr: string; code: number | null; timedOut: boolean }): string {
  if (result.stdout.trim()) return clip(result.stdout.trim())
  if (result.timedOut) return "cognee request timed out"
  if (result.stderr.trim()) return clip(result.stderr.trim())
  return `cognee request finished with no output (exit ${result.code ?? "?"})`
}

export async function registerTools(
  ctx: any,
  bridge: Bridge,
  config: CogneeConfig,
): Promise<void> {
  await ctx.tool.transform((editor: any) => {
    editor.namespace({
      name: "cognee",
      description: `Cognee memory (${config.baseUrl})`,
    })

    editor.add({
      name: "search",
      description:
        "Search the Cognee knowledge graph for memories relevant to a query. Returns the matching passages.",
      input: {
        type: "object",
        properties: {
          query: { type: "string", description: "What to look for" },
          top_k: { type: "number", description: "Maximum number of results (default 5)" },
          dataset: { type: "string", description: "Dataset name to search instead of the session dataset" },
        },
        required: ["query"],
        additionalProperties: false,
      },
      async execute(input: any, context: any) {
        const args = [String(input.query)]
        if (typeof input.top_k === "number") args.push(String(Math.trunc(input.top_k)))
        if (input.dataset) args.push("--dataset", String(input.dataset))
        const result = await bridge.script(
          "cognee_search.py",
          args,
          String(context.sessionID),
          config.toolTimeoutMs,
        )
        return { content: output(result), metadata: { exitCode: result.code } }
      },
    })

    editor.add({
      name: "remember",
      description:
        "Store a fact, note or document in the Cognee permanent memory. Use it for durable knowledge worth recalling later.",
      input: {
        type: "object",
        properties: {
          content: { type: "string", description: "Text to remember" },
          node_set: {
            type: "string",
            enum: ["user_context", "project_docs", "agent_actions"],
            description: "Categorization node set (default user_context)",
          },
          dataset: { type: "string", description: "Dataset to write to instead of the session dataset" },
        },
        required: ["content"],
        additionalProperties: false,
      },
      async execute(input: any, context: any) {
        const args = [String(input.content)]
        if (input.node_set) args.push("--node-set", String(input.node_set))
        if (input.dataset) args.push("--dataset", String(input.dataset))
        const result = await bridge.script(
          "cognee_remember.py",
          args,
          String(context.sessionID),
          config.toolTimeoutMs,
        )
        return { content: output(result), metadata: { exitCode: result.code } }
      },
    })

    editor.add({
      name: "switch_dataset",
      description:
        "Inspect or change which Cognee dataset this session reads and writes. Actions: list (show datasets), switch (move to a dataset), pin (recall only this dataset), auto (let the server route recall).",
      input: {
        type: "object",
        properties: {
          action: {
            type: "string",
            enum: ["list", "switch", "pin", "auto"],
            description: "list datasets, switch to a dataset, pin recall, or unpin recall",
          },
          dataset: { type: "string", description: "Dataset name for action=switch" },
        },
        required: ["action"],
        additionalProperties: false,
      },
      async execute(input: any, context: any) {
        const sessionID = String(context.sessionID)
        let args: string[]
        if (input.action === "list") args = ["--list", "--json", "--session-key", sessionID]
        else if (input.action === "pin") args = ["pin", "--json", "--session-key", sessionID]
        else if (input.action === "auto") args = ["auto", "--json", "--session-key", sessionID]
        else {
          if (!input.dataset) return { content: "action=switch needs a dataset name" }
          args = [String(input.dataset), "--json", "--session-key", sessionID]
        }
        const result = await bridge.script(
          "switch-dataset.py",
          args,
          sessionID,
          config.toolTimeoutMs,
        )
        return { content: output(result), metadata: { exitCode: result.code } }
      },
    })

    editor.add({
      name: "status",
      description:
        "Report Cognee connection and plugin diagnostics for this session as JSON (server reachability, dataset, session identity).",
      input: { type: "object", properties: {}, additionalProperties: false },
      async execute(_input: any, context: any) {
        const result = await bridge.script(
          "doctor.py",
          ["--json"],
          String(context.sessionID),
          config.toolTimeoutMs,
        )
        return { content: output(result), metadata: { exitCode: result.code } }
      },
    })
  })
}
