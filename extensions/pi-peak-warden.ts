import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
  classifyAssistantEnd,
  classifyToolCalls,
  cleanAssistantMessage,
} from "../lib/message-guard.ts";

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
