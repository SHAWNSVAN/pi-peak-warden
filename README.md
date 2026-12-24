# pi-peak-warden

Pi extension that cleans known dirty assistant output at the `message_end` boundary before the message is persisted or replayed.

Zero third-party runtime dependencies. Pure text/message guards live in `lib/`; the Pi hook entry lives in `extensions/pi-peak-warden.ts`.

## Features

- **DSML/control-tag leak cleanup**: detects leaked DSML markers in assistant `text` and `thinking` blocks, including markers split across content blocks. Truncates at the earliest leak point, keeps the clean prefix, and drops later assistant prose in the same message. A trailing legal marker prefix such as `<DS` is not truncated.
- **Garbled character cleanup**: removes illegal control/replacement characters up to `garbledLimit` (default `2`); exceeding the limit truncates at the offending character.
- **Repetition loop cleanup**: detects 3 repeated sentences (at least 24 characters) and repeated 6/8/12-word n-gram degeneration, then truncates before the repeated occurrence while keeping the clean prefix.
- **Visible truncation marker**: every truncation adds a fixed assistant-visible text marker `[pi-peak-warden: truncated:<code>]` (`dsml_leak`, `garbled`, `loop`). Truncation is never silently presented as a normal complete reply.
- **End-state classification**: classifies `stop`, `length`, `toolUse`, `aborted`, `error`, and related stop reasons; logs `silent_stop` (normal stop with no visible text), `truncated` (`length` / `max_tokens`), and abnormal endings. It only classifies and logs; it does not change stop semantics or continue turns.
- **Bad tool call classification**: classifies structurally malformed tool calls for logging without changing tool call arguments or deleting tool calls.
- **Fail-open hook**: only `role === "assistant"` messages are processed. User, toolResult, custom, and other messages pass through untouched. Internal hook errors pass the original message through and write one error log record. Log write failures never block message release.
- **Idempotent and non-destructive**: clean messages are returned unchanged; already-cleaned output is unchanged on a second run.

## Install

From npm (after publication):

```bash
pi install npm:@shawn-svan/pi-peak-warden
```

From a local checkout or git package:

```bash
pi install ./pi-peak-warden
# or
pi install git:github.com/SHAWNSVAN/pi-peak-warden
```

For a one-off test without installing:

```bash
pi -e ./extensions/pi-peak-warden.ts
```

The package declares its entry point in `package.json` under `pi.extensions`.

## Configuration

Create `pi-peak-warden.json` in the Pi agent directory (`$PI_CODING_AGENT_DIR` if set, otherwise `~/.pi/agent`):

```json
{
  "garbledLimit": 2
}
```

| Option | Default | Description |
| --- | --- | --- |
| `garbledLimit` | `2` | Number of illegal control/replacement characters tolerated (and removed). Exceeding the limit truncates the message with the `garbled` marker. |

Missing or malformed configuration falls back to defaults.

## Logging

Records are written as single-line JSONL to `$PI_CODING_AGENT_DIR/pi-peak-warden.jsonl` (default `~/.pi/agent/pi-peak-warden.jsonl`). Each record contains at least:

- `time` — ISO timestamp
- `code` — primary detection code
- `status` — `cleaned`, `logged`, or `error`

Optional fields include `model` and `provider` when available, plus `codes` when more than one code is present. Logs never contain message text, prompts, tool arguments, or secrets.

Log codes:

- Text cleanup: `dsml_leak`, `garbled`, `garbled_removed`, `loop`
- End classification: `silent_stop`, `truncated`, `bad_finish`, `finish_aborted`, `finish_error`
- Tool call classification: `tool_bad_json`, `tool_unknown`, `tool_missing_required`
- Hook failure: `internal_error`

## Known boundaries

- This slice handles `message_end` text/thinking cleanup only.
- It does not rewrite tool call arguments, remove tool calls, or implement `turn_end` continuation for silent or abnormal stops.
- End classification only logs; it leaves `stopReason` and message control flow unchanged.
- When Pi receives a replacement message at `message_end`, the finalized assistant message is updated in place before persistence and later tool execution. This extension preserves the message role and all original fields and only changes text/thinking blocks plus the visible marker; tool call blocks and arguments are passed through unchanged.
- Marker text is part of assistant content on subsequent runs; no special stripping is performed.
- There is no log rotation or UI notification.
