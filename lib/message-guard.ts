import {
  createDegenerationDetector,
  findDsmlLeaks,
  garbledLimitOf,
  isGarbledChar,
  truncationMarker,
} from "./text-guard.ts";

function isPlainObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function metadataAllowsNull(meta, key) {
  if (Array.isArray(meta)) return meta.includes(key);
  if (isPlainObject(meta)) return meta[key] === true;
  return false;
}

function schemaAllowsNull(schema) {
  if (!isPlainObject(schema)) return false;
  if (schema.type === "null") return true;
  if (Array.isArray(schema.type) && schema.type.includes("null")) return true;
  if (schema.nullable === true || schema.allowNull === true) return true;
  if (schema.const === null) return true;
  if (Array.isArray(schema.enum) && schema.enum.includes(null)) return true;
  for (const key of ["anyOf", "oneOf"]) {
    if (Array.isArray(schema[key]) && schema[key].some(schemaAllowsNull)) return true;
  }
  return false;
}

function defAllowsNull(def, key) {
  if (!isPlainObject(def)) return false;
  if (metadataAllowsNull(def.nullable, key)) return true;
  if (metadataAllowsNull(def.allowNull, key)) return true;
  if (isPlainObject(def.properties) && schemaAllowsNull(def.properties[key])) return true;
  return false;
}

function addCode(codes, code) {
  if (!codes.includes(code)) codes.push(code);
}

function removeGarbled(text) {
  let out = "";
  let removed = false;
  for (const ch of text) {
    if (isGarbledChar(ch)) {
      removed = true;
      continue;
    }
    out += ch;
  }
  return { text: out, removed };
}

function mapCombinedOffset(segments, offset) {
  for (const seg of segments) {
    if (offset < seg.combinedStart + seg.text.length) {
      return { blockIndex: seg.blockIndex, local: offset - seg.combinedStart };
    }
    if (offset === seg.combinedStart + seg.text.length) continue;
  }
  const last = segments[segments.length - 1];
  return { blockIndex: last.blockIndex, local: last.text.length };
}

function mapDetectorOffset(records, offset) {
  for (const rec of records) {
    if (offset < rec.end) {
      return { blockIndex: rec.blockIndex, local: offset - rec.start };
    }
    if (offset === rec.end) continue;
  }
  const last = records[records.length - 1];
  return { blockIndex: last.blockIndex, local: last.end - last.start };
}

function pickEarliest(a, b) {
  if (!a) return b;
  if (!b) return a;
  if (a.blockIndex !== b.blockIndex) return a.blockIndex < b.blockIndex ? a : b;
  if (a.local !== b.local) return a.local < b.local ? a : b;
  return a.priority <= b.priority ? a : b;
}

function loopModeOf(options) {
  return options && options.loopMode === "truncate" ? "truncate" : "observe";
}

function blockKind(block) {
  if (!block || typeof block !== "object") return null;
  if (block.type === "text" && typeof block.text === "string") return "text";
  if (block.type === "thinking" && typeof block.thinking === "string") return "thinking";
  return null;
}

function textField(block, kind) {
  return kind === "text" ? block.text : block.thinking;
}

function withTextField(block, kind, value) {
  return kind === "text" ? { ...block, text: value } : { ...block, thinking: value };
}

