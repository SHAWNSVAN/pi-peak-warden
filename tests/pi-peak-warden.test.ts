import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  DSML_RE,
  hasTrailingDsmlLeakText,
  isMarkerPrefix,
  scanChunk,
  truncationMarker,
} from "../lib/text-guard.ts";
import {
  classifyAssistantEnd,
  classifyToolCalls,
  cleanAssistantMessage,
} from "../lib/message-guard.ts";
import wardenExtension, { loadConfig } from "../extensions/pi-peak-warden.ts";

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

function setup() {
  let handler;
  const pi = {
    on(name, fn) {
      if (name === "message_end") handler = fn;
    },
  };
  wardenExtension(pi);
  assert.equal(typeof handler, "function");
  return handler;
}

function freshAgentDir() {
  return mkdtempSync(join(tmpdir(), "pi-peak-warden-test-"));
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

function assertIdempotent(message, options) {
  const first = cleanAssistantMessage(message, options);
  const second = cleanAssistantMessage(first.message, options);
  assert.equal(second.changed, false);
  assert.equal(second.message, first.message);
  assert.deepEqual(second.message, first.message);
  return first;
}

test("DSML leak in text truncates the block, drops later text, and keeps tool calls", () => {
  const toolCall = { type: "toolCall", id: "call-1", name: "read", arguments: { path: "a" } };
  const message = assistant({
    content: [
      { type: "text", text: "clean prefix <|DSML|>LEAK_SECRET", textSignature: "sig" },
      { type: "text", text: "AFTER_SECRET" },
      toolCall,
    ],
    stopReason: "length",
  });
  const snapshot = structuredClone(message);
  const first = assertIdempotent(message);
  assert.equal(first.changed, true);
  assert.equal(first.truncated, true);
  assert.equal(first.truncationCode, "dsml_leak");
  assert.deepEqual(first.codes, ["dsml_leak"]);
  assert.deepEqual(message, snapshot);
  assert.equal(first.message.role, "assistant");
  assert.equal(first.message.stopReason, "length");
  assert.equal(first.message.content.length, 2);
  assert.equal(first.message.content[0].type, "text");
  assert.equal(first.message.content[0].textSignature, "sig");
  assert.equal(
    first.message.content[0].text,
    `clean prefix ${truncationMarker("dsml_leak")}`,
  );
  assert.deepEqual(first.message.content[1], toolCall);
  const serialized = JSON.stringify(first.message);
  assert.ok(!serialized.includes("DSML"));
  assert.ok(!serialized.includes("AFTER_SECRET"));
  assert.ok(!serialized.includes("LEAK_SECRET"));
});

test("DSML leak in thinking truncates and inserts a visible text marker", () => {
  const toolCall = { type: "toolCall", id: "c1", name: "x", arguments: {} };
  const message = assistant({
    content: [
      { type: "thinking", thinking: "plan <｜DSML｜> HIDDEN_TAIL", thinkingSignature: "ts" },
      { type: "text", text: "LATER_TEXT" },
      toolCall,
    ],
  });
  const first = assertIdempotent(message);
  assert.equal(first.truncated, true);
  assert.equal(first.truncationCode, "dsml_leak");
  assert.equal(first.message.content[0].type, "thinking");
  assert.equal(first.message.content[0].thinkingSignature, "ts");
  assert.equal(first.message.content[0].thinking, "plan ");
  assert.deepEqual(first.message.content[1], {
    type: "text",
    text: truncationMarker("dsml_leak"),
  });
  assert.deepEqual(first.message.content[2], toolCall);
  const serialized = JSON.stringify(first.message);
  assert.ok(!serialized.includes("DSML"));
  assert.ok(!serialized.includes("LATER_TEXT"));
});

test("DSML marker split across content blocks is detected at the earliest point", () => {
  const message = assistant({
    content: [
      { type: "text", text: "prefix <|DS" },
      { type: "thinking", thinking: "ML|> split leak TAIL" },
      { type: "text", text: "AFTER" },
    ],
  });
  const first = assertIdempotent(message);
  assert.equal(first.truncated, true);
  assert.equal(first.truncationCode, "dsml_leak");
  assert.equal(first.message.content.length, 1);
  assert.equal(
    first.message.content[0].text,
    `prefix ${truncationMarker("dsml_leak")}`,
  );
  assert.ok(!JSON.stringify(first.message).includes("split leak"));
});

test("DSML in a later block drops only later prose and keeps earlier blocks", () => {
  const message = assistant({
    content: [
      { type: "text", text: "earlier clean" },
      { type: "thinking", thinking: "mid <\u200BDSML> bad" },
      { type: "text", text: "after" },
    ],
  });
  const first = assertIdempotent(message);
  assert.equal(first.message.content.length, 3);
  assert.equal(first.message.content[0].text, "earlier clean");
  assert.equal(first.message.content[1].thinking, "mid ");
  assert.deepEqual(first.message.content[2], {
    type: "text",
    text: truncationMarker("dsml_leak"),
  });
});

test("trailing legal DSML prefix is not false-truncated", () => {
  assert.equal(isMarkerPrefix("<DS"), true);
  assert.equal(isMarkerPrefix("< / | DS"), true);
  assert.equal(isMarkerPrefix("<DSML"), true);
  assert.equal(isMarkerPrefix("<DSM"), true);
  assert.equal(isMarkerPrefix("<DX"), false);
  assert.equal(DSML_RE.test("hello <DS"), false);
  for (const text of ["hello <DS", "hello <|D", "hello < / DS", "hello DSML"]) {
    const message = assistant({ content: [{ type: "text", text }] });
    const result = assertIdempotent(message);
    assert.equal(result.changed, false);
    assert.equal(result.message, message);
  }
  assert.deepEqual(scanChunk("", "hello <DS", false), {
    out: "hello ",
    held: "<DS",
    leak: false,
  });
  assert.deepEqual(scanChunk("", "hello <DS", true), {
    out: "hello <DS",
    held: "",
    leak: false,
  });
});

test("DSML detection ignores legal mentions, comparisons, quotes, and code blocks", () => {
  const leakTag = ["<|", "DS", "ML", "|>"].join("");
  const legalTexts = [
    "if (count < DSML_LIMIT) return true;",
    "The DSML parser handles this.",
    `The doc shows "${leakTag}" as an example.`,
    `Use \`${leakTag}\` to start tool calls.`,
    `Example:\n\`\`\`\n${leakTag}LEAK_SECRET\n\`\`\`\n`,
    `> quoted ${leakTag} only\n`,
    `> quote ends with ${leakTag}`,
  ];
  for (const text of legalTexts) {
    const message = assistant({ content: [{ type: "text", text }] });
    const result = assertIdempotent(message);
    assert.equal(result.changed, false, text);
    assert.equal(result.message, message, text);
    assert.deepEqual(result.codes, [], text);
  }
  assert.equal(DSML_RE.test("if (count < DSML_LIMIT) return true;"), false);
  assert.equal(DSML_RE.test("The DSML parser handles this."), false);

  const real = assistant({
    content: [{ type: "text", text: `prefix ${leakTag}LEAK_SECRET` }],
  });
  const cleaned = assertIdempotent(real);
  assert.equal(cleaned.truncated, true);
  assert.equal(cleaned.truncationCode, "dsml_leak");
  assert.ok(!JSON.stringify(cleaned.message).includes("LEAK_SECRET"));
});

test("DSML opener followed by tool_calls and prose is not a leak or trailing leak", () => {
  const dsml = ["DS", "ML"].join("");
  const opener = ["<|", dsml, "|"].join("");
  const openerTag = opener + ">";
  const toolCalls = "tool_calls";
  const prose = "This is ordinary prose after the snippet.";
  for (const stop of ["", ">"]) {
    const text = opener + toolCalls + stop + "\n\n" + prose;
    const message = assistant({ content: [{ type: "text", text }] });
    const result = assertIdempotent(message);
    assert.equal(result.changed, false, stop);
    assert.equal(result.message.content[0].text, text, stop);
    assert.equal(hasTrailingDsmlLeakText(text), false, stop);
  }

  for (const trailing of [opener, `${opener}${toolCalls}`, openerTag, `${openerTag}${toolCalls}`]) {
    assert.equal(hasTrailingDsmlLeakText(`prefix ${trailing}`), true, trailing);
    assert.equal(hasTrailingDsmlLeakText(`prefix ${trailing}\n\n`), true, trailing);
  }
});

test("streaming scan keeps legal code and quotes intact while catching split leaks", () => {
  const leakTag = ["<|", "DS", "ML", "|>"].join("");
  const legalChunks = [
    "if (count < DS",
    "ML_LIMIT) { return \`<|",
    "DS",
    "ML|>\`; }\n",
    `\`\`\`\n${leakTag}\n\`\`\`\n`,
    `> quote "${leakTag}"\n`,
  ];
  let held = "";
  let out = "";
  for (const chunk of legalChunks) {
    const piece = scanChunk(held, chunk, false);
    assert.equal(piece.leak, false, chunk);
    out += piece.out;
    held = piece.held;
  }
  const final = scanChunk(held, "", true);
  assert.equal(final.leak, false);
  assert.equal(out + final.out, legalChunks.join(""));

  const prefix = "safe ";
  const full = prefix + leakTag + "LEAK_SECRET";
  for (let k = 1; k < full.length; k++) {
    const first = scanChunk("", full.slice(0, k), false);
    if (first.leak) {
      assert.equal(first.out, prefix, `split ${k}`);
      continue;
    }
    const second = scanChunk(first.held, full.slice(k), true);
    assert.equal(first.out + second.out, prefix, `split ${k}`);
    assert.equal(second.leak, true, `split ${k}`);
  }
});

test("garbled characters are removed up to the limit and truncate beyond it", () => {
  const removed = cleanAssistantMessage(assistant({
    content: [{ type: "text", text: "a\uFFFD\u0001b" }],
  }));
  assert.equal(removed.changed, true);
  assert.equal(removed.truncated, false);
  assert.equal(removed.message.content[0].text, "ab");
  assert.deepEqual(removed.codes, ["garbled_removed"]);
  assert.equal(cleanAssistantMessage(removed.message).changed, false);

  const truncatedMessage = assistant({
    content: [
      { type: "text", text: "clean\uFFFD" },
      { type: "text", text: "middle\u0001\uFFFDTAIL_SECRET" },
    ],
  });
  const cut = assertIdempotent(truncatedMessage);
  assert.equal(cut.changed, true);
  assert.equal(cut.truncated, true);
  assert.equal(cut.truncationCode, "garbled");
  assert.equal(cut.message.content.length, 2);
  assert.equal(cut.message.content[0].text, "clean");
  assert.equal(
    cut.message.content[1].text,
    `middle${truncationMarker("garbled")}`,
  );
  assert.ok(!JSON.stringify(cut.message).includes("TAIL_SECRET"));

  const zero = cleanAssistantMessage(
    assistant({ content: [{ type: "text", text: "abc\uFFFDtail" }] }),
    { garbledLimit: 0 },
  );
  assert.equal(zero.truncated, true);
  assert.equal(zero.truncationCode, "garbled");
  assert.equal(zero.message.content[0].text, `abc${truncationMarker("garbled")}`);
});

test("repetition loop is observed without truncation by default", () => {
  const phrase = "This is a repeated sentence for the loop test. ";
  const message = assistant({
    content: [{ type: "text", text: phrase.repeat(3) + "TAIL_SECRET" }],
  });
  const snapshot = structuredClone(message);
  const first = cleanAssistantMessage(message);
  assert.equal(first.changed, false);
  assert.equal(first.truncated, false);
  assert.equal(first.truncationCode, null);
  assert.deepEqual(first.codes, ["loop"]);
  assert.equal(first.message, message);
  assert.deepEqual(message, snapshot);
  assert.ok(!JSON.stringify(first.message).includes(truncationMarker("loop")));

  const invalid = cleanAssistantMessage(message, { loopMode: "bogus" });
  assert.equal(invalid.changed, false);
  assert.deepEqual(invalid.codes, ["loop"]);
});

test("6/8/12-word n-gram loops are observed without truncation by default", () => {
  for (const words of [
    ["alpha", "beta", "gamma", "delta", "epsilon", "zeta"],
    ["a1", "b2", "c3", "d4", "e5", "f6", "g7", "h8"],
    ["w1", "w2", "w3", "w4", "w5", "w6", "w7", "w8", "w9", "w10", "w11", "w12"],
  ]) {
    const phrase = `${words.join(" ")} `;
    const message = assistant({
      content: [{ type: "text", text: phrase.repeat(3) + "TAIL_SECRET" }],
    });
    const first = cleanAssistantMessage(message);
    assert.equal(first.changed, false, `n=${words.length}`);
    assert.equal(first.message, message);
    assert.deepEqual(first.codes, ["loop"]);
    assert.ok(!JSON.stringify(first.message).includes(truncationMarker("loop")));
  }
});

test("loopMode truncate truncates repeated sentences and n-gram loops", () => {
  const phrase = "This is a repeated sentence for the loop test. ";
  const sentence = assistant({
    content: [{ type: "text", text: phrase.repeat(3) + "TAIL_SECRET" }],
  });
  const first = assertIdempotent(sentence, { loopMode: "truncate" });
  assert.equal(first.truncated, true);
  assert.equal(first.truncationCode, "loop");
  assert.equal(first.message.content[0].text, `${phrase.repeat(2)}${truncationMarker("loop")}`);
  assert.ok(!JSON.stringify(first.message).includes("TAIL_SECRET"));

  for (const words of [
    ["alpha", "beta", "gamma", "delta", "epsilon", "zeta"],
    ["a1", "b2", "c3", "d4", "e5", "f6", "g7", "h8"],
    ["w1", "w2", "w3", "w4", "w5", "w6", "w7", "w8", "w9", "w10", "w11", "w12"],
  ]) {
    const ngramPhrase = `${words.join(" ")} `;
    const message = assistant({
      content: [{ type: "text", text: ngramPhrase.repeat(3) + "TAIL_SECRET" }],
    });
    const result = assertIdempotent(message, { loopMode: "truncate" });
    assert.equal(result.truncated, true, `n=${words.length}`);
    assert.equal(result.truncationCode, "loop");
    assert.equal(result.message.content[0].text, `${ngramPhrase.repeat(2)}${truncationMarker("loop")}`);
    assert.ok(!JSON.stringify(result.message).includes("TAIL_SECRET"));
  }
});

test("loop detection is observed across content blocks by default", () => {
  const phrase = "A repeated thought sentence long enough for detection. ";
  const message = assistant({
    content: [
      { type: "thinking", thinking: phrase.repeat(2) },
      { type: "thinking", thinking: phrase + "THINKING_TAIL" },
      { type: "text", text: "AFTER_THINKING" },
    ],
  });
  const snapshot = structuredClone(message);
  const first = cleanAssistantMessage(message);
  assert.equal(first.changed, false);
  assert.equal(first.truncated, false);
  assert.deepEqual(first.codes, ["loop"]);
  assert.equal(first.message, message);
  assert.deepEqual(message, snapshot);
});

test("loopMode truncate spans content blocks and reasoning blocks", () => {
  const phrase = "A repeated thought sentence long enough for detection. ";
  const message = assistant({
    content: [
      { type: "thinking", thinking: phrase.repeat(2) },
      { type: "thinking", thinking: phrase + "THINKING_TAIL" },
      { type: "text", text: "AFTER_THINKING" },
    ],
  });
  const first = assertIdempotent(message, { loopMode: "truncate" });
  assert.equal(first.truncated, true);
  assert.equal(first.truncationCode, "loop");
  assert.equal(first.message.content[0].thinking, phrase.repeat(2));
  assert.equal(first.message.content[1].thinking, "");
  assert.deepEqual(first.message.content[2], {
    type: "text",
    text: truncationMarker("loop"),
  });
  assert.ok(!JSON.stringify(first.message).includes("AFTER_THINKING"));
});

test("clean assistant message and non-assistant messages are unchanged", () => {
  const clean = assistant();
  const result = assertIdempotent(clean);
  assert.equal(result.changed, false);
  assert.equal(result.message, clean);
  assert.equal(result.codes.length, 0);

  for (const role of ["user", "toolResult", "custom", "system"]) {
    const message = {
      role,
      content: [{ type: "text", text: "leak <|DSML|> text" }],
    };
    const snapshot = structuredClone(message);
    const r = cleanAssistantMessage(message);
    assert.equal(r.changed, false);
    assert.equal(r.message, message);
    assert.deepEqual(message, snapshot);
  }
});

test("end state classification recognizes stop, silent stop, length, tool use, and failures", () => {
  assert.deepEqual(classifyAssistantEnd(assistant()), { kind: "stop", codes: [] });
  assert.deepEqual(
    classifyAssistantEnd(assistant({ content: [{ type: "text", text: "  " }] })),
    { kind: "stop", codes: ["silent_stop"] },
  );
  assert.deepEqual(
    classifyAssistantEnd(assistant({ content: [{ type: "thinking", thinking: "x" }] })),
    { kind: "stop", codes: ["silent_stop"] },
  );
  assert.deepEqual(
    classifyAssistantEnd(assistant({
      content: [{ type: "toolCall", id: "1", name: "x", arguments: {} }],
      stopReason: "stop",
    })),
    { kind: "stop", codes: [] },
  );
  assert.deepEqual(
    classifyAssistantEnd(assistant({ stopReason: "length", content: [{ type: "text", text: "x" }] })),
    { kind: "length", codes: ["truncated"] },
  );
  assert.deepEqual(
    classifyAssistantEnd(assistant({
      stopReason: "stop",
      rawStopReason: "max_tokens",
      content: [{ type: "text", text: "x" }],
    })),
    { kind: "length", codes: ["truncated"] },
  );
  assert.deepEqual(
    classifyAssistantEnd(assistant({
      content: [{ type: "toolCall", id: "1", name: "x", arguments: {} }],
      stopReason: "toolUse",
    })),
    { kind: "toolUse", codes: [] },
  );
  assert.deepEqual(
    classifyAssistantEnd(assistant({ stopReason: "toolUse" })),
    { kind: "toolUse", codes: ["bad_finish"] },
  );
  assert.deepEqual(
    classifyAssistantEnd(assistant({ stopReason: "aborted" })),
    { kind: "aborted", codes: ["finish_aborted"] },
  );
  assert.deepEqual(
    classifyAssistantEnd(assistant({ stopReason: "error" })),
    { kind: "error", codes: ["finish_error"] },
  );
  assert.deepEqual(
    classifyAssistantEnd(assistant({ stopReason: "deferred" })),
    { kind: "deferred", codes: ["bad_finish"] },
  );
  assert.deepEqual(
    classifyAssistantEnd(assistant({ stopReason: "weird" })),
    { kind: "unknown", codes: ["bad_finish"] },
  );
});

test("bad tool calls are classified but never modified", () => {
  const content = [
    { type: "toolCall", id: "1", name: "x", arguments: null },
    { type: "toolCall", id: "2", name: "", arguments: {} },
  ];
  assert.deepEqual(classifyToolCalls(content), ["tool_bad_json", "tool_unknown"]);
  assert.deepEqual(
    classifyToolCalls([{ type: "toolCall", id: "3", name: "known", arguments: {} }], {
      toolDefs: { known: { required: ["path"] } },
    }),
    ["tool_missing_required"],
  );
  const message = assistant({ content, stopReason: "toolUse" });
  const snapshot = structuredClone(message);
  const result = cleanAssistantMessage(message);
  assert.equal(result.changed, false);
  assert.deepEqual(result.message.content, snapshot.content);
});

test("classifyToolCalls allows null for optional fields", () => {
  const call = (args) => [{ type: "toolCall", id: "1", name: "known", arguments: args }];
  assert.deepEqual(
    classifyToolCalls(call({ path: "a", limit: null }), {
      toolDefs: { known: { required: ["path"] } },
    }),
    [],
  );
  assert.deepEqual(
    classifyToolCalls(call({ path: "a", limit: null }), {
      toolDefs: {
        known: {
          required: ["path"],
          properties: { limit: { type: ["number", "null"] } },
        },
      },
    }),
    [],
  );
});

test("classifyToolCalls allows null for required nullable fields", () => {
  const call = [{ type: "toolCall", id: "1", name: "known", arguments: { value: null } }];
  const defs = [
    { nullable: ["value"] },
    { allowNull: ["value"] },
    { nullable: { value: true } },
    { allowNull: { value: true } },
    { properties: { value: { type: ["string", "null"] } } },
    { properties: { value: { nullable: true } } },
    { properties: { value: { allowNull: true } } },
    { properties: { value: { const: null } } },
    { properties: { value: { enum: ["a", null] } } },
    { properties: { value: { anyOf: [{ type: "string" }, { const: null }] } } },
    { properties: { value: { oneOf: [{ type: "string" }, { type: "null" }] } } },
  ];
  for (const extra of defs) {
    const toolDefs = { known: { required: ["value"], ...extra } };
    assert.deepEqual(classifyToolCalls(call, { toolDefs }), [], JSON.stringify(extra));
  }
});

test("classifyToolCalls reports null for required non-nullable fields", () => {
  const call = [{ type: "toolCall", id: "1", name: "known", arguments: { path: null } }];
  assert.deepEqual(
    classifyToolCalls(call, { toolDefs: { known: { required: ["path"] } } }),
    ["tool_missing_required"],
  );
  assert.deepEqual(
    classifyToolCalls(call, {
      toolDefs: { known: { required: ["path"], properties: { path: { type: "string" } } } },
    }),
    ["tool_missing_required"],
  );
});

test("classifyToolCalls reports missing or undefined required fields", () => {
  const toolDefs = { known: { required: ["path"] } };
  const missing = [{ type: "toolCall", id: "1", name: "known", arguments: {} }];
  assert.deepEqual(classifyToolCalls(missing, { toolDefs }), ["tool_missing_required"]);
  const undefinedValue = [
    { type: "toolCall", id: "1", name: "known", arguments: { path: undefined } },
  ];
  assert.deepEqual(classifyToolCalls(undefinedValue, { toolDefs }), ["tool_missing_required"]);
});

test("message_end handler bypasses non-assistant messages without logging", () => {
  const handler = setup();
  for (const role of ["user", "toolResult", "custom"]) {
    const dir = freshAgentDir();
    withEnv(dir, () => {
      const result = handler({
        type: "message_end",
        message: { role, content: [{ type: "text", text: "leak <|DSML|> BODY" }] },
      });
      assert.equal(result, undefined);
      assert.deepEqual(readLog(dir), []);
    });
  }
});

test("message_end handler returns undefined for clean assistant messages", () => {
  const handler = setup();
  const dir = freshAgentDir();
  withEnv(dir, () => {
    const message = assistant();
    const result = handler({ type: "message_end", message });
    assert.equal(result, undefined);
    assert.deepEqual(readLog(dir), []);
  });
});

test("message_end handler cleans, logs metadata without body, and is idempotent", () => {
  const handler = setup();
  const dir = freshAgentDir();
  const message = assistant({
    content: [{ type: "text", text: "prefix <|DSML|> BODY_SECRET" }],
    model: "model-x",
    provider: "provider-x",
  });
  withEnv(dir, () => {
    const result = handler({ type: "message_end", message });
    assert.equal(result.message.role, "assistant");
    assert.equal(result.message.stopReason, "stop");
    assert.ok(result.message.content[0].text.includes(truncationMarker("dsml_leak")));
    const logText = readFileSync(join(dir, "pi-peak-warden.jsonl"), "utf8");
    const lines = logText.trim().split("\n");
    assert.equal(lines.length, 1);
    assert.ok(!logText.includes("BODY_SECRET"));
    assert.ok(!logText.includes("DSML"));
    const record = JSON.parse(lines[0]);
    assert.equal(record.code, "dsml_leak");
    assert.equal(record.status, "cleaned");
    assert.equal(record.model, "model-x");
    assert.equal(record.provider, "provider-x");
    assert.ok(!Number.isNaN(Date.parse(record.time)));
    assert.ok(!JSON.stringify(record).includes("prefix"));

    const second = handler({ type: "message_end", message: result.message });
    assert.equal(second, undefined);
    assert.equal(readFileSync(join(dir, "pi-peak-warden.jsonl"), "utf8").trim().split("\n").length, 1);
  });
});

test("message_end handler logs classification only for anomalous endings", () => {
  const handler = setup();
  const dir = freshAgentDir();
  withEnv(dir, () => {
    const message = assistant({ content: [], stopReason: "stop" });
    const result = handler({ type: "message_end", message });
    assert.equal(result, undefined);
    const records = readLog(dir);
    assert.equal(records.length, 1);
    assert.equal(records[0].code, "silent_stop");
    assert.equal(records[0].status, "logged");
    assert.equal(records[0].model, "mock-model");
    assert.equal(records[0].provider, "mock-provider");
  });
});

test("message_end handler logs bad tool calls without rewriting the message", () => {
  const handler = setup();
  const dir = freshAgentDir();
  withEnv(dir, () => {
    const message = assistant({
      content: [{ type: "toolCall", id: "bad", name: "x", arguments: [] }],
      stopReason: "toolUse",
    });
    const result = handler({ type: "message_end", message });
    assert.equal(result, undefined);
    const records = readLog(dir);
    assert.equal(records.length, 1);
    assert.equal(records[0].code, "tool_bad_json");
    assert.equal(records[0].status, "logged");
  });
});

test("message_end logs loop hits without changing the message by default", () => {
  const handler = setup();
  const dir = freshAgentDir();
  const phrase = "This is a repeated sentence for the loop test. ";
  const message = assistant({
    content: [{ type: "text", text: phrase.repeat(3) + "LOOP_BODY_SECRET" }],
  });
  const snapshot = structuredClone(message);
  withEnv(dir, () => {
    const result = handler({ type: "message_end", message });
    assert.equal(result, undefined);
    assert.deepEqual(message, snapshot);
    assert.ok(!JSON.stringify(message).includes(truncationMarker("loop")));
    const logText = readFileSync(join(dir, "pi-peak-warden.jsonl"), "utf8");
    assert.ok(!logText.includes("LOOP_BODY_SECRET"));
    assert.ok(!logText.includes("repeated sentence"));
    const records = readLog(dir);
    assert.equal(records.length, 1);
    assert.equal(records[0].code, "loop");
    assert.equal(records[0].status, "logged");
  });
});

test("message_end truncates loop hits only when loopMode is explicitly truncate", () => {
  const handler = setup();
  const dir = freshAgentDir();
  writeFileSync(join(dir, "pi-peak-warden.json"), JSON.stringify({ loopMode: "truncate" }));
  const phrase = "This is a repeated sentence for the loop test. ";
  const message = assistant({
    content: [{ type: "text", text: phrase.repeat(3) + "LOOP_BODY_SECRET" }],
  });
  withEnv(dir, () => {
    const result = handler({ type: "message_end", message });
    assert.ok(result && result.message);
    assert.equal(result.message.content[0].text, `${phrase.repeat(2)}${truncationMarker("loop")}`);
    assert.ok(!JSON.stringify(result.message).includes("LOOP_BODY_SECRET"));
    const records = readLog(dir);
    assert.equal(records.length, 1);
    assert.equal(records[0].code, "loop");
    assert.equal(records[0].status, "cleaned");
  });
});

test("loadConfig accepts valid loopMode values and ignores invalid ones", () => {
  const dir = freshAgentDir();
  assert.deepEqual(loadConfig(dir), {});
  writeFileSync(join(dir, "pi-peak-warden.json"), JSON.stringify({ loopMode: "truncate" }));
  assert.equal(loadConfig(dir).loopMode, "truncate");
  writeFileSync(join(dir, "pi-peak-warden.json"), JSON.stringify({ loopMode: "observe" }));
  assert.equal(loadConfig(dir).loopMode, "observe");
  writeFileSync(
    join(dir, "pi-peak-warden.json"),
    JSON.stringify({ loopMode: "invalid", garbledLimit: 1 }),
  );
  assert.deepEqual(loadConfig(dir), { garbledLimit: 1 });
});

test("garbledLimit configuration is read from the agent config file", () => {
  const handler = setup();
  const dir = freshAgentDir();
  writeFileSync(join(dir, "pi-peak-warden.json"), JSON.stringify({ garbledLimit: 1 }));
  withEnv(dir, () => {
    const message = assistant({
      content: [{ type: "text", text: "ab\uFFFD\uFFFDcd" }],
    });
    const result = handler({ type: "message_end", message });
    assert.equal(result.message.content[0].text, `ab${truncationMarker("garbled")}`);
    const records = readLog(dir);
    assert.equal(records[0].code, "garbled");
    assert.equal(records[0].status, "cleaned");
  });
});

test("handler internal errors fail open and log a single error record without body", () => {
  const handler = setup();
  const dir = freshAgentDir();
  withEnv(dir, () => {
    const message = {
      role: "assistant",
      model: "m",
      provider: "p",
    };
    Object.defineProperty(message, "content", {
      get() {
        throw new Error("boom BODY_SECRET");
      },
    });
    let result;
    assert.doesNotThrow(() => {
      result = handler({ type: "message_end", message });
    });
    assert.equal(result, undefined);
    const records = readLog(dir);
    assert.equal(records.length, 1);
    assert.equal(records[0].code, "internal_error");
    assert.equal(records[0].status, "error");
    assert.ok(!JSON.stringify(records[0]).includes("BODY_SECRET"));
    assert.ok(!JSON.stringify(records[0]).includes("boom"));
  });
});

test("log write failure never blocks message replacement", () => {
  const handler = setup();
  const dir = freshAgentDir();
  const blocker = join(dir, "not-a-dir");
  writeFileSync(blocker, "x");
  const errors = [];
  const originalError = console.error;
  console.error = (...args) => errors.push(args.join(" "));
  try {
    withEnv(blocker, () => {
      const message = assistant({
        content: [{ type: "text", text: "bad <|DSML|> BODY_SECRET" }],
      });
      const result = handler({ type: "message_end", message });
      assert.ok(result && result.message);
      assert.ok(result.message.content[0].text.includes(truncationMarker("dsml_leak")));
    });
  } finally {
    console.error = originalError;
  }
  assert.ok(errors.length >= 1);
  assert.equal(errors.length, 1);
  assert.ok(!errors[0].includes("BODY_SECRET"));
  assert.ok(!errors[0].includes("\n"));
});
