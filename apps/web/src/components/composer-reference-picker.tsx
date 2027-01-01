import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import { classifyHref } from "@opensteer/core";
import { collectComposerTokens, fileIcon, hrefIcon } from "@opensteer/client/references";
import {
  commandQuery,
  composerReferenceCandidates,
  fileMention,
  fileSearchTrouble,
  foundFileFolder,
  foundFileName,
  sameItems,
  searchCommands,
  type ComposerLinkCandidate as HostLinkCandidate,
  type FileSearchPlace,
  type HostClient,
  type HostSnapshot,
  type PlaceItem,
} from "@opensteer/client/host";
import { useFileSearch, useHostSelectorWhen } from "@opensteer/client/react";
import type { FoundFile, HarnessCommand } from "@opensteer/protocol";
import { Icon, type IconName } from "./icon.js";
import { referenceGlyphs } from "./references/reference-glyphs.js";
import type { ComposerEditorControl } from "./composer-editor.js";
import { PlaceMark } from "./workspace/place-mark.js";
import { mentionListHeight, mentionRoom } from "./workspace/place-picker.js";

/** Something the `@` list can write into the words; its group is read from where it links. */
export type ComposerLinkCandidate = Pick<HostLinkCandidate, "key" | "label" | "markdown">;

/** Personal links for an `@` query, from what this Host already holds. */
export function personalReferenceCandidates(
  hostClient: HostClient,
  query: string,
): readonly ComposerLinkCandidate[] {
  return composerReferenceCandidates(hostClient.getSnapshot(), query);
}

/** The heading a candidate is listed under, and its glyph, from where its link goes. */
export function referenceGroup(candidate: ComposerLinkCandidate): {
  readonly group: string;
  readonly glyph: IconName;
} {
  const href = collectComposerTokens(candidate.markdown, { commitTrailing: true })[0]?.href ?? "";
  const target = classifyHref(href);
  const glyph = referenceGlyphs[hrefIcon(href)];
  if (target.kind === "reference")
    switch (target.reference.kind) {
      case "task":
        return { group: "Recent tasks", glyph };
      case "automation":
        return { group: "Automations", glyph };
      case "computer":
        return { group: "Computers", glyph };
      default:
        return { group: "References", glyph };
    }
  return { group: "References", glyph };
}

const groupOrder = ["Recent tasks", "Automations", "Computers", "References"];
const perGroup = 6;

export type ReferencePickerRow =
  | {
      readonly kind: "link";
      readonly candidate: ComposerLinkCandidate;
      readonly glyph: IconName;
      readonly group: string;
    }
  | { readonly kind: "place"; readonly place: PlaceItem; readonly group: string }
  | { readonly kind: "file"; readonly file: FoundFile; readonly group: string }
  | { readonly kind: "command"; readonly command: HarnessCommand; readonly group: string };

/** The task's folder `@` finds files in, and the computer it is on. */
export interface ComposerFiles {
  readonly client: Pick<HostClient, "searchFiles" | "getSnapshot" | "subscribe">;
  readonly computer: string | null;
  readonly place: FileSearchPlace;
}

/** What the picker writes for a row: a place goes beside the words instead. */
function written(row: ReferencePickerRow): string {
  switch (row.kind) {
    case "link":
      return `${row.candidate.markdown} `;
    case "file":
      return `${fileMention(row.file)} `;
    case "command":
      return `/${row.command.name} `;
    case "place":
      return "";
  }
}

const listId = "composer-mention-list";
const optionId = (index: number) => `composer-mention-option-${index}`;

/**
 * Links grouped by kind, then the places a message can include, then files, which arrive after the
 * list is open and so never move what is above them.
 */
