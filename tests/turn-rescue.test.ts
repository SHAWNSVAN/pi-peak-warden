import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { truncationMarker } from "../lib/text-guard.ts";
import { AGENT_DISPATCH_MARKER, DEFAULT_CONTINUATION_TEXT } from "../lib/turn-rescue.ts";
import wardenExtension from "../extensions/pi-peak-warden.ts";

function assistant(overrides = {}) {
  return {
    role: "assistant",
    content: [{ type: "text", text: "Hello world" }],
    api: "mock",
    provider: "mock-provider",
    model: "mock-model",
    usage: { input: 1, output: 1, total: 2 },
    stopReason: "stop",
    timestamp: 123,
    ...overrides,
  };
}

function setupAll() {
  const handlers = {};
  const pi = {
    on(name, fn) {
      handlers[name] = fn;
    },
  };
  wardenExtension(pi);
  assert.equal(typeof handlers.turn_end, "function");
  return handlers;
}

function freshAgentDir() {
  return mkdtempSync(join(tmpdir(), "pi-peak-warden-turn-"));
}

function readLog(dir) {
  const path = join(dir, "pi-peak-warden.jsonl");
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function withEnv(dir, fn) {
  const old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    return fn();
  } finally {
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
  }
}

function turnEnd(message, overrides = {}) {
  return {
    type: "turn_end",
    turnIndex: 0,
    message,
    toolResults: [],
    messageEntryId: "assistant-entry",
    toolResultEntryIds: [],
    outcome: "completed",
    entries: [],
    continue: false,
    context: {
      contextEntries: [],
      contextMessages: [],
      llmMessages: [],
      pendingMessages: [],
      canContinue: true,
    },
    ...overrides,
  };
}

function ctx(overrides = {}) {
  return {
    model: { id: "ctx-model", provider: "ctx-provider" },
    hasPendingMessages: () => false,
    isIdle: () => true,
    ...overrides,
  };
}

function markerMessage(overrides = {}) {
  return assistant({
    content: [{ type: "text", text: `prefix ${truncationMarker("dsml_leak")}` }],
    ...overrides,
  });
}

const RESCUE_CONTENT = `${AGENT_DISPATCH_MARKER} ${DEFAULT_CONTINUATION_TEXT}`;

test("turn_end trailing DSML marker with zero tools triggers a neutral continuation", () => {
  const { turn_end } = setupAll();
  const dir = freshAgentDir();
  const message = markerMessage({ model: "model-r", provider: "provider-r" });
  const priorEntry = { type: "custom", customType: "prior", data: { n: 1 } };
  const event = turnEnd(message, { entries: [priorEntry] });
  const snapshot = structuredClone(event);

  withEnv(dir, () => {
    const result = turn_end(event, ctx());
    assert.equal(result.continue, true);
    assert.equal(result.entries.length, 2);
    assert.deepEqual(result.entries[0], priorEntry);
    const draft = result.entries[1];
    assert.equal(draft.type, "custom_message");
    assert.equal(draft.customType, "pi-peak-warden-rescue");
    assert.equal(draft.content, RESCUE_CONTENT);
    assert.equal(draft.display, false);
    assert.ok(!draft.content.includes("完成"));
    assert.deepEqual(event.message, snapshot.message);
    assert.equal(event.message.stopReason, "stop");

    const records = readLog(dir);
    assert.equal(records.length, 1);
    const record = records[0];
    assert.equal(record.kind, "turn_end_rescue");
    assert.equal(record.code, "dsml_leak");
    assert.equal(record.attempt, 1);
    assert.equal(record.status, "sent");
    assert.equal(record.model, "model-r");
    assert.equal(record.provider, "provider-r");
    assert.ok(!Number.isNaN(Date.parse(record.time)));
    const logText = readFileSync(join(dir, "pi-peak-warden.jsonl"), "utf8");
    assert.ok(!logText.includes("prefix"));
    assert.ok(!logText.includes(DEFAULT_CONTINUATION_TEXT));
    assert.ok(!logText.includes(AGENT_DISPATCH_MARKER));
  });
});

