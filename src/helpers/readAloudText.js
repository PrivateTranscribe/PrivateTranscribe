/** Keep readable, contiguous source spans so highlighting can still find them. */
function isOpaqueToken(raw) {
  const token = raw.replace(/^[`"'([{]+|[`"'),.;\]}]+$/g, "");
  if (/^[a-f\d]{24,}$/i.test(token)) return true;
  if (/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(token)) return true;
  if (/^\d{20,}$/.test(token)) return true;
  if (/^https?:\/\/[^\s]+$/i.test(token) && token.length < 100) return false;
  if (
    token.length >= 40 &&
    /^[A-Za-z\d+/_=-]+$/.test(token) &&
    /[a-z]/.test(token) &&
    /[A-Z]/.test(token) &&
    /\d/.test(token)
  )
    return true;
  const symbols = token.match(/[^\p{L}\p{N}\s]/gu)?.length ?? 0;
  return token.length >= 8 && symbols / token.length >= 0.45;
}

function isCodeLine(line) {
  const text = line.trim();
  return (
    /^(?:const|let|var)\s+[\w$]+\s*=/.test(text) ||
    /^(?:async\s+)?function\s+[\w$]+\s*\(/.test(text) ||
    /^(?:import\s+.+\s+from\s+["']|(?:def|class)\s+\w+.*[:{]\s*$)/.test(text) ||
    /^["'][^"']+["']\s*:\s*(?:["'\d{\[]|true\b|false\b|null\b)/.test(text) ||
    /^[\w$.]+\([^\n]*\);?\s*$/.test(text) ||
    /^[\s{}\[\]();,`~]+$/.test(text)
  );
}

function readableSpans(value) {
  const text = String(value ?? "");
  const excluded = [];
  let fence = null;
  for (const match of text.matchAll(/[^\r\n]+/g)) {
    const line = match[0];
    const marker = /^\s*(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      excluded.push([match.index, match.index + line.length]);
      if (
        marker &&
        marker[1][0] === fence[0] &&
        marker[1].length >= fence.length &&
        !marker[2].trim()
      )
        fence = null;
      continue;
    }
    if (marker) {
      fence = marker[1];
      excluded.push([match.index, match.index + line.length]);
    } else if (isCodeLine(line)) {
      excluded.push([match.index, match.index + line.length]);
    } else {
      for (const token of line.matchAll(/\S+/g)) {
        if (isOpaqueToken(token[0])) {
          const start = match.index + token.index;
          excluded.push([start, start + token[0].length]);
        }
      }
    }
  }
  const spans = [];
  let start = 0;
  for (const [from, to] of [...excluded, [text.length, text.length]]) {
    const span = text.slice(start, from).trim();
    if (/[\p{L}\p{N}]/u.test(span)) spans.push(span);
    start = to;
  }
  return spans;
}

/**
 * Kokoro reads at most 510 phoneme ids per utterance and silently drops the
 * rest, and past that it also gives no word timings. A sentence is cut into
 * pieces whose estimated id count stays under this budget.
 *
 * The estimate is per character, measured with the shipped tokenizer and the
 * default voice on 2026-12-11. Ordinary English costs about 1.05 ids per
 * character, so plain sentences up to about 380 characters stay whole. Numbers
 * are read out in words and cost up to 13 ids per digit ("7,777,777,777" is
 * 135 ids), which is why a character limit alone cannot protect them.
 * A run of capitals is priced as an acronym read letter by letter ("HTML" is
 * 17 ids). All-caps prose reads cheaper than that (233 characters were 244
 * ids) and is cut sooner than it needs to be, which costs a pause but no
 * words. Pricing it lower let a line of acronyms run past the limit.
 */
const MAX_ESTIMATED_IDS = 440;
const CLAUSE_PUNCTUATION = new Set([",", ";", ":", "—", "–"]);

function charCost(text, i) {
  const ch = text[i];
  if (/\s/.test(ch)) return 1;
  if (/\d/.test(ch)) return 13;
  if (/[A-Z]/.test(ch)) {
    // Letters of an acronym are spelled out one by one.
    return /[A-Z]/.test(text[i - 1] ?? "") || /[A-Z]/.test(text[i + 1] ?? "") ? 4 : 1.2;
  }
  if (/\p{L}/u.test(ch)) return 1.2;
  // Punctuation, typographic quotes, dashes and the ellipsis included.
  if (/[\p{Pd}\p{Ps}\p{Pe}\p{Pi}\p{Pf}.,;:!?'"…]/u.test(ch)) return 1;
  // $ % & / @ # + = and symbols such as £ © ² are read as words.
  return 9;
}

function estimateIds(text) {
  let cost = 0;
  for (let i = 0; i < text.length; i++) cost += charCost(text, i);
  return cost;
}

/**
 * Cut one sentence into pieces Kokoro can read whole. Each piece is a verbatim
 * stretch of the sentence, so word offsets and the highlight's text search
 * work on it unchanged. Cuts go at clause punctuation, then at a space, never
 * between the digits of "1 000", and the pieces are balanced so the last one
 * is not a stub.
 */
function splitLongSentence(sentence) {
  const pieces = [];
  let rest = sentence;
  let total = estimateIds(rest);
  while (total > MAX_ESTIMATED_IDS) {
    const target = total / Math.ceil(total / MAX_ESTIMATED_IDS);
    let cost = 0;
    let limit = 0;
    let punctuated = null;
    let spaced = null;
    for (let i = 0; i < rest.length; i++) {
      const next = cost + charCost(rest, i);
      if (next > MAX_ESTIMATED_IDS) break;
      cost = next;
      limit = i + 1;
      if (!/\s/.test(rest[i]) || /\s/.test(rest[i - 1] ?? " ")) continue;
      const before = rest[i - 1];
      if (/\d/.test(before) && /^\s*\d/.test(rest.slice(i))) continue;
      const candidate = { at: i, distance: Math.abs(cost - target) };
      if (CLAUSE_PUNCTUATION.has(before) && cost >= target * 0.6) {
        if (!punctuated || candidate.distance < punctuated.distance) punctuated = candidate;
      }
      if (!spaced || candidate.distance < spaced.distance) spaced = candidate;
    }
    // Text with no space under the budget, such as a long run of CJK, is cut
    // at the budget itself.
    let cut = (punctuated ?? spaced)?.at ?? Math.max(1, limit);
    // Never between the two halves of an emoji or other surrogate pair.
    if (cut > 1 && /[\uD800-\uDBFF]/.test(rest[cut - 1])) cut--;
    pieces.push(rest.slice(0, cut).trimEnd());
    rest = rest.slice(cut).trimStart();
    total = estimateIds(rest);
  }
  if (rest) pieces.push(rest);
  return pieces;
}

async function splitReadableText(text, split) {
  const sentences = [];
  // Split each retained span separately. Joining across removed code would
  // create a sentence that does not exist anywhere in the source document.
  for (const span of readableSpans(text)) {
    for (const sentence of await split(span)) sentences.push(...splitLongSentence(sentence));
  }
  return sentences;
}

module.exports = { readableSpans, splitReadableText, splitLongSentence, estimateIds };
