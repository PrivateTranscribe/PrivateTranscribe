/**
 * Ordinary words that are also names, per dictation language.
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
 * never be added; a test guards a few of them.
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
  "tine",
  "tom",
  "fin",
  "kaj",
  "stig",
  "glad",
  "kristen",
  "rask",
  // Nouns that are also given names.
  "mark",
  "sten",
  "storm",
  "sol",
  "rose",
  "lise",
  "lykke",
  "line",
  "pil",
  "lærke",
  "iris",
  "liv",
  "tro",
  "rune",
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
  "lind",
  "lund",
  "lunde",
  "dam",
  "holm",
  "skov",
  "strand",
  "dal",
  "bæk",
  "mose",
  "kilde",
  "krog",
  "smed",
  "fisker",
  "møller",
  "skytte",
  "skriver",
  "munk",
  "bonde",
  "kok",
  "hede",
  "lyng",
  "kvist",
  "flint",
  "ravn",
  "falk",
  "ørn",
  "ulv",
  "bjørn",
  "hjort",
  "vibe",
  "svane",
  "trane",
  "due",
  "høg",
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
  "bob",
  "sue",
  "pat",
  "chuck",
  "nick",
  "drew",
  "grant",
  "lance",
  "pierce",
  "chase",
  "hunt",
  "wade",
  "rush",
  "guy",
  "rich",
  "earnest",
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
  "prudence",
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
  "wren",
  "raven",
  "drake",
  "colt",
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
  "roger",
  "max",
  "don",
  "jay",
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
  "earl",
  "dean",
  "dale",
  "glen",
  "victor",
  "cash",
  "carol",
  // Nouns and adjectives that are also surnames.
  "smith",
  "baker",
  "miller",
  "fisher",
  "hunter",
  "mason",
  "archer",
  "porter",
  "ward",
  "cook",
  "butler",
  "turner",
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
  "marshal",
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
  // Everyday words that are also product names a user may save.
  "code",
  "go",
  "rust",
  "swift",
  "react",
  "node",
  "electron",
  "edge",
  "slack",
  "teams",
  "word",
  "zoom",
  "signal",
  "notion",
  "linear",
  "discord",
  "outlook",
  "office",
  "windows",
  "cursor",
  "apple",
  "excel",
  "access",
  "mail",
  "notes",
  "drive",
  "meet",
  "sheets",
  "docs",
  "pages",
  "numbers",
  "messages",
  "maps",
  "music",
  "steam",
  "medium",
  "arc",
  "brave",
  "opera",
  "warp",
  "ghost",
  "stripe",
  "polar",
];

/** @type {Record<string, ReadonlySet<string>>} */
export const ORDINARY_WORDS = Object.freeze({
  da: new Set(DANISH),
  en: new Set(ENGLISH),
});

const ALL_ORDINARY_WORDS = new Set(Object.values(ORDINARY_WORDS).flatMap((set) => [...set]));
const LANGUAGE_OF = new Map(Object.entries(ORDINARY_WORDS).map(([code, set]) => [set, code]));
const MERGED = new Map();

/**
 * Whether a saved dictionary word should leave the engine's casing alone: it is
 * a plain name (one word, its only capital the first letter, as "Hans" or
 * "Søren") and its lower-case form is an ordinary word in `languages`.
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
  if (!/^\p{Lu}\p{Ll}+$/u.test(trimmed)) return false;
  const words = languages instanceof Set ? languages : ordinaryWordsFor(languages);
  return words.has(trimmed.toLowerCase());
}

/**
 * The ordinary words for the languages the user dictates in.
 *
 * With no languages, or none that has a list (the user chose auto-detect and
 * never picked a spoken set), every list applies: the app cannot tell which
 * language the next dictation is in, so a word that is ordinary in any of them
 * keeps the engine's casing.
 *
 * @param {unknown} languages ISO 639-1 codes, such as ["da", "en"]
 * @returns {ReadonlySet<string>}
 */
export function ordinaryWordsFor(languages) {
  if (!Array.isArray(languages)) return ALL_ORDINARY_WORDS;
  const sets = [];
  for (const code of languages) {
    const key = typeof code === "string" ? code.trim().toLowerCase() : "";
    const set = Object.hasOwn(ORDINARY_WORDS, key) ? ORDINARY_WORDS[key] : undefined;
    if (set && !sets.includes(set)) sets.push(set);
  }
  if (sets.length === 0) return ALL_ORDINARY_WORDS;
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