export function cleanAssistantMessage(message, options) {
  if (!isPlainObject(message) || message.role !== "assistant") {
    return {
      message,
      changed: false,
      truncated: false,
      truncationCode: null,
      codes: [],
    };
  }
  const content = Array.isArray(message.content) ? message.content : null;
  if (!content) {
    return {
      message,
      changed: false,
      truncated: false,
      truncationCode: null,
      codes: [],
    };
  }

  const limit = garbledLimitOf(options || {});
  const loopMode = loopModeOf(options || {});
  const segments = [];
  const kindByIndex = new Map();
  let combined = "";

  for (let i = 0; i < content.length; i++) {
    const block = content[i];
    const kind = blockKind(block);
    if (!kind) continue;
    kindByIndex.set(i, kind);
    const text = textField(block, kind);
    segments.push({
      blockIndex: i,
      kind,
      text,
      combinedStart: combined.length,
    });
    combined += text;
  }

  let cut = null;
  const dsmlLeaks = findDsmlLeaks(combined);
  if (dsmlLeaks.length > 0) {
    const at = mapCombinedOffset(segments, dsmlLeaks[0].index);
    cut = pickEarliest(cut, {
      code: "dsml_leak",
      priority: 0,
      blockIndex: at.blockIndex,
      local: at.local,
    });
  }

  let garbledCount = 0;
  let garbledCut = null;
  for (const seg of segments) {
    let local = 0;
    for (const ch of seg.text) {
      if (isGarbledChar(ch)) {
        garbledCount++;
        if (garbledCount > limit) {
          garbledCut = { blockIndex: seg.blockIndex, local };
          break;
        }
      }
      local += ch.length;
    }
    if (garbledCut) break;
  }
  if (garbledCut) {
    cut = pickEarliest(cut, {
      code: "garbled",
      priority: 1,
      blockIndex: garbledCut.blockIndex,
      local: garbledCut.local,
    });
  }

  let loopCut = null;
  const detectors = {
    text: { det: createDegenerationDetector(), records: [], offset: 0, found: null },
    thinking: { det: createDegenerationDetector(), records: [], offset: 0, found: null },
  };
  for (const seg of segments) {
    const state = detectors[seg.kind];
    if (state.found) continue;
    state.records.push({
      blockIndex: seg.blockIndex,
      start: state.offset,
      end: state.offset + seg.text.length,
    });
    const res = state.det.feed(seg.text);
    state.offset += seg.text.length;
    if (res.triggered) {
      const at = mapDetectorOffset(state.records, res.cutPos);
      state.found = {
        code: "loop",
        priority: 2,
        blockIndex: at.blockIndex,
        local: at.local,
      };
      loopCut = pickEarliest(loopCut, state.found);
    }
  }
  for (const state of Object.values(detectors)) {
    if (state.found || state.records.length === 0) continue;
    const res = state.det.flush();
    if (!res.triggered) continue;
    const at = mapDetectorOffset(state.records, res.cutPos);
    state.found = {
      code: "loop",
      priority: 2,
      blockIndex: at.blockIndex,
      local: at.local,
    };
    loopCut = pickEarliest(loopCut, state.found);
  }
  if (loopCut && loopMode === "truncate") cut = pickEarliest(cut, loopCut);

  const codes = [];
  let changed = false;
  let removedAny = false;
  const nextContent = [];

  if (!cut) {
    for (let i = 0; i < content.length; i++) {
      const block = content[i];
      const kind = kindByIndex.get(i);
      if (!kind) {
        nextContent.push(block);
        continue;
      }
      const raw = textField(block, kind);
      const cleaned = removeGarbled(raw);
      if (cleaned.removed) {
        removedAny = true;
        changed = true;
        nextContent.push(withTextField(block, kind, cleaned.text));
      } else {
        nextContent.push(block);
      }
    }
    if (removedAny) addCode(codes, "garbled_removed");
  } else {
    changed = true;
    addCode(codes, cut.code);
    for (let i = 0; i < content.length; i++) {
      const block = content[i];
      const kind = kindByIndex.get(i);
      if (i < cut.blockIndex) {
        if (!kind) {
          nextContent.push(block);
          continue;
        }
        const raw = textField(block, kind);
        const cleaned = removeGarbled(raw);
        if (cleaned.removed) {
          removedAny = true;
          nextContent.push(withTextField(block, kind, cleaned.text));
        } else {
          nextContent.push(block);
        }
        continue;
      }
      if (i === cut.blockIndex) {
        const raw = textField(block, kind);
        const local = Math.max(0, Math.min(cut.local, raw.length));
        const cleanedPrefix = removeGarbled(raw.slice(0, local));
        if (cleanedPrefix.removed) removedAny = true;
        const marker = truncationMarker(cut.code);
        if (kind === "text") {
          nextContent.push(withTextField(block, kind, cleanedPrefix.text + marker));
        } else {
          nextContent.push(withTextField(block, kind, cleanedPrefix.text));
          nextContent.push({ type: "text", text: marker });
        }
        continue;
      }
      if (kind) continue;
      nextContent.push(block);
    }
    if (removedAny && cut.code !== "garbled") addCode(codes, "garbled_removed");
  }
  if (loopCut) addCode(codes, "loop");

  return {
    message: changed ? { ...message, content: nextContent } : message,
    changed,
    truncated: Boolean(cut),
    truncationCode: cut ? cut.code : null,
    codes,
  };
}

