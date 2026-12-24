import { commandNameLimit, outsideName, quotedName, quotedNames } from "./command-review.js";

/**
 * Whether a name may stand for the thing it names. It may where every letter can only be read as
 * what it is: digits, common punctuation, the Latin letters of everyday European names, and words
 * of one script none of whose letters looks like a Latin one. Any other name, Cyrillic and Greek
 * ones too, stands beside the thing's ID, which costs a line and tells it apart for certain.
 */

/** Without the dotless ı, the small capital ĸ and Ð, which looks the same as Đ. */
const latin = /^[ !#-_a-{}~’–—À-ÏÑ-ÖØ-öø-İĲ-ķĹ-ž]*$/u;
/** Whole words of one script: none has a letter of another beside it. */
const otherWords = [
  "Arabic",
  "Devanagari",
  "Han",
  "Hangul",
  "Hebrew",
  "Hiragana",
  "Katakana",
  "Thai",
].map(
  (script) =>
    new RegExp(
      `(?<![\\p{L}\\p{M}])(?:(?=[\\p{L}\\p{M}])\\p{Script_Extensions=${script}})+(?![\\p{L}\\p{M}])`,
      "gu",
    ),
);

export function isPlainName(value: string, maximum = commandNameLimit): boolean {
  const composed = value.normalize("NFC");
  return (
    outsideName(value, maximum) === value &&
    // What only looks like other letters, such as full-width ones, a ligature or the long s.
    composed.normalize("NFKC") === composed &&
    // Two single quotes read as the Home's own closing one.
    !/['’]{2}/u.test(value) &&
    otherWords.some((words) => latin.test(composed.replace(words, "")))
  );
}

/** Letters with a stroke through them, which no form of Unicode takes apart. */
const stroked: Readonly<Record<string, string>> = { đ: "d", ħ: "h", ł: "l", ø: "o", ŧ: "t" };
/** Two names a person could take for the same one are equal here. */
export const foldedName = (value: string) =>
  value
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[đħłøŧ]/gu, (letter) => stroked[letter]!)
    .replace(/[^\p{L}\p{N}]/gu, "");

/** Things in words that show none of their values: each by its name, and by its ID where that does not tell. */
export function namedOrShown(
  things: readonly { readonly id: string; readonly name: string }[],
  kind: string,
): string[] {
  return [
    ...quotedNames(
      things.flatMap(({ name }) => (isPlainName(name) ? [name] : [])),
      kind,
    ),
    ...things.flatMap(({ id, name }) => (isPlainName(name) ? [] : [`${quotedName(name)} (${id})`])),
  ];
}
