/**
 * The words of a stored or imported dictionary. A hand-edited or older
 * settings file can hold entries that are not text; the Dictionary page
 * renders and filters each entry as a string, so one of them crashed it.
 */
export function dictionaryWordsFrom(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((word): word is string => typeof word === "string")
    : [];
}