export function referencePickerRows(
  links: readonly ComposerLinkCandidate[],
  places: readonly PlaceItem[],
  files: readonly FoundFile[] = [],
  chosenLink?: string,
): readonly ReferencePickerRow[] {
  const grouped = new Map<string, ReferencePickerRow[]>();
  for (const candidate of links) {
    const { group, glyph } = referenceGroup(candidate);
    const rows = grouped.get(group) ?? [];
    // A newer task can push the chosen match past the cutoff. Keep it in the last slot.
    if (rows.length === perGroup && candidate.key === chosenLink) rows.pop();
    if (rows.length < perGroup) rows.push({ kind: "link", candidate, glyph, group });
    grouped.set(group, rows);
  }
  return [
    ...groupOrder.flatMap((group) => grouped.get(group) ?? []),
    ...places.map((place): ReferencePickerRow => ({
      kind: "place",
      place,
      group: "Include context",
    })),
    ...files.map((file): ReferencePickerRow => ({ kind: "file", file, group: "Files" })),
  ];
}

/**
 * `@` at a word start: references and files to write into the words and places to include with
 * the message, inline at the caret. Headings appear once there is more than one kind. `/` at the
 * start of the message lists the engine's commands in the same way, across the whole box.
 */
export function ComposerReferencePicker({
  active,
  below,
  hostClient,
  left,
  note,
  onPick,
  rows,
}: {
  readonly active: number;
  /** Opens under the words, when there is no room above them. */
  readonly below: boolean;
  readonly hostClient: HostClient | null;
  /** The caret's offset in the composer, so the list opens where the words are. */
  readonly left: number;
  /** Said under the rows: files on their way, or why there are none. */
  readonly note: string | null;
  readonly onPick: (row: ReferencePickerRow) => void;
  readonly rows: readonly ReferencePickerRow[];
}) {
  const listRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    listRef.current
      ?.querySelector<HTMLElement>(".picker__row.is-active")
      ?.scrollIntoView({ block: "nearest" });
  }, [active]);
  if (rows.length === 0 && note === null) return null;
  const headed = rows.some((row) => row.group !== rows[0]?.group);
  const commands = rows[0]?.kind === "command";
  return (
    <div
      aria-label={commands ? "Commands" : "Mention"}
      className={[
        "mention-list",
        below ? "mention-list--below" : "",
        commands ? "mention-list--commands" : "",
      ]
        .filter(Boolean)
        .join(" ")}
      id={listId}
      ref={listRef}
      role="listbox"
      style={{ left: commands ? 0 : left }}
    >
      {rows.map((row, index) => {
        const heading =
          headed && row.group !== rows[index - 1]?.group ? (
            <p aria-hidden className="mention-list__heading" key={`heading:${row.group}`}>
              {row.group}
            </p>
          ) : null;
        const selected = index === active;
        const common = {
          "aria-selected": selected,
          className: `picker__row place-pick${row.kind === "place" ? "" : " reference-pick"}${selected ? " is-active" : ""}`,
          id: optionId(index),
          onClick: () => onPick(row),
          // The field keeps its caret while a row is chosen with the pointer.
          onMouseDown: (event: React.MouseEvent) => event.preventDefault(),
          role: "option",
          tabIndex: -1,
          type: "button",
        } as const;
        return [
          heading,
          row.kind === "link" ? (
            <button key={row.candidate.key} {...common}>
              <Icon name={row.glyph} />
              <span className="place-pick__title">{row.candidate.label}</span>
            </button>
          ) : row.kind === "file" ? (
            <button key={`file:${row.file.path}`} title={row.file.path} {...common}>
              <Icon
                name={
                  referenceGlyphs[
                    row.file.kind === "directory" ? "folder" : fileIcon(row.file.path)
                  ]
                }
              />
              <span className="file-pick__name">{foundFileName(row.file.path)}</span>{" "}
              <span className="file-pick__folder">{foundFileFolder(row.file.path)}</span>
            </button>
          ) : row.kind === "command" ? (
            <button key={`command:${row.command.name}`} title={row.command.description} {...common}>
              <span className="command-pick__name">
                /{row.command.name}
                {row.command.argumentHint ? (
                  <span className="command-pick__hint"> {row.command.argumentHint}</span>
                ) : null}
              </span>{" "}
              <span className="command-pick__detail">{row.command.description}</span>
              {row.command.kind === "skill" ? (
                <span className="command-pick__kind"> Skill</span>
              ) : null}
            </button>
          ) : (
            <button key={row.place.key} {...common}>
              {hostClient ? <PlaceMark hostClient={hostClient} icon={row.place.icon} /> : null}
              <span className="place-pick__title">{row.place.title}</span>
              {row.place.device && row.place.device.name !== row.place.title ? (
                <span className="place-pick__device">{row.place.device.name}</span>
              ) : null}
            </button>
          ),
        ];
      })}
      {note === null ? null : (
        <p className="mention-list__note" role="status">
          {note}
        </p>
      )}
    </div>
  );
}

