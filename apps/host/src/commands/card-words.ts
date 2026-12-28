import type { CommandResource } from "@opensteer/protocol/command-table";
import {
  commandPath,
  commandReviewFields,
  commandValueText,
  nameList as list,
  quotedName,
} from "@opensteer/protocol/command-review";
import { isPlainName } from "@opensteer/protocol/plain-name";

export const capital = (text: string) => `${text[0]!.toUpperCase()}${text.slice(1)}`;

/** A thing as the Home finds it by its ID. */
export interface FoundThing {
  /** In quotes, as a card says it. */
  readonly name: string;
  readonly platform?: string;
  /** Whether the name reads as what it is (`isPlainName`); else it stands only beside the ID. */
  readonly plain: boolean;
  /** Whether that name alone tells which one it is, as no other has it. */
  readonly tells: boolean;
  /** What else a person knows it by, where the name does not tell. */
  readonly since?: { readonly did: "connected" | "added" | "started"; readonly at: string };
  /** Of a plugin: whether the version that is on takes accounts. */
  readonly takesAccounts?: boolean;
}

/** A thing a card names: what a command governs, or an account a plugin uses. */
export type NamedThing =
  | CommandResource
  | { readonly kind: "plugin-account"; readonly pluginId: string; readonly id: string };

/**
 * A value of the proposed command with where it is, so whatever puts it into words can say that it
 * did (`CardWords`). A value from anywhere else has no path.
 */
export class Sent<T> {
  readonly value: T;
  readonly path: string | null;
  constructor(value: T, path: string | null = null) {
    this.value = value;
    this.path = path;
  }
  at<K extends keyof T & string>(key: K): Sent<T[K]> {
    return new Sent(this.value[key], this.path === null ? null : this.path + commandPath([key]));
  }
}
export const each = <T>(sent: Sent<readonly T[] | undefined>): Sent<T>[] =>
  (sent.value ?? []).map(
    (value, index) =>
      new Sent(value, sent.path === null ? null : sent.path + commandPath([String(index)])),
  );

/** Every value in this, by its path. */
const leaves = ({ path, value }: Sent<unknown>): string[] =>
  path === null
    ? []
    : commandReviewFields({ at: JSON.parse(JSON.stringify(value ?? null)) }).flatMap((field) =>
        field.value === null ? [] : [path + field.path.slice("/at".length)],
      );

/**
 * The words of one card, and which values of the command they say. A value counts as said only when
 * the function that puts it into words records it, and only with all of its entry: a thing with
 * everything that is chosen for it. Where one value of an entry can't be said, or nobody has written
 * words for it, the whole entry stays on the card as data, so that nobody has to guess which of two
 * things a value is about.
 */
export class CardWords {
  readonly find: (thing: NamedThing) => Promise<FoundThing | null>;
  readonly #said = new Set<string>();
  readonly #later = new Map<string, string>();
  readonly #accountsLater = new Set<string>();
  #whole = true;
  /** What to put beside a value that is shown because its name does not tell which one it is. */
  readonly notes = new Map<string, FoundThing>();
  constructor(find: (thing: NamedThing) => Promise<FoundThing | null>) {
    this.find = find;
  }
  async entry<T>(sent: Sent<unknown>, put: (words: EntryWords) => T | Promise<T>): Promise<T> {
    const words = new EntryWords(this);
    const result = await put(words);
    const all = leaves(sent);
    if (all.every((path) => words.said.has(path))) for (const path of all) this.#said.add(path);
    return result;
  }
  /** The words say this one value, which is an entry by itself. */
  say(sent: Sent<unknown>, so = true): void {
    if (so && sent.path !== null) this.#said.add(sent.path);
  }
  /** Something here has no true words, and is no value of the command: all of that is shown. */
  showAll(): void {
    this.#whole = false;
  }
  /** Words that say nothing of the command. */
  aside(): EntryWords {
    return new EntryWords(new CardWords(this.find));
  }
  /** These words name something that grows: the card says once, at its end, that it does. */
  later(phrase: string, things: string): string {
    this.#later.set(phrase, things);
    return phrase;
  }
  /** A plugin that takes no accounts, given with every one it may take later. */
  accountsLater(plugin: string): void {
    this.#accountsLater.add(plugin);
  }
  /** That line: what in these words takes in what is added later. */
  laterLine(): string[] {
    const open = new Map(this.#later);
    if (open.has("all tools")) open.delete("all");
    if (open.has("can only read")) open.delete("only to read");
    const phrases = [...open.keys()].map(
      (phrase, index) => `“${index ? phrase : capital(phrase)}”`,
    );
    const things = new Set(open.values());
    const said = phrases.length
      ? [
          `${list(phrases)} include${phrases.length === 1 ? "s" : ""} ${things.size === 1 ? [...things][0] : "ones"} added later.`,
        ]
      : [];
    if (this.#accountsLater.size)
      said.push(
        `If a later version of ${list([...this.#accountsLater])} takes accounts, they are included too.`,
      );
    return said.length ? [said.join(" ")] : [];
  }
  /** Where each value of the command is that these words say. */
  paths(command: Readonly<Record<string, unknown>>): string[] {
    return commandReviewFields(command).flatMap(({ path, value }) =>
      this.#whole && value !== null && this.#said.has(path) ? [path] : [],
    );
  }
}

/** Puts one entry into words, and keeps which of its values they say. */
export class EntryWords {
  readonly card: CardWords;
  readonly said = new Set<string>();
  constructor(card: CardWords) {
    this.card = card;
  }
  /** These words say this value, where they are about just that. */
  say(sent: Sent<unknown>, so = true): void {
    if (so && sent.path !== null) this.said.add(sent.path);
  }
  /**
   * What a person calls a thing. A name that others have too is said, and that it does not tell
   * which one: that is the value's to show. One that is no value has its ID beside it here.
   */
  async name(thing: NamedThing, otherwise: string, sent?: Sent<string>): Promise<string> {
    const found = await this.card.find(thing);
    if (found?.tells) {
      if (sent) this.say(sent);
      return found.name;
    }
    if (!sent || sent.path === null) return found ? `${found.name} (${thing.id})` : `${thing.id}`;
    if (found) this.card.notes.set(sent.path, found);
    return found?.plain ? `${found.name} (which one is shown below)` : otherwise;
  }
  /** A name or an identifier the agent sent, whole, where it reads as what it is. */
  quoted(sent: Sent<string>): string {
    if (isPlainName(sent.value, 4_096)) {
      this.say(sent);
      return quotedName(sent.value, 4_096);
    }
    return sent.path === null ? commandValueText(sent.value) : "one shown below";
  }
  device(sent: Sent<string>): Promise<string> {
    return this.name({ kind: "device", id: sent.value }, "a device (shown below)", sent);
  }
  account(pluginId: string, sent: Sent<string>): Promise<string> {
    const id = { kind: "plugin-account", pluginId, id: sent.value } as const;
    return this.name(id, "", sent).then((name) =>
      name ? `account ${name}` : "an account shown below",
    );
  }
}