test("machine dispatch marker is only added to extension rescue messages", () => {
  const { input, message_end, turn_end } = setupAll();
  const dir = freshAgentDir();
  withEnv(dir, () => {
    const userInput = { type: "input", text: "plain user text", source: "interactive" };
    const inputSnapshot = structuredClone(userInput);
    assert.equal(input(userInput, ctx()), undefined);
    assert.deepEqual(userInput, inputSnapshot);

    const plain = assistant({ content: [{ type: "text", text: "ordinary model text" }] });
    const plainSnapshot = structuredClone(plain);
    assert.equal(message_end({ type: "message_end", message: plain }, ctx()), undefined);
    assert.deepEqual(plain, plainSnapshot);
    assert.ok(!plain.content[0].text.includes(AGENT_DISPATCH_MARKER));

    const toolResult = {
      role: "toolResult",
      toolCallId: "c1",
      content: [{ type: "text", text: "tool output" }],
    };
    const toolSnapshot = structuredClone(toolResult);
    assert.equal(message_end({ type: "message_end", message: toolResult }, ctx()), undefined);
    assert.deepEqual(toolResult, toolSnapshot);

    const rescued = turn_end(turnEnd(markerMessage()), ctx());
    assert.equal(rescued.entries[0].content, RESCUE_CONTENT);
    assert.ok(rescued.entries[0].content.startsWith(AGENT_DISPATCH_MARKER));
  });
});

test("turn_end raw trailing DSML triggers, but middle markers do not", () => {
  const { turn_end } = setupAll();
  const dir = freshAgentDir();
  withEnv(dir, () => {
    const raw = turnEnd(assistant({ content: [{ type: "text", text: "answer tail <|DSML|>" }] }));
    const result = turn_end(raw, ctx());
    assert.equal(result.continue, true);
    assert.equal(result.entries[0].content, RESCUE_CONTENT);

    const middleMarker = turnEnd(
      assistant({
        content: [{ type: "text", text: `prefix ${truncationMarker("dsml_leak")} ${"tail prose ".repeat(40)}` }],
      }),
    );
    assert.equal(turn_end(middleMarker, ctx()), undefined);

    const middleRaw = turnEnd(
      assistant({ content: [{ type: "text", text: `prefix <|DSML|> ${"tail prose ".repeat(40)}` }] }),
    );
    assert.equal(turn_end(middleRaw, ctx()), undefined);
  });
});

test("message_end and turn_end keep prose after a protocol snippet and do not rescue", () => {
  const { message_end, turn_end } = setupAll();
  const dir = freshAgentDir();
  const dsml = ["DS", "ML"].join("");
  const opener = ["<|", dsml, "|"].join("");
  const prose = "This is ordinary prose after the snippet.";
  withEnv(dir, () => {
    for (const stop of ["", ">"]) {
      const text = `${opener}tool_calls${stop}\n\n${prose}`;
      const raw = assistant({ content: [{ type: "text", text }] });
      const cleaned = message_end({ type: "message_end", message: raw }, ctx());
      const message = cleaned ? cleaned.message : raw;
      assert.equal(message.content[0].text, text, stop);
      assert.ok(message.content[0].text.endsWith(prose), stop);
      assert.equal(turn_end(turnEnd(message), ctx()), undefined, stop);
    }
  });
});

test("turn_end ignores trailing quotes, code, and legal DSML text, but rescues trailing leak tags", () => {
  const { turn_end } = setupAll();
  const dir = freshAgentDir();
  const leakTag = ["<|", "DS", "ML", "|>"].join("");
  const closeTag = ["</|", "DS", "ML", "|>"].join("");
  withEnv(dir, () => {
    for (const text of [
      `answer ends with quote "${leakTag}"`,
      `answer\n\`\`\`\n${leakTag}\n\`\`\`\n`,
      `answer\n> ${leakTag}`,
      "if (count < DSML_LIMIT) return;",
      `The parser ignores ${leakTag} in examples.`,
    ]) {
      assert.equal(
        turn_end(turnEnd(assistant({ content: [{ type: "text", text }] })), ctx()),
        undefined,
        text,
      );
    }
    const trailing = turnEnd(assistant({
      content: [{ type: "text", text: `answer ${leakTag}` }],
    }));
    assert.equal(turn_end(trailing, ctx()).continue, true);

    const trailingClose = turnEnd(assistant({
      content: [{ type: "text", text: `answer ${closeTag}` }],
    }));
    assert.equal(turn_end(trailingClose, ctx()).continue, true);
  });
});

