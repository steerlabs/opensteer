import type { Request } from "@opensteer/core";
import type { ReactNode } from "react";
import { Pressable, StyleSheet, View, type StyleProp, type ViewStyle } from "react-native";
import { barRadius, color, mix, space, touchTarget, type } from "../theme.js";
import { AppText } from "../ui/primitives.js";
import { Symbol, type SFSymbolName } from "../ui/symbol.js";

/**
 * The open Request's tray: the composer's top drawer. It is the composer's own
 * raised surface and hairline, inset a little from the composer's sides, its
 * top corners the composer's, and its foot tucked under the composer by that
 * corner, so the two read as one piece. The composer is drawn after it, and so
 * over it. Where no composer stands (`docked` false) it is the same surface
 * with every corner rounded.
 *
 * Risk only tints it: a faint amber or red outline and wash, never a heavy rim.
 */
export function RequestTray(props: {
  readonly accessibilityLabel?: string;
  readonly children: ReactNode;
  readonly docked: boolean;
  readonly highlighted?: boolean;
  /** How high it may be: what scrolls in it gives way. */
  readonly maxHeight?: number | undefined;
  readonly style?: StyleProp<ViewStyle>;
  readonly tone?: RequestTone;
}): ReactNode {
  const tone = props.tone ?? null;
  return (
    <View
      accessibilityLabel={props.accessibilityLabel}
      style={[
        styles.tray,
        { backgroundColor: trayFill(tone, props.highlighted === true) },
        tone === "caution" && styles.caution,
        tone === "danger" && styles.danger,
        props.docked && styles.docked,
        props.maxHeight !== undefined && { maxHeight: props.maxHeight },
        props.style,
      ]}
    >
      {props.children}
    </View>
  );
}

/**
 * How high a list in a tray may be on a screen of this height, before it scrolls: a headline over
 * it and the lines under it still fit above the composer of a task, on the smallest phone too.
 */
export const trayListHeight = (screen: number) => Math.max(160, Math.min(screen * 0.32, 320));

/** How much a Request risks, as the tray tints it. */
export type RequestTone = "caution" | "danger" | null;

export function requestTone(request: Request): RequestTone {
  const risk = request.presentation.kind === "choice" ? request.presentation.risk : undefined;
  return risk === "high" ? "danger" : risk === "medium" ? "caution" : null;
}

/** The tray's ground: opaque, so the composer's glass over its foot samples the tray. */
export function trayFill(tone: RequestTone, highlighted: boolean): string {
  if (tone === "danger") return mix(color.surfaceElevated, color.red, 0.06);
  if (tone === "caution") return mix(color.surfaceElevated, color.amber, 0.05);
  return highlighted ? color.surfaceRaised : color.surfaceElevated;
}

/**
 * The tray's one header line, when no subagent asked: the task that is asking,
 * the way through the others waiting, or both. A subagent's question has its
 * own (`AskerByline`), with the pager at its end.
 */
export function RequestHeader(props: {
  readonly lead?: ReactNode;
  readonly pager?: ReactNode;
}): ReactNode {
  return (
    <View style={styles.header}>
      <View style={styles.lead}>{props.lead ?? null}</View>
      {props.pager ?? null}
    </View>
  );
}

/**
 * Whether the pager goes at the end of the title's first line: when nothing
 * names who asks, so a header line would hold only it, and while the text is
 * small enough for the title to keep whole words beside it. Past the pager's
 * own size cap the title outgrows it and needs the line's whole width.
 */
export function pagerBesideTitle(named: boolean, fontScale: number): boolean {
  return !named && fontScale <= pagerScaleCap;
}

/** The pager's count stops growing at this text size. */
const pagerScaleCap = 1.6;

/**
 * The pager at the end of the title's first line. It stands out above and
 * below that line rather than make it taller, so the title keeps its place.
 */
export function TitlePager(props: { readonly children: ReactNode }): ReactNode {
  return <View style={styles.titlePager}>{props.children}</View>;
}

/** The task that is asking, at the head of the tray: its mark and its name. It opens the task. */
export function RequestSource(props: {
  readonly mark: ReactNode;
  readonly onOpen: () => void;
  readonly title: string;
}): ReactNode {
  return (
    <Pressable
      accessibilityHint="Opens the task that is asking"
      accessibilityRole="link"
      onPress={props.onOpen}
      style={({ pressed }) => [styles.source, pressed && styles.pressed]}
    >
      {props.mark}
      <AppText numberOfLines={1} role="caption" style={styles.sourceTitle} tone="soft">
        {props.title}
      </AppText>
    </Pressable>
  );
}

/**
 * "1/2" between the way back and the way on, through everything waiting on the
 * reader. Each arrow is a full touch target reaching past the line it sits on.
 */
export function RequestPager(props: {
  readonly index: number;
  readonly onOpen: (index: number) => void;
  readonly total: number;
}): ReactNode {
  const { index, total } = props;
  return (
    <View style={styles.pager}>
      <PagerButton
        disabled={index === 0}
        icon="chevron.left"
        label="Previous request"
        onPress={() => props.onOpen(index - 1)}
      />
      <AppText
        accessibilityLabel={`${index + 1} of ${total} waiting on you`}
        maxFontSizeMultiplier={pagerScaleCap}
        role="caption"
        style={styles.count}
        tone="muted"
      >
        {`${index + 1}/${total}`}
      </AppText>
      <PagerButton
        disabled={index === total - 1}
        icon="chevron.right"
        label="Next request"
        onPress={() => props.onOpen(index + 1)}
      />
    </View>
  );
}