function contentHasVisibleText(content) {
  if (typeof content === "string") return /\S/.test(content);
  if (!Array.isArray(content)) return false;
  for (const block of content) {
    if (block && block.type === "text" && typeof block.text === "string" && /\S/.test(block.text)) {
      return true;
    }
  }
  return false;
}

function contentHasToolCall(content) {
  if (!Array.isArray(content)) return false;
  return content.some((block) => block && typeof block === "object" && block.type === "toolCall");
}

export function normalizeStopKind(stopReason, rawStopReason) {
  const stop = typeof stopReason === "string" ? stopReason.trim().toLowerCase() : "";
  const raw = typeof rawStopReason === "string" ? rawStopReason.trim().toLowerCase() : "";
  if (stop === "error" || raw === "error") return "error";
  if (stop === "aborted" || raw === "aborted") return "aborted";
  if (
    stop === "length" ||
    stop === "max_tokens" ||
    stop === "max-tokens" ||
    stop === "max_output_tokens" ||
    raw === "length" ||
    raw === "max_tokens" ||
    raw === "max-tokens" ||
    raw === "max_output_tokens"
  ) {
    return "length";
  }
  if (
    stop === "tooluse" ||
    stop === "tool_use" ||
    stop === "tool_calls" ||
    stop === "toolcalls" ||
    stop === "function_call" ||
    raw === "tool_use" ||
    raw === "tool_calls" ||
    raw === "toolcalls" ||
    raw === "function_call"
  ) {
    return "toolUse";
  }
  if (
    stop === "stop" ||
    stop === "end_turn" ||
    stop === "stop_sequence" ||
    raw === "stop" ||
    raw === "end_turn" ||
    raw === "stop_sequence"
  ) {
    return "stop";
  }
  if (stop === "deferred") return "deferred";
  if (stop === "pending") return "pending";
  return "unknown";
}

export function classifyAssistantEnd(message) {
  const kind = normalizeStopKind(message && message.stopReason, message && message.rawStopReason);
  const content = message && message.content;
  const visible = contentHasVisibleText(content);
  const hasTools = contentHasToolCall(content);
  const codes = [];
  if (kind === "length") {
    addCode(codes, "truncated");
  } else if (kind === "stop") {
    if (!hasTools && !visible) addCode(codes, "silent_stop");
  } else if (kind === "toolUse") {
    if (!hasTools) addCode(codes, "bad_finish");
  } else if (kind === "error") {
    addCode(codes, "finish_error");
  } else if (kind === "aborted") {
    addCode(codes, "finish_aborted");
  } else {
    addCode(codes, "bad_finish");
  }
  return { kind, codes };
}

export function classifyToolCalls(content, options) {
  const codes = [];
  if (!Array.isArray(content)) return codes;
  const defs = options && isPlainObject(options.toolDefs) ? options.toolDefs : null;
  for (const block of content) {
    if (!block || typeof block !== "object" || block.type !== "toolCall") continue;
    if (!isPlainObject(block.arguments)) {
      addCode(codes, "tool_bad_json");
      continue;
    }
    const name = block.name;
    if (typeof name !== "string" || name.trim() === "") {
      addCode(codes, "tool_unknown");
      continue;
    }
    if (defs && !Object.prototype.hasOwnProperty.call(defs, name)) {
      addCode(codes, "tool_unknown");
      continue;
    }
    if (defs && Object.prototype.hasOwnProperty.call(defs, name)) {
      const def = defs[name];
      const required = def && Array.isArray(def.required) ? def.required : [];
      for (const key of required) {
        if (
          !Object.prototype.hasOwnProperty.call(block.arguments, key) ||
          block.arguments[key] === undefined
        ) {
          addCode(codes, "tool_missing_required");
          break;
        }
        if (block.arguments[key] === null && !defAllowsNull(def, key)) {
          addCode(codes, "tool_missing_required");
          break;
        }
      }
    }
  }
  return codes;
}
