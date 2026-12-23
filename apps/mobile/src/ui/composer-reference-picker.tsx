import {
  commandQuery,
  composerReferenceCandidates,
  fileMention,
  fileSearchTrouble,
  foundFileFolder,
  foundFileName,
  searchCommands,
  type ComposerLinkCandidate,
  type FileSearchPlace,
  type HostClient,
  type HostSnapshot,
  type PlaceItem,
} from "@opensteer/client/host";
import { useFileSearch, useListedPlaces } from "@opensteer/client/react";
import {
  collectComposerTokens,
  fileIcon,
  referenceIcon,
  type ComposerEditorHandle,
} from "@opensteer/client/references";
import { classifyHref } from "@opensteer/core";
import type { HarnessCommand } from "@opensteer/protocol";
import type { ReactNode, RefObject } from "react";
import { Pressable, ScrollView, StyleSheet, View } from "react-native";
import { color, controlFontScaleLimit, material, radius, space, touchTarget } from "../theme.js";
import type { NativeMenuOption } from "../thread/composer-menu.js";
import { PlaceMark } from "../thread/shelf/place-mark.js";
import { AppText } from "./primitives.js";
import { referenceSymbols } from "./reference-symbols.js";
import { Symbol, type SFSymbolName } from "./symbol.js";

/**
 * One row an `@` or a `/` offers: a link or a command it writes into the words, or a place it puts
 * on the message beside them.
 */
export type ReferenceRow =
  | {
      readonly kind: "link";
      readonly key: string;
      readonly label: string;
      readonly markdown: string;
      readonly icon: SFSymbolName;
      /** The folder a file is in. */
      readonly detail?: string;
    }
  | {
      readonly kind: "command";
      readonly key: string;
      readonly label: string;
      readonly command: HarnessCommand;
    }
  | {
      readonly kind: "place";
      readonly key: string;
      readonly label: string;
      readonly place: PlaceItem;
    };

export interface ReferenceSection {
  readonly title: string;
  readonly rows: readonly ReferenceRow[];
  /** How many of its rows are listed; a few when not said, as others follow them. */
  readonly shown?: number;
}

/** The picker stays a few rows above the keyboard and scrolls; typing narrows it. */
const visibleRows = 5;
const sectionRows = 3;
const listedRows = 40;

/** The word typed after an `@` at the caret, and where its `@` starts; null with none open. */
export function activeReferenceQuery(
  text: string,
  caret: number,
): { readonly query: string; readonly start: number } | null {
  const match = /(^|\s)@([^\s@[\]()]*)$/u.exec(text.slice(0, caret));
  if (match === null) return null;
  return { query: match[2]!, start: caret - match[2]!.length - 1 };
}

/** Replaces the open `@query` with the reference and a space, as one edit. */
export function insertReference(
  editor: ComposerEditorHandle | null,
  open: { readonly start: number },
  caret: number,
  markdown: string,
): void {
  editor?.replace({ start: open.start, end: caret }, `${markdown} `);
}

/** Takes the open `@query` out of the words: what it found went beside them. */
export function clearReference(
  editor: ComposerEditorHandle | null,
  open: { readonly start: number },
  caret: number,
): void {
  editor?.replace({ start: open.start, end: caret }, "");
}

/** The + menu starts the same search as typing @ and gives the editor focus back. */
export function referenceMenuOption(
  input: RefObject<ComposerEditorHandle | null>,
  disabled: boolean,
): NativeMenuOption {
  return {
    disabled,
    icon: "link",
    id: "add-reference",
    label: "Add a reference…",
    onPress: () => {
      const editor = input.current;
      if (editor === null) return;
      const { selection, text } = editor.readSnapshot();
      const before = text.slice(0, selection.start);
      editor.replace(selection, before === "" || /\s$/u.test(before) ? "@" : " @");
      editor.focus();
    },
  };
}

