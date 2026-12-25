import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
  classifyAssistantEnd,
  classifyToolCalls,
  cleanAssistantMessage,
  normalizeStopKind,
} from "../lib/message-guard.ts";
import {
  hasToolCalls,
  hasTrailingDsmlLeak,
  maxRescueAttemptsOf,
  rescueMessageContentOf,
} from "../lib/turn-rescue.ts";

export const CONFIG_FILENAME = "pi-peak-warden.json";
export const LOG_FILENAME = "pi-peak-warden.jsonl";

export function resolveAgentDir() {
  const env = process.env.PI_CODING_AGENT_DIR;
  if (typeof env === "string" && env.trim() !== "") return env;
  return join(homedir(), ".pi", "agent");
}

export function loadConfig(agentDir) {
  try {
    const raw = JSON.parse(readFileSync(join(agentDir, CONFIG_FILENAME), "utf8"));
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
    const config = {};
    if (typeof raw.garbledLimit === "number" && Number.isFinite(raw.garbledLimit) && raw.garbledLimit >= 0) {
      config.garbledLimit = raw.garbledLimit;
    }
    if (typeof raw.maxRescueAttempts === "number" && Number.isFinite(raw.maxRescueAttempts) && raw.maxRescueAttempts >= 0) {
      config.maxRescueAttempts = Math.floor(raw.maxRescueAttempts);
    }
    if (typeof raw.continuationText === "string" && raw.continuationText.trim() !== "") {
      config.continuationText = raw.continuationText;
    }
    if (raw.loopMode === "observe" || raw.loopMode === "truncate") {
      config.loopMode = raw.loopMode;
    }
    return config;
  } catch {
    return {};
  }
}

