export const DSML_RE = /<\s*\/?\s*[\u200B-\u200D\uFEFF]*[\uFF5C|]?\s*DSML(?:\s*[|\uFF5C]?\s*\/?\s*>|\s*[|\uFF5C]\s*(?=[\p{L}\p{N}_]))/iu;
const TRAILING_DSML_TAG_RE = /<\s*\/?\s*[\u200B-\u200D\uFEFF]*[\uFF5C|]?\s*DSML\s*[|\uFF5C]?\s*\/?\s*>\s*$/iu;
const TRAILING_DSML_OPEN_RE = /<\s*\/?\s*[\u200B-\u200D\uFEFF]*[\uFF5C|]?\s*DSML\s*[|\uFF5C]\s*(?=[\p{L}\p{N}_])/iu;
const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})/;
const FENCE_CLOSE_RE = /^ {0,3}(`{3,}|~{3,})\s*$/;
const BLOCKQUOTE_RE = /^ {0,3}>/;
const QUOTE_PAIRS = { '"': '"', '\u201C': '\u201D', '\u300C': '\u300D', '\u300E': '\u300F' };
export const TRUNCATION_MARKER_PREFIX = "[pi-peak-warden: truncated:";
export const HOLD_MAX_CHARS = 24;
export const HOLD_MAX_BYTES = 96;

const WS_RE = /\s/;
const ZERO_WIDTH_RE = /[\u200B-\u200D\uFEFF]/;
const DSML_TARGET = "DSML";
const BAD_CHAR_RE = /^[\uFFFD\u0000-\u0008\u000B\u000C\u000E-\u001F]$/;
const WORD_CHAR_RE = /^[\p{L}\p{N}_]$/u;
const SENTENCE_PUNCT_RE = /^[.!?\u2026]$/;
const NGRAM_SIZES = [6, 8, 12];

export function truncationMarker(code) {
  return `${TRUNCATION_MARKER_PREFIX}${code}]`;
}

export function codePointLength(s) {
  let count = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
      const d = s.charCodeAt(i + 1);
      if (d >= 0xdc00 && d <= 0xdfff) i++;
    }
    count++;
  }
  return count;
}

export function utf8ByteLength(s) {
  let bytes = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x80) {
      bytes += 1;
    } else if (c < 0x800) {
      bytes += 2;
    } else if (c >= 0xd800 && c <= 0xdbff) {
      if (i + 1 < s.length) {
        const d = s.charCodeAt(i + 1);
        if (d >= 0xdc00 && d <= 0xdfff) {
          bytes += 4;
          i++;
          continue;
        }
      }
      bytes += 3;
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

export function isMarkerPrefix(s) {
  if (typeof s !== "string" || s.length === 0 || s.charCodeAt(0) !== 60) return false;
  const n = s.length;
  let i = 1;
  while (i < n && WS_RE.test(s[i])) i++;
  if (i < n && s[i] === "/") i++;
  while (i < n && WS_RE.test(s[i])) i++;
  while (i < n && ZERO_WIDTH_RE.test(s[i])) i++;
  if (i < n && (s[i] === "|" || s[i] === "\uFF5C")) i++;
  while (i < n && WS_RE.test(s[i])) i++;
  let k = 0;
  while (i < n && k < DSML_TARGET.length) {
    if (s[i].toUpperCase() !== DSML_TARGET[k]) return false;
    i++;
    k++;
  }
  if (k < DSML_TARGET.length) return i === n;
  if (i === n) return true;
  while (i < n && WS_RE.test(s[i])) i++;
  if (i < n && (s[i] === "|" || s[i] === "\uFF5C")) i++;
  while (i < n && WS_RE.test(s[i])) i++;
  if (i < n && s[i] === "/") i++;
  while (i < n && WS_RE.test(s[i])) i++;
  return i === n || s[i] === ">";
}

export function findHoldSuffixStart(combined) {
  const len = combined.length;
  if (len === 0) return -1;
  const lower = len > 48 ? len - 48 : 0;
  for (let i = lower; i < len; i++) {
    if (combined.charCodeAt(i) !== 60) continue;
    const suffix = combined.slice(i);
    if (codePointLength(suffix) > HOLD_MAX_CHARS) continue;
    if (utf8ByteLength(suffix) > HOLD_MAX_BYTES) continue;
    if (isMarkerPrefix(suffix)) return i;
  }
  return -1;
}

function fenceCloses(line, fence) {
  const m = FENCE_CLOSE_RE.exec(line);
  return Boolean(m && m[1][0] === fence.ch && m[1].length >= fence.len);
}

function addInlineIgnored(line, offset, ranges, unclosedInline) {
  let i = 0;
  while (i < line.length) {
    const ch = line[i];
    if (ch === "`") {
      let run = 1;
      while (i + run < line.length && line[i + run] === "`") run++;
      const close = line.indexOf("`".repeat(run), i + run);
      if (close >= 0) {
        ranges.push([offset + i, offset + close + run]);
        i = close + run;
        continue;
      }
      if (unclosedInline) ranges.push([offset + i, offset + line.length]);
      i += run;
      continue;
    }
    const closer = QUOTE_PAIRS[ch];
    if (closer) {
      const close = line.indexOf(closer, i + 1);
      if (close > i) {
        ranges.push([offset + i, offset + close + 1]);
        i = close + 1;
        continue;
      }
    }
    i++;
  }
}