/** Recent tasks, automations and computers, from what the Host already sent. */
export function personalReferenceSections(
  snapshot: HostSnapshot,
  query: string,
  /** The task being written in: a reference to itself says nothing. */
  threadId: string | null,
): readonly ReferenceSection[] {
  const groups: Record<"task" | "automation" | "computer", ReferenceRow[]> = {
    task: [],
    automation: [],
    computer: [],
  };
  for (const candidate of composerReferenceCandidates(snapshot, query)) {
    const target = classifyHref(candidateHref(candidate));
    if (target.kind !== "reference" || target.reference.id === threadId) continue;
    const kind = target.reference.kind;
    if (kind !== "task" && kind !== "automation" && kind !== "computer") continue;
    groups[kind].push({
      icon: referenceSymbols[referenceIcon(kind)],
      key: candidate.key,
      kind: "link",
      label: candidate.label,
      markdown: candidate.markdown,
    });
  }
  return [
    { title: "Recent tasks", rows: groups.task },
    { title: "Automations", rows: groups.automation },
    { title: "Computers", rows: groups.computer },
  ];
}

function candidateHref(candidate: ComposerLinkCandidate): string {
  const [link] = collectComposerTokens(candidate.markdown, { commitTrailing: true });
  return link?.href ?? "";
}

/**
 * What is offered for the word at the caret in one message box: after `@`, places, tasks,
 * automations, computers and files of the task's folder; after a `/` that opens the message, the
 * engine's own commands and skills.
 */
export function ComposerPicker({
  caret,
  commands,
  editor,
  files,
  hostClient,
  onPlace,
  placeSection,
  text,
  threadId,
}: {
  /** The field's words and caret; null text while it takes none. */
  readonly text: string | null;
  readonly caret: number;
  /** What the engine that will read the message runs. */
  readonly commands: readonly HarnessCommand[] | undefined;
  readonly editor: RefObject<ComposerEditorHandle | null>;
  readonly files: { readonly computer: string | null; readonly place: FileSearchPlace } | null;
  readonly hostClient: HostClient;
  readonly onPlace: (place: PlaceItem) => void;
  /** The open places, as they are while the picker is open, that match the query. */
  readonly placeSection: (open: readonly PlaceItem[], query: string) => ReferenceSection;
  readonly threadId: string | null;
}): ReactNode {
  const command = text === null ? null : commandQuery(text.slice(0, caret));
  const reference = text === null ? null : activeReferenceQuery(text, caret);
  const found = useFileSearch(hostClient, files?.place ?? null, reference?.query ?? null);
  // Tabs come and go while a person looks at them; nothing follows them with the picker closed.
  const openPlaces = useListedPlaces(hostClient, command === null && reference !== null);
  const query = command === null ? reference?.query : command;
  if (query === undefined) return null;
  const open = { start: caret - query.length - 1 };
  // The rest is read when the picker opens and as the query narrows.
  const sections: readonly ReferenceSection[] =
    command === null
      ? [
          placeSection(openPlaces, query),
          ...personalReferenceSections(hostClient.getSnapshot(), query, threadId),
          {
            rows: found.entries.map((file) => ({
              detail: foundFileFolder(file.path),
              icon: referenceSymbols[file.kind === "directory" ? "folder" : fileIcon(file.path)],
              key: `file:${file.path}`,
              kind: "link",
              label: foundFileName(file.path),
              markdown: fileMention(file),
            })),
            shown: listedRows,
            title: "Files",
          },
        ]
      : [
          {
            rows: searchCommands(commands ?? [], query).map((item) => ({
              command: item,
              key: `command:${item.name}`,
              kind: "command",
              label: `/${item.name}`,
            })),
            shown: listedRows,
            title: "Commands",
          },
        ];
  return (
    <ComposerReferencePicker
      hostClient={hostClient}
      note={
        found.trouble
          ? fileSearchTrouble(found.trouble, files?.computer ?? null)
          : found.searching
            ? "Searching files…"
            : null
      }
      onPick={(row) => {
        if (row.kind === "place") {
          clearReference(editor.current, open, caret);
          onPlace(row.place);
        } else
          insertReference(
            editor.current,
            open,
            caret,
            row.kind === "command" ? `/${row.command.name}` : row.markdown,
          );
      }}
      sections={sections}
    />
  );
}

/**
 * What the word at the caret offers, right above the composer and so above the keyboard: rows in
 * named groups, narrowed by what is typed. A place goes on the message; anything else is written
 * into the words.
 */
