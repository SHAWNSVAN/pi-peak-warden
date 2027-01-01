# pi-peak-warden

English | [简体中文](README.zh-CN.md)

A zero-dependency Pi extension that cleans leaked DSML/control tags and garbled characters from assistant messages at `message_end`, observes repetition loops (with optional truncation), and rescues completed turns that end on a trailing DSML leak with zero tool calls at `turn_end`.

## Features

- **DSML/control-tag leak cleanup.** Detects leaked DSML markers in assistant `text` and `thinking` blocks, including markers split across content blocks. Only complete protocol tags count as leaks; legal mentions, comparisons, quoted text, and code blocks are ignored. Truncates at the earliest leak point, keeps the clean prefix, and drops later assistant prose in the same message. A trailing legal marker prefix such as `<DS` is not truncated.
- **Garbled character cleanup.** Removes illegal control/replacement characters up to `garbledLimit` (default `2`); exceeding the limit truncates at the offending character.
- **Repetition loop detection.** Detects 3 repeated sentences (at least 24 characters) and repeated 6/8/12-word n-gram degeneration. By default (`loopMode: "observe"`) it only logs the `loop` code and leaves the message unchanged; only explicit `loopMode: "truncate"` truncates before the earliest repeated occurrence while keeping the clean prefix.
- **Visible truncation marker.** Every truncation adds a fixed assistant-visible text marker `[pi-peak-warden: truncated:<code>]` (`dsml_leak`, `garbled`, or `loop` in truncate mode). Truncation is never silently presented as a normal complete reply.
- **End-state classification.** Classifies `stop`, `length`, `toolUse`, `aborted`, `error`, and related stop reasons; logs `silent_stop` (normal stop with no visible text and no tool calls), `truncated` (`length` / `max_tokens`), and abnormal endings. A normal `stop` carrying valid tool calls is not flagged as `bad_finish`; `toolUse` without tool calls still is. It only classifies and logs; it does not change stop semantics.
- **Bad tool call classification.** Classifies structurally malformed tool calls for logging without changing tool call arguments or deleting tool calls.
- **Turn-end DSML continuation rescue.** On `turn_end`, when a completed assistant turn has zero tool calls and a confirmed DSML leak at the very end of the message (raw DSML tag or the `[pi-peak-warden: truncated:dsml_leak]` marker), the extension proposes one hidden `custom_message` with `continue: true` to ask for the next step. It is a fallback for uncovered routing only and does not repair history. It never triggers for mid-message markers, trailing quotes or legal text, empty turns, tool calls, aborted/error endings, or `length`/`max_tokens` truncation. Consecutive rescues are capped by `maxRescueAttempts` (default `3`; `0` disables sending and only logs detection).
- **User input backoff.** The extension observes Pi's `input` event and pending queued messages at `turn_end`, and backs off instead of rescuing when the user types or has queued input.
- **Fail-open hook.** Only `role === "assistant"` messages are processed at `message_end`. User, toolResult, custom, and other messages pass through untouched. Internal hook errors pass the original message through and write one error log record. Log write failures never block message release or turn completion.
- **Idempotent and non-destructive.** Clean `message_end` messages are returned unchanged; already-cleaned output is unchanged on a second run. Turn-end rescue appends a boundary proposal without rewriting the persisted assistant message or its `stopReason`.

## Install

Install from npm:

```bash
pi install npm:@shawn-svan/pi-peak-warden
```

Or install from GitHub:

```bash
pi install git:github.com/SHAWNSVAN/pi-peak-warden
```

Or install from a local checkout:

```bash
pi install .
```

Use one source only. Reload or restart existing sessions with `/reload` after installing.

## Requirements

- Pi coding agent with `@earendil-works/pi-coding-agent >=0.87.1`.
- Node.js with `--experimental-strip-types` support for the test command. The extension has no external runtime dependencies beyond Pi.

## Configuration