function ignoredRanges(text, unclosedInline = false) {
  const ranges = [];
  let fence = null;
  let lineStart = 0;
  while (lineStart <= text.length) {
    let lineEnd = text.indexOf("\n", lineStart);
    if (lineEnd < 0) lineEnd = text.length;
    const line = text.slice(lineStart, lineEnd);
    if (fence) {
      ranges.push([lineStart, lineEnd]);
      if (fenceCloses(line, fence)) fence = null;
    } else {
      const m = FENCE_OPEN_RE.exec(line);
      if (m) {
        ranges.push([lineStart, lineEnd]);
        fence = { ch: m[1][0], len: m[1].length };
      } else if (BLOCKQUOTE_RE.test(line)) {
        ranges.push([lineStart, lineEnd]);
      } else {
        addInlineIgnored(line, lineStart, ranges, unclosedInline);
      }
    }
    if (lineEnd === text.length) break;
    lineStart = lineEnd + 1;
  }
  return ranges;
}

function isIgnored(ranges, index) {
  for (const [start, end] of ranges) {
    if (index < start) return false;
    if (index < end) return true;
  }
  return false;
}

export function findDsmlLeaks(text, options = {}) {
  if (typeof text !== "string" || text.length === 0) return [];
  const ranges = ignoredRanges(text, Boolean(options.unclosedInline));
  const re = new RegExp(DSML_RE.source, `${DSML_RE.flags}g`);
  const leaks = [];
  let m;
  while ((m = re.exec(text))) {
    const index = m.index;
    if (isIgnored(ranges, index)) {
      re.lastIndex = index + 1;
      continue;
    }
    leaks.push({ index, length: m[0].length });
    re.lastIndex = index + m[0].length;
  }
  return leaks;
}

export function hasTrailingDsmlLeakText(text) {
  if (typeof text !== "string") return false;
  const leaks = findDsmlLeaks(text);
  if (leaks.length === 0) return false;
  const last = leaks[leaks.length - 1];
  const tail = text.slice(last.index);
  return TRAILING_DSML_TAG_RE.test(tail) || TRAILING_DSML_OPEN_RE.test(tail);
}

export function scanChunk(held, text, isFinal) {
  const combined = (held || "") + (text || "");
  const leaks = findDsmlLeaks(combined, { unclosedInline: !isFinal });
  if (leaks.length > 0) {
    return { out: combined.slice(0, leaks[0].index), held: "", leak: true };
  }
  if (isFinal) {
    return { out: combined, held: "", leak: false };
  }
  const start = findHoldSuffixStart(combined);
  const ranges = ignoredRanges(combined, true);
  if (start >= 0 && !isIgnored(ranges, start)) {
    return { out: combined.slice(0, start), held: combined.slice(start), leak: false };
  }
  return { out: combined, held: "", leak: false };
}