interface MentionQuery {
  /** Follow the first result until an arrow chooses a link by key or another row by index. */
  readonly choice: number | string | null;
  readonly kind: "command" | "mention";
  /** No room for the list above the words: it opens below them. */
  readonly below: boolean;
  readonly left: number;
  readonly query: string;
  /** Where the "@" or "/" is in the source. */
  readonly start: number;
}

const taskDirectory = ({ threads, tasks, activeTasks, doneTasks }: HostSnapshot) => [
  threads,
  tasks?.entries,
  activeTasks,
  doneTasks,
];
const closedDirectory: ReturnType<typeof taskDirectory> = [];

/**
 * The `@` and `/` list for one editor: an "@query" at a word start, or a "/query" that opens the
 * message, before a collapsed caret, opens it; a pick replaces the query with what it writes (one
 * undo step) or, for a place, removes it and hands the place on.
 */
export function useReferencePicker({
  commands = null,
  editor,
  field,
  files = null,
  hostClient,
  links,
  places,
  onPick,
}: {
  /** What the engine that will read the message runs after a `/`. */
  readonly commands?: readonly HarnessCommand[] | null | undefined;
  readonly editor: RefObject<ComposerEditorControl | null>;
  /** The editable element; the list opens inside the box it sits in. */
  readonly field: RefObject<HTMLElement | null>;
  readonly files?: ComposerFiles | null | undefined;
  readonly hostClient: HostClient | null;
  readonly links: ((query: string) => readonly ComposerLinkCandidate[]) | null;
  readonly places: ((query: string) => readonly PlaceItem[]) | null;
  /** After a pick has changed the words; a place is still to be included. */
  readonly onPick?: ((row: ReferencePickerRow) => void) | undefined;
}): {
  /** The highlighted row, for the field to name to a screen reader. */
  readonly activeId: string | undefined;
  readonly close: () => void;
  readonly expanded: boolean;
  readonly keyDown: (event: KeyboardEvent) => boolean;
  readonly list: ReactNode;
  readonly open: boolean;
  readonly read: () => void;
} {
  const [mention, setMention] = useState<MentionQuery | null>(null);
  const choice = mention?.choice ?? 0;
  const chosenLink = typeof choice === "string" ? choice : undefined;
  // A task can change in the directory without changing the shell's loaded threads.
  // If an arrow chose another row by index, leave the tasks above it in place.
  useHostSelectorWhen(
    hostClient,
    links !== null && mention?.kind === "mention" && typeof mention.choice !== "number",
    taskDirectory,
    closedDirectory,
    sameItems,
  );
  const found = useFileSearch(
    files?.client ?? null,
    files?.place ?? null,
    mention?.kind === "mention" ? mention.query : null,
  );
  const rows: readonly ReferencePickerRow[] = !mention
    ? []
    : mention.kind === "command"
      ? searchCommands(commands ?? [], mention.query).map((command) => ({
          kind: "command" as const,
          command,
          group: "Commands",
        }))
      : referencePickerRows(
          links?.(mention.query) ?? [],
          places?.(mention.query) ?? [],
          found.entries,
          chosenLink,
        );
  const activeIndex = (rows: readonly ReferencePickerRow[]) =>
    typeof choice === "string"
      ? rows.findIndex((row) => row.kind === "link" && row.candidate.key === choice)
      : rows[choice]
        ? choice
        : 0;
  const active = activeIndex(rows);
  // A directory update can empty the list without changing the query. Editing or closing
  // replaces the query, so an unmatched word can still be sent normally.
  const shownDefault = useRef<MentionQuery | null>(null);
  const firstKind = rows[0]?.kind;
  useLayoutEffect(() => {
    if (!mention || firstKind)
      shownDefault.current = firstKind === "link" && mention?.choice === null ? mention : null;
  }, [firstKind, mention]);
  const note = found.trouble
    ? fileSearchTrouble(found.trouble, files?.computer ?? null)
    : found.searching
      ? "Searching files…"
      : null;
  const read = () => {
    const control = editor.current;
    const run = control?.caretRun() ?? null;
    const command =
      run && commands?.length && !control?.readSnapshot().text.slice(0, run.start).trim()
        ? commandQuery(run.text)
        : null;
    const at = run ? run.text.lastIndexOf(command === null ? "@" : "/") : -1;
    const query = run && at !== -1 ? run.text.slice(at + 1) : "";
    if (
      !run ||
      !control ||
      at === -1 ||
      (command === null &&
        (!(links || places || files) ||
          /\s/u.test(query) ||
          (at > 0 && !/\s/u.test(run.text.charAt(at - 1)))))
    ) {
      setMention(null);
      return;
    }
    const start = run.start + at;
    // The list opens at the "@", kept inside the box it opens from.
    const parent = field.current?.offsetParent;
    const box = parent instanceof HTMLElement ? parent : null;
    const room = box?.clientWidth ?? 300;
    const caret = control.coordsAt(start);
    const offset = caret && box ? caret.left - box.getBoundingClientRect().left : 0;
    const space = box ? mentionRoom(box) : null;
    const kind = command === null ? "mention" : "command";
    setMention((current) => ({
      // Another word lists other rows: the best of them is the one Enter takes.
      choice:
        current?.start === start && current.query === query && current.kind === kind
          ? current.choice
          : null,
      kind,
      below: space !== null && space.above < mentionListHeight && space.below > space.above,
      left: Math.max(0, Math.min(offset, room - Math.min(300, room))),
      query,
      start,
    }));
  };
  const pick = (row: ReferencePickerRow) => {
    const control = editor.current;
    if (!mention || !control) return;
    // The "@" or "/" and what followed it were only how the row was found.
    const range = { start: mention.start, end: mention.start + 1 + mention.query.length };
    setMention(null);
    control.replace(range, written(row), { historyGroup: "edit" });
    control.focus();
    onPick?.(row);
  };
  const keyDown = (event: KeyboardEvent): boolean => {
    if (!mention) return false;
    if (rows.length === 0 && chosenLink === undefined && shownDefault.current !== mention)
      return false;
    if (rows.length > 0 && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
      const next =
        event.key === "ArrowDown"
          ? (active + 1) % rows.length
          : active > 0
            ? active - 1
            : rows.length - 1;
      const row = rows[next]!;
      setMention({ ...mention, choice: row.kind === "link" ? row.candidate.key : next });
      return true;
    }
    if (event.key === "Enter" || event.key === "Tab") {
      let row = rows[active];
      // Editors with only a lookup (such as a queued edit) cannot subscribe to the directory.
      if (!hostClient && links && row?.kind === "link") {
        const latest = referencePickerRows(links(mention.query), [], [], chosenLink);
        row = latest[activeIndex(latest)];
      }
      // A rename can remove even the last match. Don't substitute another row or send the draft.
      if (row) pick(row);
      else setMention(null);
      return true;
    }
    if (event.key === "Escape") {
      event.stopPropagation();
      setMention(null);
      return true;
    }
    return false;
  };
  return {
    activeId: rows[active] ? optionId(active) : undefined,
    close: () => setMention(null),
    expanded: mention !== null && rows.length > 0,
    keyDown,
    list: mention ? (
      <ComposerReferencePicker
        active={active}
        below={mention.below}
        hostClient={hostClient}
        left={mention.left}
        note={note}
        onPick={pick}
        rows={rows}
      />
    ) : null,
    open: mention !== null,
    read,
  };
}