Create `pi-peak-warden.json` in the Pi agent directory (`$PI_CODING_AGENT_DIR` if set, otherwise `~/.pi/agent`):

```json
{
  "garbledLimit": 2,
  "loopMode": "observe",
  "maxRescueAttempts": 3,
  "continuationText": "请继续下一步。"
}
```

| Option | Default | Description |
| --- | --- | --- |
| `garbledLimit` | `2` | Number of illegal control/replacement characters tolerated (and removed). Exceeding the limit truncates the message with the `garbled` marker. |
| `loopMode` | `observe` | `observe` logs `loop` without changing the message or dropping content; only explicit `truncate` hard-truncates at the earliest loop hit and appends the `loop` marker. Because Pi updates the finalized assistant message in place at `message_end`, truncation rewrites persisted history; keep `observe` unless truncation is required. Invalid values fall back to `observe`. |
| `maxRescueAttempts` | `3` | Maximum consecutive `turn_end` rescue attempts in a session before logging `give_up` and sending no more. `0` disables rescue sending and only logs detection. Resets after tool calls, normal progress, or a new user message. |
| `continuationText` | `请继续下一步。` | Neutral, short continuation message sent as a hidden extension message when a rescue triggers. The sent content is prefixed with the `[AGENT-DISPATCH]` machine-origin marker. |

Missing or malformed configuration falls back to defaults.

## Logging

Records are written as single-line JSONL to `$PI_CODING_AGENT_DIR/pi-peak-warden.jsonl` (default `~/.pi/agent/pi-peak-warden.jsonl`). `message_end` records contain at least:

- `time` — ISO timestamp
- `code` — primary detection code
- `status` — `cleaned`, `logged`, or `error`

Turn-end rescue records contain at least `kind` (`turn_end_rescue`, `give_up`, or `error`), `code`, `attempt`, `status` (`sent`, `disabled`, `exhausted`, or `error`), and `model` / `provider` when available. Optional fields on other records include `codes` when more than one code is present. Logs never contain message text, continuation text, prompts, tool arguments, or secrets.

Log codes:

- Text cleanup: `dsml_leak`, `garbled`, `garbled_removed`, `loop`
- End classification: `silent_stop`, `truncated`, `bad_finish`, `finish_aborted`, `finish_error`
- Tool call classification: `tool_bad_json`, `tool_unknown`, `tool_missing_required`
- Turn-end rescue: `dsml_leak` (`turn_end_rescue` / `give_up`), `internal_error` (`error`)
- Hook failure: `internal_error`

## Known boundaries

- `message_end` cleanup handles text/thinking cleanup only; turn-end rescue only handles the two-condition DSML leak case (trailing DSML marker plus zero tool calls on a completed turn).
- Turn-end rescue uses Pi's `turn_end` boundary proposal: it appends an extension-authored `custom_message` and sets `continue: true`. It does not rewrite the persisted assistant message, its `stopReason`, or earlier history.
- User typing is observed through Pi's `input` event (including mid-run `steer` / `followUp`) and pending queued messages at `turn_end`; aborts are observed through the turn outcome, `stopReason`, and abort signal. Hosts that emit none of these signals provide no observable typing surface.
- End classification only logs; it leaves `stopReason` and message control flow unchanged.
- When Pi receives a replacement message at `message_end`, the finalized assistant message is updated in place before persistence and later tool execution. Because of this in-place update, any truncation rewrites persisted history, so repetition loops default to log-only `observe` mode. When truncating, this extension preserves the message role and all original fields and only changes text/thinking blocks plus the visible marker; tool call blocks and arguments are passed through unchanged.
- Marker text is part of assistant content on subsequent runs; no special stripping is performed.
- There is no log rotation or UI notification.

## Development

Run the test suite:

```bash
npm test
```

The tests use a temporary agent directory and do not modify the real `~/.pi/agent` configuration.

## License

MIT + NO CLAUDE License (MITNC-1.0).