test("turn_end skips tool calls, empty turns, aborted, error, and length endings", () => {
  const { turn_end } = setupAll();
  const dir = freshAgentDir();
  withEnv(dir, () => {
    const toolMessage = markerMessage({
      content: [
        { type: "text", text: `prefix ${truncationMarker("dsml_leak")}` },
        { type: "toolCall", id: "c1", name: "read", arguments: {} },
      ],
    });
    assert.equal(turn_end(turnEnd(toolMessage), ctx()), undefined);

    const withResult = markerMessage();
    assert.equal(
      turn_end(
        turnEnd(withResult, {
          toolResults: [{ role: "toolResult", toolCallId: "c1", content: [] }],
        }),
        ctx(),
      ),
      undefined,
    );

    assert.equal(turn_end(turnEnd(assistant({ content: [{ type: "text", text: "  " }] })), ctx()), undefined);

    const abortedByStop = markerMessage({ stopReason: "aborted" });
    assert.equal(turn_end(turnEnd(abortedByStop), ctx()), undefined);

    const abortedByOutcome = markerMessage();
    assert.equal(turn_end(turnEnd(abortedByOutcome, { outcome: "aborted" }), ctx()), undefined);

    const erroredByStop = markerMessage({ stopReason: "error" });
    assert.equal(turn_end(turnEnd(erroredByStop), ctx()), undefined);

    const erroredByOutcome = markerMessage();
    assert.equal(turn_end(turnEnd(erroredByOutcome, { outcome: "error" }), ctx({ signal: undefined })), undefined);

    const lengthCut = markerMessage({ stopReason: "length" });
    assert.equal(turn_end(turnEnd(lengthCut), ctx()), undefined);

    const maxTokens = assistant({
      content: [{ type: "text", text: "prefix <|DSML|>" }],
      stopReason: "stop",
      rawStopReason: "max_tokens",
    });
    assert.equal(turn_end(turnEnd(maxTokens), ctx()), undefined);

    assert.deepEqual(readLog(dir), []);
  });
});

test("turn_end enforces consecutive rescue limit, logs give_up, and resets on progress", () => {
  const { turn_end } = setupAll();
  const dir = freshAgentDir();
  withEnv(dir, () => {
    for (let i = 0; i < 3; i++) {
      const result = turn_end(turnEnd(markerMessage()), ctx());
      assert.equal(result.continue, true);
      assert.equal(result.entries[0].details.attempt, i + 1);
    }
    assert.equal(turn_end(turnEnd(markerMessage()), ctx()), undefined);

    let records = readLog(dir);
    assert.equal(records.length, 4);
    assert.equal(records[3].kind, "give_up");
    assert.equal(records[3].code, "dsml_leak");
    assert.equal(records[3].attempt, 3);
    assert.equal(records[3].status, "exhausted");

    assert.equal(turn_end(turnEnd(assistant()), ctx()), undefined);
    const resetByProgress = turn_end(turnEnd(markerMessage()), ctx());
    assert.equal(resetByProgress.entries[0].details.attempt, 1);

    assert.equal(
      turn_end(
        turnEnd(
          assistant({
            content: [
              { type: "text", text: `prefix ${truncationMarker("dsml_leak")}` },
              { type: "toolCall", id: "c1", name: "read", arguments: {} },
            ],
          }),
          { toolResults: [{ role: "toolResult", toolCallId: "c1", content: [] }] },
        ),
        ctx(),
      ),
      undefined,
    );
    const resetByTool = turn_end(turnEnd(markerMessage()), ctx());
    assert.equal(resetByTool.entries[0].details.attempt, 1);

    records = readLog(dir);
    assert.equal(records[records.length - 1].attempt, 1);
  });
});

test("turn_end backs off for mid-run user input and pending messages, and resets on user input", () => {
  const { turn_end, input } = setupAll();
  const dir = freshAgentDir();
  withEnv(dir, () => {
    assert.equal(typeof input, "function");
    assert.equal(turn_end(turnEnd(markerMessage()), ctx()).continue, true);

    input(
      { type: "input", text: "USER_SECRET", source: "interactive", streamingBehavior: "followUp" },
      ctx({ isIdle: () => false }),
    );
    assert.equal(turn_end(turnEnd(markerMessage()), ctx()), undefined);

    const afterBackoff = turn_end(turnEnd(markerMessage()), ctx());
    assert.equal(afterBackoff.continue, true);
    assert.equal(afterBackoff.entries[0].details.attempt, 1);

    assert.equal(
      turn_end(turnEnd(markerMessage(), { context: { pendingMessages: [{ role: "user" }] } }), ctx()),
      undefined,
    );

    assert.equal(
      turn_end(turnEnd(markerMessage()), ctx({ hasPendingMessages: () => true })),
      undefined,
    );

    input({ type: "input", text: "NEW_USER_SECRET", source: "interactive" }, ctx({ isIdle: () => true }));
    const reset = turn_end(turnEnd(markerMessage()), ctx());
    assert.equal(reset.entries[0].details.attempt, 1);

    const logText = readFileSync(join(dir, "pi-peak-warden.jsonl"), "utf8");
    assert.ok(!logText.includes("USER_SECRET"));
    assert.ok(!logText.includes("NEW_USER_SECRET"));
  });
});