export function isGarbledChar(ch) {
  return typeof ch === "string" && BAD_CHAR_RE.test(ch);
}

export function garbledLimitOf(options) {
  const v = options && options.garbledLimit;
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 2;
}

export function createDegenerationDetector() {
  const sentSeen = new Map();
  const nSeen = {};
  for (const n of NGRAM_SIZES) nSeen[n] = new Map();
  let pos = 0;
  let sentence = "";
  let sentenceOverflow = false;
  let sentenceStartPos = -1;
  let pendingSpace = false;
  let pendingPunct = false;
  let wordBuf = "";
  let wordStartPos = -1;
  let wordCount = 0;
  let tailWords = [];
  let triggered = false;
  let triggerPos = -1;

  function fire(at) {
    triggered = true;
    triggerPos = at;
    return { triggered: true, cutPos: at };
  }

  function resetSentence() {
    sentence = "";
    sentenceOverflow = false;
    sentenceStartPos = -1;
    pendingSpace = false;
    pendingPunct = false;
  }

  function countSentence() {
    if (sentence.length < 24 || sentenceOverflow) return false;
    const k = sentence.trim().toLowerCase();
    const v = (sentSeen.get(k) || 0) + 1;
    sentSeen.set(k, v);
    if (sentSeen.size > 256) sentSeen.delete(sentSeen.keys().next().value);
    return v >= 3;
  }

  function commitWord() {
    if (!wordBuf) return -1;
    const w = wordBuf.toLowerCase();
    const startPos = wordStartPos;
    wordBuf = "";
    wordStartPos = -1;
    wordCount++;
    tailWords.push({ w, start: startPos });
    if (tailWords.length > 12) tailWords.shift();
    let minCut = Infinity;
    for (const n of NGRAM_SIZES) {
      const start = wordCount - n;
      if (start < 0 || start % 2 !== 0 || tailWords.length < n) continue;
      const slice = tailWords.slice(tailWords.length - n);
      const key = slice.map((item) => item.w).join(" ");
      const m = nSeen[n];
      let e = m.get(key);
      if (!e) {
        e = { count: 0, first: start, last: start };
        m.set(key, e);
        if (m.size > 512) m.delete(m.keys().next().value);
      }
      e.count++;
      e.last = start;
      if (e.count >= 3 && e.last - e.first >= n * 2 && wordCount >= n * 3) {
        const cut = slice[0].start;
        if (cut < minCut) minCut = cut;
      }
    }
    return minCut === Infinity ? -1 : minCut;
  }

  function feed(text) {
    if (triggered) return { triggered: true, cutPos: triggerPos };
    if (typeof text !== "string" || !text) return { triggered: false, cutPos: -1 };
    for (const ch of text) {
      if (ch === "\u0000") {
        pos += ch.length;
        continue;
      }
      if (WS_RE.test(ch)) {
        if (pendingPunct && sentence.length) {
          if (countSentence()) return fire(sentenceStartPos);
          resetSentence();
        }
        pendingSpace = sentence.length > 0;
      } else {
        if (pendingSpace && sentence.length > 0) sentence += " ";
        pendingSpace = false;
        if (!sentenceOverflow) {
          if (sentence.length < 4096) sentence += ch;
          else sentenceOverflow = true;
        }
        if (sentenceStartPos < 0) sentenceStartPos = pos;
        pendingPunct = SENTENCE_PUNCT_RE.test(ch);
      }
      if (WORD_CHAR_RE.test(ch)) {
        if (!wordBuf) wordStartPos = pos;
        if (wordBuf.length < 256) wordBuf += ch;
      } else {
        const cut = commitWord();
        if (cut >= 0) return fire(cut);
      }
      pos += ch.length;
    }
    return { triggered: false, cutPos: -1 };
  }

  function flush() {
    if (triggered) return { triggered: true, cutPos: triggerPos };
    const wordCut = commitWord();
    if (wordCut >= 0) return fire(wordCut);
    if (sentence.length >= 24 && !sentenceOverflow && countSentence()) {
      return fire(sentenceStartPos);
    }
    return { triggered: false, cutPos: -1 };
  }

  return { feed, flush };
}
