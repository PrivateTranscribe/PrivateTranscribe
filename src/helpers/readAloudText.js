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
 * The estimate prices each part of the text at the most it was measured to
 * cost with the shipped tokenizer and the default voice (2026-12-11), so the
 * real count stays below the estimate. Ordinary English costs about 1.05 ids
 * per character, so plain sentences up to about 400 characters stay whole.
 */
const MAX_ESTIMATED_IDS = 470;
const CLAUSE_PUNCTUATION = new Set([",", ";", ":", "—", "–"]);

/**
 * Ids of the dearest whole number of each length, by digit count. A plain
 * four-digit number is read as a year ("1066" is 29 ids, "2016" is 16), the
 * others digit group by digit group ("777" is 32, "777777777777" is 159).
 */
const INTEGER_IDS = [0, 5, 14, 32, 30, 57, 75, 90, 99, 117, 132, 141, 159];
const IDS_PER_LONG_DIGIT = 14;
/** Each digit after a decimal point is read alone ("0.005" is 35 ids). */
const POINT_IDS = 5;
const DECIMAL_DIGIT_IDS = 9;
const NUMBER = /\d+(?:,\d{3})*(?:\.\d+)?/y;
const TOKEN = /[A-Za-z0-9]+/y;
/** Spaces a cut may use. A no-break space asks to keep its neighbours together. */
const BREAKING_SPACE = /[ \t\r\n]/;
/** Signs read as part of the number before them: "5 %" is not cut. */
const UNIT_SIGN = /[%‰°€$£¥]/;
const WORD_CHAR = /[\p{L}\p{N}]/u;

function numberIds(number, amount) {
  const [whole, fraction = ""] = number.split(".");
  const digits = whole.replace(/,/g, "").length;
  // An amount ("$1323") is read in thousands and hundreds, never as a year.
  let ids =
    amount || whole.includes(",") || digits >= INTEGER_IDS.length
      ? IDS_PER_LONG_DIGIT * digits
      : INTEGER_IDS[digits];
  if (fraction) ids += POINT_IDS + DECIMAL_DIGIT_IDS * fraction.length;
  return ids;
}

/**
 * A spelled letter is read by its name: most cost 3 to 5 ids ("km" is 7,
 * "bcdfghjklm" 40), "w" is "double-u" and costs 10 ("WWW" is 30).
 */
const SPELLED_LETTER_IDS = 5;
const SPELLED_W_IDS = 10;
const SPELLED_DIGIT_IDS = 13;

function spelledIds(letters) {
  let ids = 0;
  for (const ch of letters) ids += /w/i.test(ch) ? SPELLED_W_IDS : SPELLED_LETTER_IDS;
  return ids;
}

/**
 * A run of capitals of five or more letters with a vowel is read as a word
 * ("WORLD" is 5 ids, "INTERNATIONAL" 12). Shorter runs, and runs without a
 * vowel, are spelled out letter by letter ("HTML" is 15, "XKCD" 16).
 */
function capitalsIds(run) {
  if (run.length === 1) return /W/.test(run) ? SPELLED_W_IDS : 1.2;
  if (run.length >= 5 && /[AEIOUY]/.test(run)) return 1.2 * run.length;
  return spelledIds(run);
}

/**
 * Letters of other scripts go through the English phonemizer, which reads
 * them by name or not at all. Per character, at the most measured: Greek
 * "κοίταξε" is 45 ids, Cyrillic "посмотрела" 42, Japanese "こんにちは" 79,
 * Arabic "الأرقام" 100, Hebrew "שלום" 52 and Thai "สวัสดี" 128.
 */
const SCRIPT_IDS = [
  [/\p{Script=Latin}/u, 1.2],
  [/\p{Script=Greek}/u, 7],
  [/\p{Script=Cyrillic}/u, 5],
  [/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u, 16],
  [/[\p{Script=Arabic}\p{Script=Hebrew}]/u, 16],
];
const OTHER_SCRIPT_IDS = 23;
const MARK_IDS = 9;

function scriptIds(ch) {
  // A combining mark shared by scripts (an accent, an Arabic vowel sign);
  // marks of one script, such as Thai vowels, cost what its letters do.
  if (/\p{Script=Inherited}/u.test(ch)) return MARK_IDS;
  for (const [script, ids] of SCRIPT_IDS) if (script.test(ch)) return ids;
  return OTHER_SCRIPT_IDS;
}

