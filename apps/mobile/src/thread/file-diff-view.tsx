import {
  fileDiffCounts,
  fileDiffNote,
  fileDiffPreviewLines,
  foundFileFolder,
  foundFileName,
  type DiffLine,
  type FileDiff,
} from "@opensteer/client/host";
import { fileIcon } from "@opensteer/client/references";
import { useState, type ReactNode } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import { color, radius, space, touchTarget, type } from "../theme.js";
import { AppText, monoFontFamily } from "../ui/primitives.js";
import { referenceSymbols } from "../ui/reference-symbols.js";
import { Symbol } from "../ui/symbol.js";

const signs = { added: "+", context: " ", gap: "", removed: "−" } as const;

/** What a step changed in one file: its name, its counts, and the lines taken out and put in. */
export function FileDiffView({ file }: { readonly file: FileDiff }): ReactNode {
  const [whole, setWhole] = useState(false);
  const shown = whole ? file.lines : file.lines.slice(0, fileDiffPreviewLines);
  const hidden = file.lines.length - shown.length;
  const under = fileDiffNote(file) ?? foundFileFolder(file.path);
  return (
    <View style={styles.file}>
      <View
        accessibilityLabel={[
          file.path,
          fileDiffNote(file),
          file.binary ? null : fileDiffCounts(file),
        ]
          .filter(Boolean)
          .join(", ")}
        accessible
        style={styles.head}
      >
        <Symbol name={referenceSymbols[fileIcon(file.path)]} size={14} tint={color.muted} />
        <View style={styles.name}>
          <AppText numberOfLines={1} role="secondaryMedium">
            {foundFileName(file.path)}
          </AppText>
          {under ? (
            <AppText numberOfLines={1} role="caption" tone="muted">
              {under}
            </AppText>
          ) : null}
        </View>
        {file.binary ? null : (
          <AppText role="caption">
            <AppText role="caption" style={styles.added}>{`+${file.added}`}</AppText>{" "}
            <AppText role="caption" style={styles.removed}>{`−${file.removed}`}</AppText>
          </AppText>
        )}
      </View>
      {file.binary ? (
        <AppText role="caption" style={styles.note} tone="muted">
          Not a text file.
        </AppText>
      ) : (
        shown.map((line, index) => <Line key={index} line={line} />)
      )}
      {hidden > 0 ? (
        <Pressable accessibilityRole="button" onPress={() => setWhole(true)} style={styles.more}>
          <AppText role="caption">
            {`Show ${hidden.toLocaleString()} more ${hidden === 1 ? "line" : "lines"}`}
          </AppText>
        </Pressable>
      ) : null}
    </View>
  );
}

function Line({ line }: { readonly line: DiffLine }): ReactNode {
  if (line.kind === "gap") return <View style={styles.gap} />;
  const marked = line.kind !== "context";
  return (
    <View
      style={[
        styles.line,
        line.kind === "added" && styles.lineAdded,
        line.kind === "removed" && styles.lineRemoved,
      ]}
    >
      <AppText
        accessibilityLabel={marked ? line.kind : ""}
        role="caption"
        style={[
          styles.sign,
          line.kind === "added" && styles.added,
          line.kind === "removed" && styles.removed,
        ]}
      >
        {signs[line.kind]}
      </AppText>
      <AppText role="caption" selectable style={[styles.text, marked && styles.textMarked]}>
        {line.text || " "}
      </AppText>
    </View>
  );
}

const styles = StyleSheet.create({
  added: { color: color.green },
  file: {
    backgroundColor: color.surfaceCode,
    borderColor: color.line,
    borderRadius: radius.sm,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: "hidden",
    paddingBottom: space[6],
  },
  gap: {
    backgroundColor: color.line,
    height: StyleSheet.hairlineWidth,
    marginHorizontal: space[12],
    marginVertical: space[6],
  },
  head: {
    alignItems: "center",
    flexDirection: "row",
    gap: space[8],
    paddingHorizontal: space[12],
    paddingVertical: space[8],
  },
  line: { flexDirection: "row", paddingHorizontal: space[12] },
  lineAdded: { backgroundColor: color.greenWash },
  lineRemoved: { backgroundColor: color.redWash },
  more: { justifyContent: "center", minHeight: touchTarget, paddingHorizontal: space[12] },
  name: { flex: 1, minWidth: 0 },
  note: { paddingHorizontal: space[12], paddingVertical: space[4] },
  removed: { color: color.red },
  sign: { ...type.caption, fontFamily: monoFontFamily, width: 14 },
  text: { ...type.caption, color: color.muted, flex: 1, fontFamily: monoFontFamily },
  textMarked: { color: color.textSoft },
});