function PagerButton(props: {
  readonly disabled: boolean;
  readonly icon: "chevron.left" | "chevron.right";
  readonly label: string;
  readonly onPress: () => void;
}): ReactNode {
  return (
    <Pressable
      accessibilityLabel={props.label}
      accessibilityRole="button"
      accessibilityState={{ disabled: props.disabled }}
      disabled={props.disabled}
      hitSlop={pagerSlop}
      onPress={props.onPress}
      style={({ pressed }) => [
        styles.pagerButton,
        props.disabled && styles.dimmed,
        pressed && styles.pressed,
      ]}
    >
      <Symbol name={props.icon} size={12} tint={color.textSoft} weight="semibold" />
    </Pressable>
  );
}

/**
 * The Request's kind, before its title when no header names who asks. None for
 * a question, whose title is the question.
 */
export function requestSymbol(request: Request): SFSymbolName | null {
  if (request.settlement?.subjectKind === "device-needs") return "laptopcomputer";
  if (request.settlement?.subjectKind === "home-auth") return "lock";
  if (request.kind === "harness.input" || request.kind === "person.question") return null;
  if (request.kind === "browser.sign-in" || request.kind === "browser.password-sign-in")
    return "key";
  if (request.kind.startsWith("browser.")) return "globe";
  if (request.kind.startsWith("plugin.")) return "puzzlepiece.extension";
  return "shield";
}

/** The kind's mark on the title's first line: muted, or the risk's own colour. */
export function RequestKindMark(props: {
  readonly name: SFSymbolName;
  readonly tone: RequestTone;
}): ReactNode {
  return (
    <View style={styles.kind}>
      <Symbol
        name={props.name}
        size={15}
        tint={
          props.tone === "danger" ? color.red : props.tone === "caution" ? color.amber : color.muted
        }
      />
    </View>
  );
}

/** Why this reader can't answer: one quiet line under a small lock. */
export function RequestNote(props: {
  readonly children: string;
  readonly icon?: SFSymbolName;
}): ReactNode {
  return (
    <View style={styles.note}>
      <View style={styles.noteMark}>
        <Symbol name={props.icon ?? "lock"} size={11} tint={color.muted} />
      </View>
      <AppText role="caption" style={styles.noteText} tone="muted">
        {props.children}
      </AppText>
    </View>
  );
}

/** The tray's text inset, from its sides. */
export const trayInset = space[14];

/** The tray's title: a step over the detail, semibold, in the text's ink. */
export const trayTitle = { fontSize: 16, fontWeight: "600", lineHeight: 22 } as const;

/** The header's 44-point line drawn at a caption's height: its targets reach into the padding. */
const headerReach = (type.caption.lineHeight - touchTarget) / 2;

const pagerButton = 28;
const pagerSlop = (touchTarget - pagerButton) / 2;

/** One of the composer's own corners, which the docked tray's foot runs under. */
const tuck = barRadius;

const styles = StyleSheet.create({
  caution: { borderColor: color.amberLine },
  count: { fontVariant: ["tabular-nums"], minWidth: 28, textAlign: "center" },
  danger: { borderColor: color.redLine },
  dimmed: { opacity: 0.35 },
  docked: {
    borderBottomLeftRadius: 0,
    borderBottomRightRadius: 0,
    marginBottom: -tuck,
    marginHorizontal: space[6],
    paddingBottom: space[12] + tuck,
  },
  // Its touch targets reach past the line it sits on, without moving that line.
  header: {
    alignItems: "center",
    flexDirection: "row",
    gap: space[6],
    marginBottom: headerReach + space[6],
    marginTop: headerReach,
    minHeight: touchTarget,
    paddingHorizontal: trayInset,
  },
  kind: { height: trayTitle.lineHeight, justifyContent: "center" },
  lead: { flex: 1, minWidth: 0 },
  note: { flexDirection: "row", gap: space[6], paddingHorizontal: trayInset },
  noteMark: { height: type.caption.lineHeight, justifyContent: "center" },
  noteText: { flex: 1 },
  pager: { alignItems: "center", flexDirection: "row", marginRight: -space[8] },
  pagerButton: {
    alignItems: "center",
    height: pagerButton,
    justifyContent: "center",
    width: pagerButton,
  },
  pressed: { opacity: 0.6 },
  source: {
    alignItems: "center",
    alignSelf: "flex-start",
    flexDirection: "row",
    gap: space[8],
    maxWidth: "100%",
    minHeight: touchTarget,
  },
  sourceTitle: { flexShrink: 1, fontWeight: "500" },
  titlePager: { marginVertical: (trayTitle.lineHeight - pagerButton) / 2 },
  tray: {
    borderColor: color.lineStrong,
    borderRadius: barRadius,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: "hidden",
    paddingVertical: space[12],
  },
});