/**
 * A Latin letter outside ASCII marks a word of another language read by the
 * English phonemizer, which can cost more than an English word of its
 * length ("på" is 4 ids, not 2.4). Such a word costs at least its letters
 * plus 2.
 */
const FOREIGN_LATIN = /(?![\u0000-\u007f\u00d7\u00f7])\p{Script=Latin}/u;
const WORD = /[\p{L}\p{M}]+/uy;
const APOSTROPHE = /['\u2019]/;
/** A lone letter is read by name: "a" and "x" are 3 to 4 ids, "ø" 10. */
const LONE_LETTER_IDS = 4;
const LONE_ACCENTED_LETTER_IDS = 10;

/**
 * Short English words the phonemizer reads as words. Any other word of two
 * or three letters is spelled or read oddly: "api" is 10 ids, "ui" 7, the
 * Danish "uge" 6 and "os" 6. Not exhaustive: a missing word is only priced
 * high, which costs a cut, never a truncation.
 */
const SHORT_ENGLISH_WORDS = new Set(
  (
    "ad ah am an as at aw be by do eh go ha he hi ho if in is it me mm my no of oh on or ow ox so " +
    "to uh um up us we ye yo ace act add ado ads age ago aid aim air all and ant any ape apt arc " +
    "are ark arm art ash ask ate awe axe bad bag ban bar bat bay bed bee beg bet bid big bin bit " +
    "bow box boy bud bug bun bus but buy bye cab can cap car cat cop cow cry cub cue cup cut dad " +
    "dam day den dew did die dig dim dip doe dog don dot dry due dug dye ear eat egg ego elf elm " +
    "end era eve eye fan far fat fax fed fee few fig fin fit fix flu fly foe fog for fox fry fun " +
    "fur gap gas gel gem get gin god got gum gun gut guy gym had ham has hat hay hem hen her hey " +
    "hid him hip his hit hog hop hot how hub hug hum hut ice icy ill ink inn ion its ivy jam jar " +
    "jaw jet job jog joy jug key kid kin kit lab lad lag lap law lay led leg let lid lie lip lit " +
    "log lot low mad man map mat may men met mid mix mob mom mop mud mug nap net new nod nor not " +
    "now nun nut oak oar oat odd off oft oil old one opt orb ore our out owe owl own pad pal pan " +
    "pat paw pay pea peg pen pep per pet pie pig pin pit ply pod pop pot pro pub pun pup put rag " +
    "ram ran rap rat raw ray red rib rid rim rip rob rod rot row rub rug rum run rye sad sag sap " +
    "sat saw say sea see set sew she shy sin sip sir sit six ski sky sly sob son sow soy spa spy " +
    "sub sue sum sun tab tag tan tap tar tax tea ten the thy tie tin tip toe ton too top tow toy " +
    "try tub tug two urn use van vat vet via vow wad wag war was wax way web wed wet who why wig " +
    "win wit woe wok won woo wow yak yam yea yen yes yet yew you zap zip zoo"
  ).split(" ")
);
/** Read as a roman numeral when not a word: "vi" is 13 ids, "xi" 15, "vii" 14. */
const ROMAN_LETTER_IDS = 8;

/**
 * `joined` marks a part of a contraction ("we" and "re" in "we're", "isn"
 * and "t" in "isn't"), read with its other part as one word: never spelled.
 */
function wordIds(word, joined = false) {
  if (/[^\p{Script=Latin}\p{M}]/u.test(word)) {
    let ids = 0;
    for (const ch of word) ids += scriptIds(ch);
    return ids;
  }
  const foreign = FOREIGN_LATIN.test(word);
  if (joined) return foreign ? Math.max(1.2 * word.length, word.length + 2) : 1.2 * word.length;
  if (word.length === 1) {
    if (/w/i.test(word)) return SPELLED_W_IDS;
    return foreign ? LONE_ACCENTED_LETTER_IDS : LONE_LETTER_IDS;
  }
  // Lowercase letters without a vowel are spelled: "km" is 7 ids, "kwh" 19.
  if (/^[a-z]+$/.test(word) && !/[aeiouy]/.test(word)) return spelledIds(word);
  // A short word that is not all capitals and not an English word.
  const lower = word.toLowerCase();
  if (word.length <= 3 && /^\p{Lu}?[^\p{Lu}]*$/u.test(word) && !SHORT_ENGLISH_WORDS.has(lower)) {
    return /^[ivxlcdm]+$/.test(lower) ? ROMAN_LETTER_IDS * word.length : spelledIds(word);
  }
  let ids = 0;
  for (const run of word.match(/[A-Z]+|[^A-Z]+/g)) {
    ids += /[A-Z]/.test(run[0]) ? capitalsIds(run) : 1.2 * run.length;
  }
  return foreign ? Math.max(ids, word.length + 2) : ids;
}

/**
 * Text in capitals throughout is read as words, not spelled: "THE MEETING IS
 * MOVED" costs what its lowercase does. Priced as lowercase when nearly all
 * of at least 20 letters are capitals.
 */
function isShouted(text) {
  const letters = text.match(/\p{L}/gu) ?? [];
  if (letters.length < 20) return false;
  const capitals = letters.filter((ch) => /\p{Lu}/u.test(ch)).length;
  return capitals >= 0.9 * letters.length;
}

function charIds(ch) {
  if (/\s/.test(ch)) return 1;
  if (/\p{L}/u.test(ch)) return scriptIds(ch);
  // Punctuation, typographic quotes, dashes and the ellipsis included.
  if (/[\p{Pd}\p{Ps}\p{Pe}\p{Pi}\p{Pf}.,;:!?'"…]/u.test(ch)) return 1;
  // $ % & / @ # + = and symbols such as £ © ² are read as words.
  return 9;
}

/** The run of letters and digits starting at `i`, or "" when `i` is inside one. */
function tokenAt(text, i) {
  if (i > 0 && /[A-Za-z0-9]/.test(text[i - 1])) return "";
  TOKEN.lastIndex = i;
  return TOKEN.exec(text)?.[0] ?? "";
}

/** prefix[k] is the estimated ids of text.slice(0, k), computed in one pass. */
function prefixIds(text) {
  const prefix = new Float64Array(text.length + 1);
  const shouted = isShouted(text);
  let i = 0;
  while (i < text.length) {
    let end = i + 1;
    let ids;
    const token = tokenAt(text, i);
    if (token && /\d/.test(token) && /[A-Za-z]/.test(token)) {
      // Letters and digits mixed ("41d1d4bd", "0x8007") are spelled out.
      end = i + token.length;
      ids = spelledIds(token.replace(/\d/g, ""));
      ids += SPELLED_DIGIT_IDS * token.replace(/\D/g, "").length;
    } else if (/\d/.test(text[i])) {
      NUMBER.lastIndex = i;
      const number = NUMBER.exec(text)[0];
      end = i + number.length;
      ids = numberIds(number, /[$£€¥]/.test(text[i - 1] ?? ""));
    } else if (/[\p{L}\p{M}]/u.test(text[i]) && !/[\p{L}\p{M}\p{N}]/u.test(text[i - 1] ?? "")) {
      WORD.lastIndex = i;
      const word = WORD.exec(text)[0];
      end = i + word.length;
      const joined =
        (APOSTROPHE.test(text[i - 1] ?? "") && /\p{L}/u.test(text[i - 2] ?? "")) ||
        (APOSTROPHE.test(text[end] ?? "") && /\p{L}/u.test(text[end + 1] ?? ""));
      // Lowercased letter by letter, so the word keeps its length.
      ids = wordIds(
        shouted
          ? Array.from(word, (ch) => (ch.toLowerCase().length === 1 ? ch.toLowerCase() : ch)).join(
              ""
            )
          : word,
        joined
      );
    } else {
      ids = charIds(text[i]);
    }
    for (let k = i; k < end; k++) prefix[k + 1] = prefix[i] + (ids * (k + 1 - i)) / (end - i);
    i = end;
  }
  return prefix;
}

function estimateIds(text) {
  return prefixIds(text)[text.length];
}

/**
 * How good a cut at the space starting at `i` is: 0 after clause punctuation,
 * 1 at a plain space, 2 between two numbers, -1 never (inside "1 000", or
 * between a number and its unit sign).
 */
function cutRank(text, i) {
  const before = text[i - 1];
  let after = i;
  while (after < text.length && /\s/.test(text[after])) after++;
  const next = text[after] ?? "";
  // "$ 12" is read as one amount.
  if (/[$£€¥]/.test(before) && /\d/.test(next)) return -1;
  if (/\d/.test(before)) {
    // "5 %" stays together; "$12 $13" may part, as a sign before a digit
    // starts the next amount.
    if (UNIT_SIGN.test(next) && !/\d/.test(text[after + 1] ?? "")) return -1;
    if (/(?:^|\D)\d{1,3}$/.test(text.slice(Math.max(0, i - 4), i))) {
      if (/^\d{3}(?!\d)/.test(text.slice(after, after + 4))) return -1;
    }
    if (/\d/.test(next)) return 2;
  }
  return CLAUSE_PUNCTUATION.has(before) ? 0 : 1;
}

/** Where to cut when no breaking space fits: the last space, else a word edge. */
function fallbackCut(text, start, limit) {
  // A no-break space before the space inside "1 000", which is read as one
  // number, then any space.
  for (const allowed of [(i) => cutRank(text, i) >= 0, () => true]) {
    for (let i = limit; i > start; i--) {
      if (/\s/.test(text[i]) && !/\s/.test(text[i - 1]) && allowed(i)) return i;
    }
  }
  for (let i = limit; i > start; i--) {
    if (WORD_CHAR.test(text[i - 1] ?? "") !== WORD_CHAR.test(text[i] ?? "")) return i;
  }
  // Text with no space or word edge under the budget, such as a long run of
  // CJK, is cut at the budget itself, never between a surrogate pair.
  let cut = Math.max(limit, start + 1);
  if (cut > start + 1 && /[\uD800-\uDBFF]/.test(text[cut - 1])) cut--;
  return cut;
}

/**
 * Cut a text in two at the space nearest its middle, by the same rules as a
 * long sentence: never inside a number, "1 000" or a word when a space will
 * do. Returns null when the text cannot be cut. `tailStart` is where the
 * second part starts in the text, for shifting its word offsets.
 */
function halveText(text) {
  const middle = text.length / 2;
  let best = -1;
  for (let i = 1; i < text.length; i++) {
    if (!BREAKING_SPACE.test(text[i]) || /\s/.test(text[i - 1]) || cutRank(text, i) < 0) continue;
    if (best < 0 || Math.abs(i - middle) < Math.abs(best - middle)) best = i;
  }
  if (best < 0) {
    // No ordinary space: the fallback's choice, searched back from the middle.
    best = fallbackCut(text, 0, Math.floor(middle));
  }
  const head = text.slice(0, best).trimEnd();
  let tailStart = best;
  while (tailStart < text.length && /\s/.test(text[tailStart])) tailStart++;
  const tail = text.slice(tailStart);
  if (!head || !tail) return null;
  return { head, tail, tailStart };
}

/**
 * Cut one sentence into pieces Kokoro can read whole. Each piece is a verbatim
 * stretch of the sentence, so word offsets and the highlight's text search
 * work on it unchanged. Cuts go at clause punctuation, then at a space, then
 * between two numbers, never inside "1 000" or a word, and the pieces are
 * balanced so the last one is not a stub.
 */
function splitLongSentence(sentence) {
  const prefix = prefixIds(sentence);
  const n = sentence.length;
  const pieces = [];
  let start = 0;
  while (prefix[n] - prefix[start] > MAX_ESTIMATED_IDS) {
    const base = prefix[start];
    const total = prefix[n] - base;
    const target = total / Math.ceil(total / MAX_ESTIMATED_IDS);
    let limit = start;
    while (limit < n && prefix[limit + 1] - base <= MAX_ESTIMATED_IDS) limit++;

    const best = [null, null, null];
    for (let i = start + 1; i <= limit && i < n; i++) {
      if (!BREAKING_SPACE.test(sentence[i]) || /\s/.test(sentence[i - 1])) continue;
      let rank = cutRank(sentence, i);
      if (rank < 0) continue;
      const cost = prefix[i] - base;
      // A cut near the start would leave a stub, so there a comma counts as a
      // plain space and a plain space competes with the gaps between numbers.
      if (rank < 2 && cost < target * 0.6) rank++;
      const distance = Math.abs(cost - target);
      if (!best[rank] || distance < best[rank].distance) best[rank] = { at: i, distance };
    }
    const cut = (best[0] ?? best[1] ?? best[2])?.at ?? fallbackCut(sentence, start, limit);
    const piece = sentence.slice(start, cut).trimEnd();
    if (piece) pieces.push(piece);
    start = cut;
    while (start < n && /\s/.test(sentence[start])) start++;
  }
  const rest = sentence.slice(start);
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

module.exports = {
  readableSpans,
  splitReadableText,
  splitLongSentence,
  estimateIds,
  halveText,
};