function safeText(value) {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function readMeta(message, ctx) {
  let model;
  let provider;
  try {
    model = safeText(message && message.model);
    if (!model && ctx && ctx.model && typeof ctx.model.id === "string") model = safeText(ctx.model.id);
  } catch {
    model = undefined;
  }
  try {
    provider = safeText(message && message.provider);
    if (!provider && ctx && ctx.model && typeof ctx.model.provider === "string") {
      provider = safeText(ctx.model.provider);
    }
  } catch {
    provider = undefined;
  }
  return { model, provider };
}

function buildRecord(status, code, codes, meta) {
  const record = {
    time: new Date().toISOString(),
    code,
    status,
  };
  if (meta.model !== undefined) record.model = meta.model;
  if (meta.provider !== undefined) record.provider = meta.provider;
  if (Array.isArray(codes) && codes.length > 1) record.codes = codes;
  return record;
}

function buildTurnEndRecord(kind, status, code, attempt, meta) {
  const record = {
    time: new Date().toISOString(),
    kind,
    code,
    attempt,
    status,
  };
  if (meta.model !== undefined) record.model = meta.model;
  if (meta.provider !== undefined) record.provider = meta.provider;
  return record;
}

function appendLog(logPath, record) {
  try {
    mkdirSync(dirname(logPath), { recursive: true });
    appendFileSync(logPath, `${JSON.stringify(record)}\n`, "utf8");
  } catch {
    try {
      console.error(`[pi-peak-warden] log_write_failed code=${typeof record.code === "string" ? record.code : "unknown"}`);
    } catch {}
  }
}

export default function piPeakWarden(pi) {
  let rescueAttempts = 0;
  let userIntervened = false;

  pi.on("session_start", () => {
    rescueAttempts = 0;
    userIntervened = false;
  });

  pi.on("input", (event, ctx) => {
    try {
      if (!event || typeof event !== "object") return;
      if (event.source === "extension") return;
      const midRun = event.streamingBehavior !== undefined || (ctx && typeof ctx.isIdle === "function" && ctx.isIdle() === false);
      rescueAttempts = 0;
      if (midRun) userIntervened = true;
    } catch {}
  });

  pi.on("turn_end", (event, ctx) => {
    let logPath = null;
    try {
      logPath = join(resolveAgentDir(), LOG_FILENAME);
    } catch {}

    let meta = {};
    try {
      meta = readMeta(event && event.message, ctx);
    } catch {}

    try {
      if (!event || typeof event !== "object") return;
      const message = event.message;
      if (!message || typeof message !== "object" || message.role !== "assistant") return;

      const config = loadConfig(resolveAgentDir());
      const maxAttempts = maxRescueAttemptsOf(config);
      const toolResults = Array.isArray(event.toolResults) ? event.toolResults : [];
      const outcome = typeof event.outcome === "string" ? event.outcome : "completed";
      const stopKind = normalizeStopKind(message.stopReason, message.rawStopReason);
      const pendingMessages =
        (event.context && Array.isArray(event.context.pendingMessages) && event.context.pendingMessages.length > 0) ||
        (ctx && typeof ctx.hasPendingMessages === "function" && ctx.hasPendingMessages());
      const aborted = outcome === "aborted" || stopKind === "aborted" || Boolean(ctx && ctx.signal && ctx.signal.aborted);

      if (userIntervened || pendingMessages) {
        rescueAttempts = 0;
        userIntervened = false;
        return;
      }

      const hasTools = toolResults.length > 0 || hasToolCalls(message);
      if (hasTools) {
        rescueAttempts = 0;
        return;
      }

      if (aborted || outcome === "error" || stopKind !== "stop") return;
      if (!hasTrailingDsmlLeak(message)) {
        rescueAttempts = 0;
        return;
      }

      if (maxAttempts === 0) {
        if (logPath) appendLog(logPath, buildTurnEndRecord("turn_end_rescue", "disabled", "dsml_leak", rescueAttempts, meta));
        return;
      }

      if (rescueAttempts >= maxAttempts) {
        if (logPath) appendLog(logPath, buildTurnEndRecord("give_up", "exhausted", "dsml_leak", rescueAttempts, meta));
        return;
      }

      rescueAttempts += 1;
      const continuationContent = rescueMessageContentOf(config);
      if (logPath) appendLog(logPath, buildTurnEndRecord("turn_end_rescue", "sent", "dsml_leak", rescueAttempts, meta));
      const entries = Array.isArray(event.entries) ? event.entries : [];
      return {
        entries: [
          ...entries,
          {
            type: "custom_message",
            customType: "pi-peak-warden-rescue",
            content: continuationContent,
            display: false,
            details: { code: "dsml_leak", attempt: rescueAttempts },
          },
        ],
        continue: true,
      };
    } catch (error) {
      const record = buildTurnEndRecord("error", "error", "internal_error", rescueAttempts, meta);
      if (error && typeof error === "object" && typeof error.name === "string" && error.name) {
        record.errorName = error.name;
      }
      if (logPath) appendLog(logPath, record);
      else {
        try {
          console.error("[pi-peak-warden] log_write_failed code=internal_error");
        } catch {}
      }
      return;
    }
  });

  pi.on("message_end", (event, ctx) => {
    let logPath = null;
    try {
      logPath = join(resolveAgentDir(), LOG_FILENAME);
    } catch {}

    try {
      if (!event || typeof event !== "object") return;
      const message = event.message;
      if (!message || typeof message !== "object" || message.role !== "assistant") return;

      const config = loadConfig(resolveAgentDir());
      const cleaned = cleanAssistantMessage(message, config);
      const ending = classifyAssistantEnd(message);
      const toolCodes = classifyToolCalls(message.content);
      const codes = [];
      for (const code of [...cleaned.codes, ...ending.codes, ...toolCodes]) {
        if (!codes.includes(code)) codes.push(code);
      }
      if (codes.length === 0) return;

      const meta = readMeta(message, ctx);
      const status = cleaned.changed ? "cleaned" : "logged";
      const code = cleaned.truncationCode || codes[0];
      if (logPath) appendLog(logPath, buildRecord(status, code, codes, meta));
      if (cleaned.changed) return { message: cleaned.message };
    } catch (error) {
      let meta = {};
      try {
        meta = readMeta(event && event.message, ctx);
      } catch {}
      const record = buildRecord("error", "internal_error", [], meta);
      if (error && typeof error === "object" && typeof error.name === "string" && error.name) {
        record.errorName = error.name;
      }
      if (logPath) appendLog(logPath, record);
      else {
        try {
          console.error("[pi-peak-warden] log_write_failed code=internal_error");
        } catch {}
      }
    }
  });
}