test("turn_end configuration controls continuationText and maxRescueAttempts 0 disables sending", () => {
  const { turn_end } = setupAll();
  const dir = freshAgentDir();
  writeFileSync(
    join(dir, "pi-peak-warden.json"),
    JSON.stringify({ continuationText: "  Proceed with the next step.  ", maxRescueAttempts: 0 }),
  );
  withEnv(dir, () => {
    assert.equal(turn_end(turnEnd(markerMessage()), ctx()), undefined);
    const records = readLog(dir);
    assert.equal(records.length, 1);
    assert.equal(records[0].kind, "turn_end_rescue");
    assert.equal(records[0].status, "disabled");
    assert.equal(records[0].code, "dsml_leak");
    assert.equal(records[0].attempt, 0);
  });

  const dir2 = freshAgentDir();
  writeFileSync(join(dir2, "pi-peak-warden.json"), JSON.stringify({ continuationText: "  Proceed with the next step.  " }));
  withEnv(dir2, () => {
    const result = turn_end(turnEnd(markerMessage()), ctx());
    assert.equal(result.entries[0].content, `${AGENT_DISPATCH_MARKER} Proceed with the next step.`);
  });
});

test("turn_end log write failure still returns continuation and never throws", () => {
  const { turn_end } = setupAll();
  const dir = freshAgentDir();
  const blocker = join(dir, "not-a-dir");
  writeFileSync(blocker, "x");
  const errors = [];
  const originalError = console.error;
  console.error = (...args) => errors.push(args.join(" "));
  try {
    withEnv(blocker, () => {
      const result = turn_end(turnEnd(markerMessage()), ctx());
      assert.equal(result.continue, true);
      assert.equal(result.entries[0].content, RESCUE_CONTENT);
    });
  } finally {
    console.error = originalError;
  }
  const logError = errors.filter((line) => line.includes("log_write_failed"));
  assert.equal(logError.length, 1);
  assert.ok(!logError[0].includes("\n"));
});

test("turn_end internal errors fail open and log a bounded error record without body", () => {
  const { turn_end } = setupAll();
  const dir = freshAgentDir();
  const message = assistant({ model: "m", provider: "p" });
  Object.defineProperty(message, "content", {
    get() {
      throw new Error("boom BODY_SECRET");
    },
  });
  withEnv(dir, () => {
    let result;
    assert.doesNotThrow(() => {
      result = turn_end(turnEnd(message), ctx());
    });
    assert.equal(result, undefined);
    const records = readLog(dir);
    assert.equal(records.length, 1);
    const record = records[0];
    assert.equal(record.kind, "error");
    assert.equal(record.code, "internal_error");
    assert.equal(record.status, "error");
    assert.equal(record.attempt, 0);
    assert.equal(record.model, "m");
    assert.equal(record.provider, "p");
    const serialized = JSON.stringify(record);
    assert.ok(!serialized.includes("BODY_SECRET"));
    assert.ok(!serialized.includes("boom"));
  });
});

test("message_end cleanup output flows into a single turn_end rescue without mutating history", () => {
  const { message_end, turn_end } = setupAll();
  assert.equal(typeof message_end, "function");
  const dir = freshAgentDir();
  withEnv(dir, () => {
    const raw = assistant({
      content: [{ type: "text", text: "clean prefix <|DSML|> LEAK_SECRET" }],
      model: "m",
      provider: "p",
    });
    const cleaned = message_end({ type: "message_end", message: raw }, ctx());
    assert.ok(cleaned && cleaned.message);
    assert.equal(cleaned.message.stopReason, "stop");
    assert.ok(cleaned.message.content[0].text.endsWith(truncationMarker("dsml_leak")));
    const snapshot = structuredClone(cleaned.message);

    assert.ok(!cleaned.message.content[0].text.includes(AGENT_DISPATCH_MARKER));

    const result = turn_end(turnEnd(cleaned.message), ctx());
    assert.equal(result.continue, true);
    assert.equal(result.entries[0].content, RESCUE_CONTENT);
    assert.deepEqual(cleaned.message, snapshot);
    assert.equal(cleaned.message.stopReason, "stop");

    const records = readLog(dir);
    assert.deepEqual(
      records.map((record) => [record.kind || null, record.code, record.status]),
      [
        [null, "dsml_leak", "cleaned"],
        ["turn_end_rescue", "dsml_leak", "sent"],
      ],
    );
    const logText = readFileSync(join(dir, "pi-peak-warden.jsonl"), "utf8");
    assert.ok(!logText.includes("LEAK_SECRET"));
    assert.ok(!logText.includes(DEFAULT_CONTINUATION_TEXT));
    assert.ok(!logText.includes(AGENT_DISPATCH_MARKER));
  });
});