export function ComposerReferencePicker(props: {
  /** Reads a place's own icon; without it a place shows its kind's glyph. */
  readonly hostClient?: HostClient | null;
  /** Said under the rows: files on their way, or why there are none. */
  readonly note?: string | null;
  readonly sections: readonly ReferenceSection[];
  readonly onPick: (row: ReferenceRow) => void;
}): ReactNode {
  const shown = props.sections.flatMap((section) => {
    const rows = section.rows.slice(0, section.shown ?? sectionRows);
    return rows.length === 0 ? [] : [{ ...section, rows }];
  });
  const note = props.note ?? null;
  if (shown.length === 0 && note === null) return null;
  return (
    <ScrollView
      accessibilityLabel={shown[0]?.rows[0]?.kind === "command" ? "Commands" : "References"}
      accessibilityRole="menu"
      // A tap picks a row while the keyboard stays where it is.
      keyboardShouldPersistTaps="always"
      style={styles.list}
    >
      {shown.map((section, index) => (
        <View key={section.title} style={index > 0 && styles.separated}>
          <AppText
            maxFontSizeMultiplier={controlFontScaleLimit}
            role="caption"
            style={styles.heading}
            tone="muted"
          >
            {section.title}
          </AppText>
          {section.rows.map((row) => (
            <Pressable
              accessibilityHint={
                row.kind === "place"
                  ? "Includes it with your message"
                  : row.kind === "command"
                    ? "Writes it in your message"
                    : "Puts a link to it in your message"
              }
              accessibilityLabel={[row.label, rowDetail(row)].filter(Boolean).join(", ")}
              accessibilityRole="menuitem"
              key={row.key}
              onPress={() => props.onPick(row)}
              style={({ pressed }) => [styles.row, pressed && styles.pressed]}
            >
              <View style={styles.mark}>
                {row.kind === "place" ? (
                  <PlaceMark
                    hostClient={props.hostClient ?? null}
                    icon={row.place.icon}
                    size={16}
                  />
                ) : (
                  <Symbol
                    name={
                      row.kind === "link"
                        ? row.icon
                        : row.command.kind === "skill"
                          ? "sparkles"
                          : "terminal"
                    }
                    size={15}
                    tint={color.textSoft}
                  />
                )}
              </View>
              <View style={styles.label}>
                <AppText
                  maxFontSizeMultiplier={controlFontScaleLimit}
                  numberOfLines={1}
                  role="secondaryMedium"
                >
                  {row.label}
                </AppText>
                {rowDetail(row) ? (
                  <AppText
                    maxFontSizeMultiplier={controlFontScaleLimit}
                    numberOfLines={1}
                    role="caption"
                    tone="muted"
                  >
                    {rowDetail(row)}
                  </AppText>
                ) : null}
              </View>
            </Pressable>
          ))}
        </View>
      ))}
      {note === null ? null : (
        <View accessibilityLiveRegion="polite" style={styles.note}>
          <AppText maxFontSizeMultiplier={controlFontScaleLimit} role="caption" tone="muted">
            {note}
          </AppText>
        </View>
      )}
    </ScrollView>
  );
}

/** The second line of a row: a file's folder, or what a command takes and does. */
function rowDetail(row: ReferenceRow): string {
  if (row.kind === "link") return row.detail ?? "";
  if (row.kind === "place") return "";
  return [row.command.argumentHint, row.command.description].filter(Boolean).join(" · ");
}

const styles = StyleSheet.create({
  heading: { paddingHorizontal: space[14], paddingTop: space[8] },
  label: { flex: 1, minWidth: 0 },
  list: {
    ...material.float,
    borderRadius: radius.lg,
    flexGrow: 0,
    maxHeight: (visibleRows + 0.5) * touchTarget,
    overflow: "hidden",
  },
  mark: { alignItems: "center", width: 22 },
  note: { paddingHorizontal: space[14], paddingVertical: space[8] },
  pressed: { backgroundColor: color.surfacePressed },
  row: {
    alignItems: "center",
    flexDirection: "row",
    gap: space[10],
    minHeight: touchTarget,
    paddingHorizontal: space[14],
  },
  separated: { borderTopColor: color.line, borderTopWidth: StyleSheet.hairlineWidth },
});
