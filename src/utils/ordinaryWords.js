/**
 * Ordinary words that are also names or acronyms, per dictation language.
 *
 * snapTranscript capitalises a saved plain name ("Søren") wherever it was
 * dictated in lower case. When the name is also an everyday word ("hans" is
 * Danish for "his", "will" and "mark" are English words), that rewrote normal
 * sentences, so for a word in these lists the engine's own casing stands: the
 * speech engine capitalises a name when the sentence says it is one (#154).
 *
 * The lists are hand-written for this project, so they carry no third-party
 * licence. A missing word behaves as before the fix (it is capitalised), which
 * is safe; a wrongly listed word stops a real name being capitalised, which is
 * not. So a word goes in only when its lower-case meaning is common. Given
 * names that are not also ordinary words, such as søren, peter or john, must
 * never be added; a test guards a few of them. Product names (Slack, Cursor,
 * React) stay out for the same reason: the engine writes "slack" for the app
 * often enough that the dictionary's casing is the reliable one there.
 *
 * Another language is one more key here with its ISO 639-1 code, the same
 * code `spokenLanguages` stores.
 */

const DANISH = [
  // Pronouns, prepositions and verbs that are also given names.
  "hans",
  "per",
  "bo",
  "tage",
  "malte",
  "tom",
  "fin",
  "glad",
  "kristen",
  "rask",
  // Nouns that are also given names.
  "mark",
  "sten",
  "storm",
  "sol",
  "rose",
  "lykke",
  "line",
  "pil",
  "lærke",
  "iris",
  "liv",
  "tro",
  "bror",
  "dag",
  "sejr",
  "anker",
  "april",
  "maj",
  "juni",
  "juli",
  "august",
  "sommer",
  "vinter",
  // Nouns and adjectives that are also surnames.
  "lund",
  "dam",
  "skov",
  "strand",
  "dal",
  "bæk",
  "mose",
  "kilde",
  "krog",
  "smed",
  "fisker",
  "skytte",
  "skriver",
  "munk",
  "bonde",
  "kok",
  "hede",
  "lyng",
  "kvist",
  "ravn",
  "falk",
  "ørn",
  "ulv",
  "bjørn",
  "hjort",
  "svane",
  "trane",
  "due",
  "lange",
  "bang",
  "brun",
  "hvid",
  "mørk",
  "sand",
  "frost",
  "vind",
  "ring",
  "post",
  "kamp",
  "gram",
  "hammer",
  "greve",
  "vest",
  // Words that are also acronyms a user may save in capitals (AT, SKAT).
  "at",
  "de",
  "og",
  "en",
  "er",
  "skat",
  // A pronoun ("my") that is also an acronym (MIT).
  "mit",
];

const ENGLISH = [
  // Verbs and function words that are also given names.
  "will",
  "may",
  "mark",
  "bill",
  "jack",
  "frank",
  "rob",
  "pat",
  "chuck",
  "drew",
  "grant",
  "pierce",
  "chase",
  "hunt",
  "wade",
  "rush",
  "guy",
  "rich",
  "noble",
  "constant",
  // Nouns that are also given names.
  "rose",
  "grace",
  "hope",
  "joy",
  "faith",
  "charity",
  "mercy",
  "patience",
  "honor",
  "harmony",
  "destiny",
  "justice",
  "bliss",
  "angel",
  "june",
  "april",
  "august",
  "summer",
  "autumn",
  "winter",
  "dawn",
  "eve",
  "amber",
  "ruby",
  "pearl",
  "jade",
  "crystal",
  "iris",
  "lily",
  "ivy",
  "daisy",
  "holly",
  "heather",
  "olive",
  "violet",
  "hazel",
  "sage",
  "willow",
  "robin",
  "raven",
  "penny",
  "candy",
  "brandy",
  "ginger",
  "sherry",
  "cherry",
  "misty",
  "sunny",
  "sandy",
  "rocky",
  "dusty",
  "rusty",
  "chip",
  "art",
  "ray",
  "rod",
  "max",
  "bud",
  "buck",
  "buddy",
  "peg",
  "dot",
  "kitty",
  "sky",
  "star",
  "storm",
  "river",
  "rain",
  "cash",
  // Nouns and adjectives that are also surnames.
  "baker",
  "miller",
  "fisher",
  "hunter",
  "archer",
  "porter",
  "ward",
  "cook",
  "butler",
  "potter",
  "weaver",
  "shepherd",
  "barber",
  "brewer",
  "butcher",
  "farmer",
  "knight",
  "page",
  "king",
  "prince",
  "duke",
  "bishop",
  "major",
  "baron",
  "judge",
  "stone",
  "brook",
  "wood",
  "hill",
  "hall",
  "wall",
  "bell",
  "lake",
  "marsh",
  "moss",
  "ash",
  "birch",
  "reed",
  "fox",
  "wolf",
  "bear",
  "hawk",
  "white",
  "black",
  "brown",
  "green",
  "gray",
  "grey",
  "young",
  "long",
  "short",
  "little",
  "strong",
  "bright",
  "wise",
  "love",
  "price",
  "west",
  "frost",
  "steel",
  "banks",
  // Words that are also acronyms a user may save in capitals (IT, US, ID).
  "it",
  "us",
  "id",
  "am",
  "as",
  "or",
  "me",
  "ad",
  "add",
  "aid",
  // Everyday words that are also Danish given names (Else, Bent, Ask) or an
  // acronym (WHO).
  "else",
  "bent",
  "ask",
  "who",
];

