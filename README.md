# Cognee memory for OpenCode (V2)

An OpenCode V2 plugin that gives OpenCode memory through a Cognee server. It
reuses the Claude Code / Codex hook pipeline in `hooks/`, so the behavior those
plugins already have carries over: dataset selection, recall modes, capture
policy, redaction, the durable outbox, and session sync.

The official `@cognee/cognee-opencode` package targets the OpenCode V1 plugin
API (`@opencode-ai/plugin` 1.18.28-1.18.29) and is not published on npm, so it
cannot run on OpenCode V2. This adapter maps the V2 lifecycle onto the same
Python hooks.

## Install

```sh
sh scripts/install.sh
```

The script copies the plugin to `~/.config/opencode/plugins/cognee/` (set
`OPENCODE_PLUGIN_DIR` to use another path) and installs its runtime dependency.
OpenCode watches that directory and loads the plugin without a restart.

## Layout

- `index.ts`: the `Plugin.define` entrypoint; registers hooks, events and tools.
- `src/config.ts`: resolves the Cognee connection from plugin options, the
  process environment, then `~/.cognee/.env`.
- `src/bridge.ts`: runs `hooks/hook_runner.py <script>` with the payload shape
  the hooks expect, and parses their `hookSpecificOutput`.
- `src/sessions.ts`: keeps per-OpenCode-session state and maps the lifecycle.
  It awaits the in-flight idle/Stop hook before SessionEnd sync and requires an explicit save acknowledgement.
- `src/tools.ts`: registers `cognee_search`, `cognee_remember`,
  `cognee_switch_dataset` and `cognee_status`.
- `hooks/`: the hook scripts from Cognee's Claude Code plugin in
  [topoteretes/cognee-integrations](https://github.com/topoteretes/cognee-integrations),
  under their Apache-2.0 license (see `LICENSE` and `NOTICE`). Changes for
  OpenCode:
  - state lives in `~/.cognee-plugin/opencode` instead of `.../claude-code`;
  - the plugin key, agent name and session prefix default to `opencode`;
  - the copy never edits or restores Claude Code's `autoMemoryEnabled` setting
    in `~/.claude/settings.json`;
  - the Claude observer is removed: `claude-observer.py` is not shipped and
    `_observer.py` always reports it off, so the plugin never runs `claude -p`.
    A local Cognee server needs its own `LLM_API_KEY` / `LLM_PROVIDER`;
  - the bridge sets `COGNEE_UPDATE_CHECK=off` by default, because the hooks'
    update check tracks the Claude Code marketplace release.

## Hook mapping

| Claude / Codex hook | OpenCode V2 source |
| --- | --- |
| `SessionStart` | first `session.hook("prompt")` of a session |
| `UserPromptSubmit` | `session.hook("prompt")`: recall is queued and injected in `session.hook("context")`; the prompt is stored |
| `PreToolUse(Read)` | `tool.hook("execute.before")` for `read` (off by default, `fileContext`) |
| `PostToolUse` | `tool.hook("execute.after")` for every tool except `cognee_*` |
| `Stop` | `session.hook("experimental.idle")`, with the `session.idle` event as fallback: stores the assistant message, sends the unit, refreshes credits |
| `PreCompact` | `session.hook("compaction")` |
| `SessionStart (compact)` | `session.compaction.ended` event |
| `SessionEnd` | `session.deleted` event and plugin shutdown |

## Configuration

Pass options in `opencode.json(c)`:

```jsonc
{
  "plugins": [
    {
      "package": "./plugins/cognee",
      "options": { "localApiUrl": "http://127.0.0.1:8002", "recallTimeoutMs": 15000, "fileContext": false }
    }
  ]
}
```

Without an explicit entry, OpenCode auto-loads the plugin from
`~/.config/opencode/plugins/`. A value comes from the plugin option first, then
the process environment, then `~/.cognee/.env`, then the default below.

For a self-hosted Cognee API, set `localApiUrl` (or `COGNEE_LOCAL_API_URL`). The plugin passes this endpoint to its hooks and explicitly selects the local backend, so a local URL is not mistaken for a cloud deployment.

| Option | Default | Purpose |
| --- | --- | --- |
| localApiUrl | COGNEE_LOCAL_API_URL | Local Cognee API URL; forces the local backend and bypasses cloud login |
| baseUrl | COGNEE_BASE_URL | Cloud/managed Cognee server URL |
| `apiKey` | `COGNEE_API_KEY` | API key, sent as `X-Api-Key` |
| `dataset` | `COGNEE_PLUGIN_DATASET` | dataset for writes |
| `python` | `python3` | interpreter for the hooks |
| `autoRecall` | `true` | recall memories on every turn |
| `autoCapture` | `true` | capture prompts, tool calls and answers |
| `fileContext` | `false` | PreToolUse(Read) memory, queued for the next context |
| `startTimeoutMs` | `120000` | SessionStart budget |
| `recallTimeoutMs` | `15000` | recall budget |
| `captureTimeoutMs` | `120000` | capture and stop budget |
| `compactTimeoutMs` | `120000` | PreCompact budget |
| `syncTimeoutMs` | `120000` | SessionEnd sync budget |
| `toolTimeoutMs` | `120000` | `cognee_*` tool budget |

## Development

Install the locked development dependencies with npm ci, then run npm test. The test command type-checks the TypeScript plugin, runs the Node lifecycle/configuration tests, and runs the Python hook tests.

The Stop-save ordering barrier and OpenCode-native finalization are specified in [documentation/opencode-session-lifecycle.adoc](documentation/opencode-session-lifecycle.adoc).

## State and logs

- `~/.cognee-plugin/opencode/`: hook state, session records, the outbox,
  `hook.log` and `opencode-plugin.log`.
- `~/.cognee/.env`: the shared Cognee connection (mode 600), also read by the
  Claude Code and Codex plugins.

## Uninstall

Remove `~/.config/opencode/plugins/cognee/` and, if you want a clean slate,
`~/.cognee-plugin/opencode/`. Memory already written stays in the server's
datasets.
