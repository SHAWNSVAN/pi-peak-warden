import { DSML_RE, truncationMarker } from "./text-guard.ts";

export const DEFAULT_CONTINUATION_TEXT = "请继续下一步。";
export const AGENT_DISPATCH_MARKER = "[AGENT-DISPATCH]";
export const DEFAULT_MAX_RESCUE_ATTEMPTS = 3;
const TRAILING_WINDOW_CHARS = 200;

export function maxRescueAttemptsOf(options) {
  const v = options && options.maxRescueAttempts;
  if (typeof v === "number" && Number.isFinite(v) && v >= 0) return Math.floor(v);
  return DEFAULT_MAX_RESCUE_ATTEMPTS;
}

export function continuationTextOf(options) {
  const v = options && options.continuationText;
  if (typeof v === "string" && v.trim().length > 0) return v.trim();
  return DEFAULT_CONTINUATION_TEXT;
}

export function rescueMessageContentOf(options) {
  return `${AGENT_DISPATCH_MARKER} ${continuationTextOf(options)}`;
}

function textualContent(message) {
  const content = message && message.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  let combined = "";
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    if (block.type === "text" && typeof block.text === "string") combined += block.text;
    else if (block.type === "thinking" && typeof block.thinking === "string") combined += block.thinking;
  }
  return combined;
}

export function hasToolCalls(message) {
  const content = message && message.content;
  if (!Array.isArray(content)) return false;
  return content.some((block) => block && typeof block === "object" && block.type === "toolCall");
}

export function hasTrailingDsmlLeak(message) {
  if (!message || typeof message !== "object" || message.role !== "assistant") return false;
  const combined = textualContent(message);
  const trimmed = combined.replace(/\s+$/u, "");
  if (!trimmed) return false;
  const marker = truncationMarker("dsml_leak");
  if (trimmed.endsWith(marker)) return true;
  const tail = trimmed.slice(-TRAILING_WINDOW_CHARS);
  DSML_RE.lastIndex = 0;
  return DSML_RE.test(tail);
}