/** @type {Record<string, ReadonlySet<string>>} */
export const ORDINARY_WORDS = Object.freeze({
  da: new Set(DANISH),
  en: new Set(ENGLISH),
});

const ALL_ORDINARY_WORDS = new Set(Object.values(ORDINARY_WORDS).flatMap((set) => [...set]));
const LANGUAGE_OF = new Map(Object.entries(ORDINARY_WORDS).map(([code, set]) => [set, code]));
const MERGED = new Map();
const NO_WORDS = new Set();
const PLAIN_NAME = /^\p{Lu}\p{Ll}+$/u;
const ALL_CAPS = /^\p{Lu}{2,}$/u;

/**
 * Whether a saved dictionary word should leave the engine's casing alone: it is
 * a plain name (one word, its only capital the first letter, as "Hans" or
 * "Søren") or an all-caps word ("IT", "US"), and its lower-case form is an
 * ordinary word in `languages`. So "it is late" stays as dictated with IT
 * saved, and "the IT department" keeps whatever the engine wrote.
 *
 * A word with an inner capital, a digit, punctuation or a space ("OpenCode",
 * "user_id", "Claude Code") never qualifies: the user saved it to get exactly
 * that spelling, so it keeps snapping even when its spoken form is ordinary
 * words. This is a decision, not an oversight.
 *
 * Both dictionary passes ask this: AudioManager.applyDictionaryReplacements and
 * snapTranscript.
 *
 * @param {unknown} word the word as saved in the dictionary
 * @param {unknown} languages ISO 639-1 codes the user dictates in, or a set
 *   from ordinaryWordsFor
 */
export function keepsEngineCasing(word, languages) {
  if (typeof word !== "string") return false;
  const trimmed = word.trim();
  if (!PLAIN_NAME.test(trimmed) && !ALL_CAPS.test(trimmed)) return false;
  const words = languages instanceof Set ? languages : ordinaryWordsFor(languages);
  return words.has(trimmed.toLowerCase());
}

/**
 * The ordinary words for the languages the user dictates in.
 *
 * With no languages (the user chose auto-detect and never picked a spoken
 * set), every list applies: the app cannot tell which language the next
 * dictation is in, so a word that is ordinary in any of them keeps the
 * engine's casing. Named languages with no list get no ordinary words, so a
 * German-only user keeps today's behaviour rather than Danish and English
 * exceptions.
 *
 * @param {unknown} languages ISO 639-1 codes, such as ["da", "en"]
 * @returns {ReadonlySet<string>}
 */
export function ordinaryWordsFor(languages) {
  if (!Array.isArray(languages) || languages.length === 0) return ALL_ORDINARY_WORDS;
  const sets = [];
  for (const code of languages) {
    const key = typeof code === "string" ? code.trim().toLowerCase() : "";
    const set = Object.hasOwn(ORDINARY_WORDS, key) ? ORDINARY_WORDS[key] : undefined;
    if (set && !sets.includes(set)) sets.push(set);
  }
  if (sets.length === 0) return NO_WORDS;
  if (sets.length === 1) return sets[0];
  // snapTranscript runs on every dictation, so a merged set is built once per
  // combination of languages, not once per call.
  const key = sets.map((set) => LANGUAGE_OF.get(set)).join(",");
  let merged = MERGED.get(key);
  if (!merged) {
    merged = new Set(sets.flatMap((set) => [...set]));
    MERGED.set(key, merged);
  }
  return merged;
}
