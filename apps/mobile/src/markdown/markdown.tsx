import { embeddedMediaType } from "@opensteer/shared/transcriptMedia";
import { TranscriptMedia, ExternalImage } from "./transcript-media.js";
import { MenuView, type MenuComponentRef } from "../ui/platform-menu.js";
import { useTranscriptImages, useTranscriptMedia, useTranscriptRun } from "@opensteer/client/react";
import { SelectableText } from "@opensteer/mobile-selectable-text";
import { classifyMarkdownImageSource } from "@opensteer/shared/markdownImages";
import type { MarkdownProfile } from "@opensteer/shared/personMarkdown";
import * as Haptics from "expo-haptics";
import {
  memo,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { Platform, ScrollView, StyleSheet, Text, useWindowDimensions, View } from "react-native";
import {
  EnrichedMarkdownText,
  type MarkdownCodeBlock,
  type MarkdownImageBlock,
  type MarkdownLinkOccurrence,
  type MarkdownStyle,
  type TextSelectionMenuConfig,
} from "react-native-enriched-markdown";
import { color, radius, space, type } from "../theme.js";
import { useConversationLinks, type LinkAction } from "../thread/link-context.js";
import { monoFontFamily } from "../ui/primitives.js";
import { AssetImage } from "./asset-image.js";
import { createMarkdownPreparer } from "./prepare-markdown.js";
import { useReferenceNavigation } from "./reference-context.js";
import { TextLines } from "./text-lines.js";
import { useMarkdownLinks } from "./use-markdown-links.js";

/**
 * How an agent's words are set. A task's are read at full width, with native
 * word- and character-level selection in place; a chat bubble's are held for
 * its bubble menu and take Messages' tighter measure. A thought opened in a
 * trace is read and selected in place too, at the trace's size and in its soft
 * ink, a step under the reply.
 */
export type MarkdownLook = "bubble" | "reading" | "trace";

const selectionMenuConfig: TextSelectionMenuConfig = {
  copy: { label: "Copy" },
  copyAsMarkdown: { label: "Copy as Markdown" },
  copyImageUrl: { enabled: false },
};

const streamingConfig = {
  codeBlockMode: "progressive",
  mediaMode: "progressive",
  tableMode: "progressive",
} as const;

/** Never allow native Markdown media loaders to fetch remote image URLs. */
const blockRemoteImageSource = () => ({ uri: "" });

/** The native block has already written the clipboard: this is `useCopy`'s tap of the hand. */
const codeCopied = (): void => void Haptics.selectionAsync();

function buildBaseMarkdownStyle(look: MarkdownLook, fontScale: number): MarkdownStyle {
  const reading = look === "reading";
  const trace = look === "trace";
  const ink = trace ? color.textSoft : color.text;
  const bodyFont = trace ? { fontSize: 14, lineHeight: 19 } : reading ? type.reading : type.bubble;
  const body = {
    color: ink,
    fontSize: bodyFont.fontSize,
    lineHeight: bodyFont.lineHeight,
    marginBottom: reading ? space[12] : space[8],
    marginTop: 0,
  };
  const heading = (fontSize: number, lineHeight: number, marginBottom: number) => ({
    color: ink,
    fontSize: reading ? fontSize : bodyFont.fontSize,
    fontWeight: "bold" as const,
    lineHeight: reading ? lineHeight : bodyFont.lineHeight,
    marginBottom: reading ? marginBottom : space[6],
    marginTop: reading ? space[4] : 0,
  });

  return {
    blockquote: {
      ...body,
      backgroundColor: "transparent",
      borderColor: color.lineStrong,
      borderWidth: 2,
      color: ink,
      gapWidth: space[10],
    },
    code: {
      backgroundColor: "rgba(255, 255, 255, 0.08)",
      borderColor: "transparent",
      color: color.textSoft,
      fontFamily: monoFontFamily,
      fontSize: trace ? 13 : 14,
    },
    codeBlock: {
      ...body,
      backgroundColor: color.surfaceElevated,
      borderColor: color.line,
      borderRadius: radius.md,
      borderWidth: StyleSheet.hairlineWidth,
      color: color.textSoft,
      fontFamily: monoFontFamily,
      fontSize: 13,
      lineHeight: 18,
      padding: space[12],
    },
    em: {
      fontStyle: "italic",
    },
    h1: heading(20, 26, space[8]),
    h2: heading(type.title.fontSize, type.title.lineHeight, space[8]),
    h3: heading(type.secondaryMedium.fontSize, type.secondaryMedium.lineHeight, space[6]),
    h4: heading(type.secondaryMedium.fontSize, type.secondaryMedium.lineHeight, space[6]),
    h5: heading(type.secondaryMedium.fontSize, type.secondaryMedium.lineHeight, space[6]),
    h6: heading(type.secondaryMedium.fontSize, type.secondaryMedium.lineHeight, space[6]),
    link: {
      color: color.ember,
      underline: true,
    },
    list: {
      ...body,
      bulletColor: color.muted,
      gapWidth: space[8] * fontScale,
      markerColor: color.muted,
    },
    paragraph: body,
    strikethrough: {
      color: ink,
    },
    strong: {
      color: ink,
      fontWeight: "bold",
    },
    table: {
      borderColor: color.line,
      borderRadius: radius.md,
      borderWidth: StyleSheet.hairlineWidth,
      cellPaddingHorizontal: space[10],
      cellPaddingVertical: space[8],
      color: color.textSoft,
      fontSize: type.secondary.fontSize,
      headerBackgroundColor: color.surfaceRaised,
      headerTextColor: color.text,
      lineHeight: type.secondary.lineHeight,
      marginBottom: reading ? space[12] : space[8],
      marginTop: space[4],
      rowEvenBackgroundColor: color.surfaceElevated,
      rowOddBackgroundColor: color.surfaceElevated,
    },
    taskList: {
      borderColor: color.muted,
      checkedColor: color.ember,
      checkedStrikethrough: false,
      checkedTextColor: ink,
    },
    thematicBreak: {
      color: color.line,
      height: StyleSheet.hairlineWidth,
      marginBottom: space[8],
      marginTop: space[8],
    },
  };
}

function sameLinkOccurrences(
  prev: readonly MarkdownLinkOccurrence[],
  next: readonly MarkdownLinkOccurrence[],
): boolean {
  if (prev.length !== next.length) return false;
  for (let i = 0; i < prev.length; i += 1) {
    if (prev[i]!.url !== next[i]!.url || prev[i]!.label !== next[i]!.label) return false;
  }
  return true;
}

/**
 * Native Markdown backed by `react-native-enriched-markdown` (C++ md4c, TextKit 1
 * `UITextView` on iOS, `AppCompatTextView` on Android). Supports word- and
 * character-level selection across paragraphs, headings, lists, blockquotes, and
 * code blocks, plus native inline link pills and per-link context menus.
 */
export const Markdown = memo(function Markdown(props: {
  /** Text cut short: its blocks offer no copy, which would hand over part as if whole. */
  readonly excerpt?: boolean;
  readonly look?: MarkdownLook;
  readonly profile?: MarkdownProfile;
  readonly streaming?: boolean;
  readonly text: string;
}): ReactNode {
  const look = props.look ?? "reading";
  const profile = props.profile ?? "assistant";
  const excerpt = props.excerpt === true;
  const streaming = props.streaming === true;
  const selectable = look !== "bubble";

  const navigation = useReferenceNavigation();
  const hasTranscriptImages = useTranscriptImages();
  const media = useTranscriptMedia();
  const run = useTranscriptRun();
  const conversationLinks = useConversationLinks();
  const { fontScale } = useWindowDimensions();

  const allowInternalLinks = navigation !== null;

  const prepare = useMemo(
    () =>
      createMarkdownPreparer({
        allowInternalLinks,
        barePaths: profile === "assistant",
        hasTranscriptImages,
        streaming,
      }),
    [allowInternalLinks, hasTranscriptImages, profile, streaming],
  );
  const prepared = useMemo(() => prepare(props.text), [prepare, props.text]);

  const [nativeLinks, setNativeLinks] = useState<readonly MarkdownLinkOccurrence[]>([]);
  const handleLinksChange = useCallback((links: MarkdownLinkOccurrence[]) => {
    setNativeLinks((prev) => (sameLinkOccurrences(prev, links) ? prev : links));
  }, []);

  const linkState = useMarkdownLinks(prepared.links, nativeLinks);

  const baseStyle = useMemo(() => buildBaseMarkdownStyle(look, fontScale), [fontScale, look]);
  const markdownStyle = useMemo<MarkdownStyle>(
    () =>
      linkState.linkVariants === undefined
        ? baseStyle
        : { ...baseStyle, linkVariants: linkState.linkVariants },
    [baseStyle, linkState.linkVariants],
  );

  const md4cFlags = useMemo(
    () => ({
      admonitions: false,
      hardSoftBreaks: profile === "person",
      latexMath: false,
      preserveWindowsPaths: true,
    }),
    [profile],
  );

  const renderers = useMemo(
    () => ({
      // Code is the native block's: its header, wrap toggle, copy and drawing near the screen only.
      code: (block: MarkdownCodeBlock) =>
        excerpt ? (
          <View style={styles.block}>
            <CodeLines selectable={selectable} text={block.code} />
          </View>
        ) : undefined,
      image: (block: MarkdownImageBlock) => {
        const source = classifyMarkdownImageSource(block.url);
        if (hasTranscriptImages && source.kind === "remote")
          return <ExternalImage url={source.url} alt={block.altText} />;
        if (hasTranscriptImages && source.kind === "local") {
          const mediaType = embeddedMediaType(source.path);
          if (media && mediaType === "application/pdf" && Platform.OS === "android" && navigation)
            return (
              <Text
                accessibilityRole="link"
                onPress={() =>
                  void navigation.ports.openFile({
                    source: { kind: "path", path: source.path, ...run },
                  })
                }
                style={{ color: color.text }}
              >
                {block.altText || source.path}
              </Text>
            );
          if (media && mediaType)
            return <TranscriptMedia source={source.path} title={block.altText || "Media"} />;
          return <AssetImage alt={block.altText} path={source.path} />;
        }
        return (
          <SelectableText
            selectable={selectable}
            selectionColor={color.selectionHighlight}
            style={
              look === "bubble"
                ? styles.bubbleText
                : look === "trace"
                  ? styles.traceText
                  : styles.readingText
            }
          >
            {block.altText || block.url}
          </SelectableText>
        );
      },
    }),
    [excerpt, hasTranscriptImages, look, selectable, media, navigation, run],
  );

  // Android link long-press menu: lazily mounted only while open.
  const androidMenuRef = useRef<MenuComponentRef>(null);
  const [androidMenu, setAndroidMenu] = useState<{
    readonly actions: readonly LinkAction[];
    readonly href: string;
  } | null>(null);

  useEffect(() => {
    if (androidMenu !== null) androidMenuRef.current?.show();
  }, [androidMenu]);

  const handleLinkLongPress = useMemo(() => {
    if (Platform.OS !== "android" || conversationLinks === null) return undefined;
    return ({ url }: { readonly url: string }) => {
      const actions = linkState.menuFor(url);
      if (actions.length === 0) return;
      void Haptics.selectionAsync();
      setAndroidMenu({ actions, href: url });
    };
  }, [conversationLinks, linkState]);

  const handleLinkPress = useCallback(
    ({ url }: { readonly url: string }) => {
      linkState.openLink(url);
    },
    [linkState],
  );

  return (
    <View style={styles.markdownRoot}>
      <EnrichedMarkdownText
        containerStyle={styles.markdownContainer}
        copyLinksAs="label"
        // A held block offers to copy it whole, which a bubble's own hold does and an excerpt cannot.
        enableBlockContextMenu={selectable && !excerpt}
        enableCodeBlockWrapToggle={selectable}
        enableLinkPreview={false}
        enableTaskListItemToggle={false}
        flavor="github"
        {...(linkState.linkContextMenuItems === undefined
          ? {}
          : { linkContextMenuItems: linkState.linkContextMenuItems })}
        {...(linkState.linkPillContent === undefined
          ? {}
          : { linkPillContent: linkState.linkPillContent })}
        markdown={prepared.markdown}
        markdownStyle={markdownStyle}
        md4cFlags={md4cFlags}
        {...(handleLinkLongPress === undefined ? {} : { onLinkLongPress: handleLinkLongPress })}
        onCopyPress={codeCopied}
        onLinkPress={handleLinkPress}
        onLinksChange={handleLinksChange}
        renderers={renderers}
        resolveImageSource={blockRemoteImageSource}
        selectable={selectable}
        selectionColor={color.selectionHighlight}
        {...(Platform.OS === "android" ? { selectionHandleColor: color.selectionHandle } : {})}
        selectionMenuConfig={selectionMenuConfig}
        streaming={streaming}
        streamingConfig={streamingConfig}
      />
      {androidMenu !== null ? (
        <MenuView
          actions={androidMenu.actions.map(({ id, title }) => ({ id, title }))}
          colorScheme="dark"
          onCloseMenu={() => setAndroidMenu(null)}
          onPressAction={({ nativeEvent }) => {
            linkState.performMenuAction(androidMenu.href, nativeEvent.event);
          }}
          ref={androidMenuRef}
          style={styles.androidMenuAnchor}
        >
          <View />
        </MenuView>
      ) : null}
    </View>
  );
});

/** Lines per native text layer so long code stays below GPU texture caps and streams in chunks. */
const codeChunkLines = 40;

function codeChunks(text: string): readonly string[] {
  const lines = text.split("\n");
  if (lines.length <= codeChunkLines) return [text];
  const chunks: string[] = [];
  for (let start = 0; start < lines.length; start += codeChunkLines) {
    const previous = chunks[chunks.length - 1];
    if (start + 1 === lines.length && lines[start] === "" && previous !== undefined) {
      chunks[chunks.length - 1] = `${previous}\n`;
      break;
    }
    chunks.push(lines.slice(start, start + codeChunkLines).join("\n"));
  }
  return chunks;
}

const CodeChunk = memo(function CodeChunk(props: {
  readonly padded: boolean;
  readonly selectable: boolean;
  readonly text: string;
}): ReactNode {
  return (
    <SelectableText
      selectable={props.selectable}
      selectionColor={color.selectionHighlight}
      style={props.padded ? styles.codeText : styles.codeChunk}
    >
      {props.text}
    </SelectableText>
  );
});

/** Verbatim lines in their own sideways scroller, which must not take the vertical drag. */
export function CodeLines(props: {
  readonly selectable?: boolean;
  readonly text: string;
}): ReactNode {
  const selectable = props.selectable !== false;
  const chunks = useMemo(() => codeChunks(props.text), [props.text]);
  const [only] = chunks;
  return (
    <ScrollView directionalLockEnabled horizontal showsHorizontalScrollIndicator={false}>
      {chunks.length === 1 && only !== undefined ? (
        <CodeChunk padded selectable={selectable} text={only} />
      ) : (
        <View style={styles.codeChunks}>
          {chunks.map((chunk, index) => (
            <CodeChunk key={index} padded={false} selectable={selectable} text={chunk} />
          ))}
        </View>
      )}
    </ScrollView>
  );
}

/**
 * Prose with no Markdown in it at all, drawn in the same type as a paragraph;
 * `reply` is a bubble's words on Opensteer's side, held rather than selected.
 */
export function PlainProse(props: {
  readonly text: string;
  readonly tone?: "default" | "reply";
}): ReactNode {
  const lines = useContext(TextLines);
  const { tone = "default" } = props;
  if (tone === "default") {
    return (
      <SelectableText selectionColor={color.selectionHighlight} style={styles.readingText}>
        {props.text}
      </SelectableText>
    );
  }
  return (
    <Text onTextLayout={lines ?? undefined} selectable={false} style={styles.bubbleText}>
      {props.text}
    </Text>
  );
}

const codeLine = {
  color: color.textSoft,
  fontFamily: monoFontFamily,
  fontSize: 13,
  lineHeight: 18,
};

const styles = StyleSheet.create({
  androidMenuAnchor: { bottom: 0, left: 0, position: "absolute" },
  block: {
    backgroundColor: color.surfaceElevated,
    borderCurve: "continuous",
    borderRadius: radius.md,
    overflow: "hidden",
  },
  bubbleText: { ...type.bubble, color: color.text },
  codeChunk: codeLine,
  codeChunks: { paddingHorizontal: space[12], paddingVertical: space[10] },
  codeText: {
    ...codeLine,
    paddingHorizontal: space[12],
    paddingVertical: space[10],
  },
  markdownContainer: { flexShrink: 1, minWidth: 0 },
  markdownRoot: { flexShrink: 1, minWidth: 0 },
  readingText: { ...type.reading, color: color.text },
  traceText: { color: color.textSoft, fontSize: 14, fontWeight: "400", lineHeight: 19 },
});
