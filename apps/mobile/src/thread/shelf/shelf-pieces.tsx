import type {
  ShelfDensity,
  ShelfFilePiece,
  ShelfImagePiece,
  ShelfPlacePiece,
  ShelfTransfer,
} from "@opensteer/client/composer-shelf";
import type { HostClient } from "@opensteer/client/host";
import { memo, type ReactNode } from "react";
import {
  ActivityIndicator,
  Image,
  Pressable,
  StyleSheet,
  useWindowDimensions,
  View,
  type AccessibilityActionEvent,
} from "react-native";
import {
  color,
  controlFontScaleLimit,
  material,
  mix,
  shelf,
  space,
  stackedFontScale,
  touchTarget,
  type,
} from "../../theme.js";
import { HostLine } from "../../ui/address-text.js";
import { AppText } from "../../ui/primitives.js";
import { Symbol } from "../../ui/symbol.js";
import type { ComposerAttachment } from "../draft-attachments.js";
import { PlaceMark } from "./place-mark.js";
import type { ShelfPlace } from "./use-composer-shelf.js";

/**
 * The pieces of the composer's shelf. A place is a 32-point line beside other
 * places and a 56-point card beside files; a photo is a square tile, the
 * picture itself; a file is a card with a document marked with its kind.
 * Every piece's × is always there, its hit area a full touch target, and
 * VoiceOver offers the same actions on the piece itself.
 *
 * Words grow with Dynamic Type up to `controlFontScaleLimit`, on one line each.
 * From `stackedFontScale` a card keeps only its title, so it does not have to
 * grow; below it a card grows to its two lines and a photo grows with it, so
 * the row stays one height.
 */

/** The heights the row's pieces share at this text size. */
export function useShelfMetrics(): {
  readonly line: number;
  readonly stacked: boolean;
  readonly tile: number;
} {
  const { fontScale } = useWindowDimensions();
  const scale = Math.min(fontScale, controlFontScaleLimit);
  const stacked = fontScale >= stackedFontScale;
  const words = type.caption.lineHeight * scale * (stacked ? 1 : 2);
  return {
    line: Math.max(shelf.line, Math.ceil(type.caption.lineHeight * scale)),
    stacked,
    tile: Math.max(shelf.tile, Math.ceil(words + cardPadding * 2)),
  };
}

const cardPadding = space[6];
const removeSize = 28;
const removeSlop = (touchTarget - removeSize) / 2;
const badgeSlop = (touchTarget - shelf.badge) / 2;
const amberText = mix(color.amber, color.text, 0.45);

type Remove = (key: string) => void;

function actionHandler(handlers: Readonly<Record<string, (() => void) | null>>) {
  return (event: AccessibilityActionEvent) => handlers[event.nativeEvent.actionName]?.();
}

/** The × on a line or card: a quiet glyph, with a full touch target around it. */
function RemoveButton(props: { readonly label: string; readonly onPress: () => void }): ReactNode {
  return (
    <Pressable
      accessibilityLabel={props.label}
      accessibilityRole="button"
      hitSlop={removeSlop}
      onPress={props.onPress}
      style={({ pressed }) => [styles.remove, pressed && styles.removePressed]}
    >
      <Symbol name="xmark" size={11} tint={color.muted} weight="semibold" />
    </Pressable>
  );
}

/** A place the message carries: its mark, its title as a person reads it, and where it is. */
export const PlacePiece = memo(function PlacePiece(props: {
  readonly density: ShelfDensity;
  readonly hostClient: HostClient | null;
  readonly onRemove: Remove;
  readonly piece: ShelfPlacePiece<ShelfPlace>;
}): ReactNode {
  const { density, piece } = props;
  const metrics = useShelfMetrics();
  const card = density === "tile";
  const reading = piece.state === "reading";
  const remove = () => props.onRemove(piece.key);
  const mark = reading ? (
    <ActivityIndicator color={color.textSoft} size="small" />
  ) : (
    <PlaceMark
      hostClient={props.hostClient}
      icon={piece.source.icon}
      size={card && piece.source.icon.kind === "app" ? shelf.well : card ? 20 : 16}
    />
  );
  // A page's site is drawn as an address, never as plain words (`HostLine`); a state, or the
  // computer an app or phone is on, is plain words.
  const line = !card && piece.state === "ready";
  const secondary =
    piece.site !== null && piece.subtitleLead !== null ? (
      <HostLine
        before={line ? "" : piece.subtitleLead}
        host={piece.site}
        maxFontSizeMultiplier={controlFontScaleLimit}
        oneLine
        role="caption"
        style={line ? styles.lineSite : undefined}
        tone="muted"
      />
    ) : line && piece.detail === null ? null : (
      <AppText
        maxFontSizeMultiplier={controlFontScaleLimit}
        numberOfLines={1}
        role="caption"
        style={line ? styles.lineSite : undefined}
        tone="muted"
      >
        {line ? piece.detail : piece.subtitle}
      </AppText>
    );
  return (
    <View
      accessibilityActions={[{ name: "remove", label: piece.removeLabel }]}
      accessibilityLabel={piece.label}
      accessibilityState={{ busy: reading }}
      accessible
      onAccessibilityAction={actionHandler({ remove })}
      style={[
        card
          ? [styles.card, { minHeight: metrics.tile }]
          : [styles.line, { minHeight: metrics.line }],
        piece.auto && styles.quiet,
        piece.state === "gone" && styles.gone,
      ]}
    >
      {card ? (
        <View
          style={[styles.well, piece.source.icon.kind === "app" && !reading && styles.wellBare]}
        >
          {mark}
        </View>
      ) : (
        <View style={styles.lineMark}>{mark}</View>
      )}
      {card ? (
        <View style={styles.words}>
          <AppText
            maxFontSizeMultiplier={controlFontScaleLimit}
            numberOfLines={1}
            role="caption"
            style={[styles.title, piece.auto && styles.titleQuiet]}
          >
            {piece.title}
          </AppText>
          {metrics.stacked ? null : secondary}
        </View>
      ) : (
        <View style={styles.lineWords}>
          <AppText
            maxFontSizeMultiplier={controlFontScaleLimit}
            numberOfLines={1}
            role="caption"
            style={[styles.title, styles.lineTitle, piece.auto && styles.titleQuiet]}
          >
            {piece.title}
          </AppText>
          {secondary}
        </View>
      )}
      <RemoveButton label={piece.removeLabel} onPress={remove} />
    </View>
  );
});

/**
 * A photo: the picture is the piece. A tap opens it larger, or tries a failed
 * upload again; its × badge sits in the corner, on a ground that reads over any
 * picture.
 */
export const ImagePiece = memo(function ImagePiece(props: {
  readonly onPreview: (key: string) => void;
  readonly onRemove: Remove;
  readonly onRetry: (keys: readonly string[]) => void;
  readonly piece: ShelfImagePiece<ComposerAttachment>;
}): ReactNode {
  const { piece } = props;
  const { tile } = useShelfMetrics();
  const failed = piece.transfer === "failed";
  const sending = piece.transfer === "sending";
  const retry = failed && piece.retryable ? () => props.onRetry([piece.key]) : null;
  const preview = () => props.onPreview(piece.key);
  const remove = sending ? null : () => props.onRemove(piece.key);
  return (
    <View style={[styles.image, { height: tile, width: tile }, sending && styles.sending]}>
      <Pressable
        accessibilityActions={[
          ...(retry ? [{ name: "retry", label: piece.retryLabel }] : []),
          { name: "preview", label: "Preview" },
          ...(remove ? [{ name: "remove", label: piece.removeLabel }] : []),
        ]}
        accessibilityHint={retry ? "Tries the upload again" : "Shows it larger"}
        accessibilityLabel={piece.label}
        accessibilityRole="imagebutton"
        accessibilityState={{ busy: busy(piece.transfer) }}
        onAccessibilityAction={actionHandler({ preview, remove, retry })}
        onPress={retry ?? preview}
        style={styles.fill}
      >
        <Image
          accessibilityIgnoresInvertColors
          resizeMode="cover"
          source={{ uri: piece.preview }}
          style={styles.fill}
        />
        <TransferVeil transfer={piece.transfer} />
      </Pressable>
      <View pointerEvents="none" style={[styles.rim, failed && styles.rimFailed]} />
      {remove === null ? null : (
        <Pressable
          accessibilityLabel={piece.removeLabel}
          accessibilityRole="button"
          hitSlop={badgeSlop}
          onPress={remove}
          style={styles.badge}
        >
          <Symbol name="xmark" size={9} tint={color.text} weight="bold" />
        </Pressable>
      )}
    </View>
  );
});

/** A file: a document marked with its kind, its name, and where its upload stands. */
export const FilePiece = memo(function FilePiece(props: {
  readonly onRemove: Remove;
  readonly onRetry: (keys: readonly string[]) => void;
  readonly piece: ShelfFilePiece<ComposerAttachment>;
}): ReactNode {
  const { piece } = props;
  const metrics = useShelfMetrics();
  const failed = piece.transfer === "failed";
  const paused = piece.transfer === "paused";
  const sending = piece.transfer === "sending";
  const retry = failed && piece.retryable ? () => props.onRetry([piece.key]) : null;
  const remove = sending ? null : () => props.onRemove(piece.key);
  return (
    <View
      accessibilityActions={[
        ...(retry ? [{ name: "retry", label: piece.retryLabel }] : []),
        ...(remove ? [{ name: "remove", label: piece.removeLabel }] : []),
      ]}
      accessibilityLabel={piece.label}
      accessibilityState={{ busy: busy(piece.transfer) }}
      accessible
      onAccessibilityAction={actionHandler({ remove, retry })}
      style={[
        styles.card,
        { minHeight: metrics.tile },
        failed && styles.cardFailed,
        sending && styles.sending,
      ]}
    >
      <View style={styles.well}>
        <DocumentBadge kind={piece.badge} />
        <TransferVeil transfer={piece.transfer} />
      </View>
      <View style={styles.words}>
        <AppText
          maxFontSizeMultiplier={controlFontScaleLimit}
          numberOfLines={1}
          role="caption"
          style={styles.title}
        >
          {piece.name}
        </AppText>
        {metrics.stacked ? null : (
          <AppText
            maxFontSizeMultiplier={controlFontScaleLimit}
            numberOfLines={1}
            role="caption"
            style={paused ? styles.paused : undefined}
            tone={failed ? "danger" : "muted"}
          >
            {piece.detail}
          </AppText>
        )}
      </View>
      {retry === null ? null : (
        <Pressable
          accessibilityLabel={piece.retryLabel}
          accessibilityRole="button"
          hitSlop={removeSlop}
          onPress={retry}
          style={styles.remove}
        >
          <Symbol name="arrow.clockwise" size={13} tint={color.ember} weight="semibold" />
        </Pressable>
      )}
      {remove === null ? null : <RemoveButton label={piece.removeLabel} onPress={remove} />}
    </View>
  );
});

function busy(transfer: ShelfTransfer): boolean {
  return transfer === "uploading" || transfer === "checking";
}

/** An upload's state over its picture or well; nothing once it is ready. */
function TransferVeil(props: { readonly transfer: ShelfTransfer }): ReactNode {
  if (busy(props.transfer))
    return (
      <View pointerEvents="none" style={styles.veil}>
        <ActivityIndicator color={color.text} size="small" />
      </View>
    );
  if (props.transfer === "paused")
    return (
      <View pointerEvents="none" style={styles.veil}>
        <View style={styles.pause}>
          <Symbol name="pause" size={10} tint={color.text} weight="bold" />
        </View>
      </View>
    );
  if (props.transfer === "failed")
    return (
      <View pointerEvents="none" style={[styles.veil, styles.veilFailed]}>
        <Symbol name="exclamationmark.circle" size={16} tint={color.red} weight="semibold" />
      </View>
    );
  return null;
}

/** A document with its kind printed on it, in one neutral ink for every kind. */
function DocumentBadge(props: { readonly kind: string }): ReactNode {
  return (
    <View style={styles.document}>
      <View style={styles.documentFold} />
      <AppText
        maxFontSizeMultiplier={1}
        numberOfLines={1}
        role="caption"
        style={styles.documentKind}
        tone="soft"
      >
        {props.kind}
      </AppText>
    </View>
  );
}

const fill = { bottom: 0, left: 0, position: "absolute", right: 0, top: 0 } as const;

const styles = StyleSheet.create({
  badge: {
    alignItems: "center",
    backgroundColor: color.scrimBadge,
    borderColor: "rgba(255, 255, 255, 0.22)",
    borderRadius: shelf.badge / 2,
    borderWidth: StyleSheet.hairlineWidth,
    height: shelf.badge,
    justifyContent: "center",
    position: "absolute",
    right: space[4],
    top: space[4],
    width: shelf.badge,
  },
  card: {
    ...material.plate,
    alignItems: "center",
    borderRadius: shelf.radius,
    flexDirection: "row",
    gap: space[10],
    maxWidth: shelf.cardMaxWidth,
    minWidth: shelf.cardMinWidth,
    paddingLeft: (shelf.tile - shelf.well) / 2 - 1,
    paddingRight: space[2],
    paddingVertical: cardPadding - 1,
  },
  cardFailed: {
    backgroundColor: color.redWash,
    backgroundImage: undefined,
    borderColor: color.redLine,
    boxShadow: [],
  },
  document: {
    alignItems: "center",
    backgroundColor: "rgba(255, 255, 255, 0.06)",
    borderColor: "rgba(142, 138, 134, 0.55)",
    borderRadius: 4,
    borderTopRightRadius: 9,
    borderWidth: 1,
    height: 30,
    justifyContent: "flex-end",
    paddingBottom: 4,
    width: 24,
  },
  documentFold: {
    borderBottomLeftRadius: 2,
    borderColor: "rgba(142, 138, 134, 0.55)",
    borderLeftWidth: 1,
    borderBottomWidth: 1,
    height: 7,
    position: "absolute",
    right: -1,
    top: -1,
    width: 7,
  },
  documentKind: {
    fontSize: 7.5,
    fontWeight: "700",
    letterSpacing: 0.3,
    lineHeight: 9,
  },
  fill,
  gone: { opacity: 0.5 },
  image: {
    backgroundColor: color.surfaceRaised,
    borderRadius: shelf.radius,
    overflow: "hidden",
  },
  line: {
    ...material.plate,
    alignItems: "center",
    borderRadius: shelf.radius,
    flexDirection: "row",
    gap: space[6],
    maxWidth: 280,
    paddingLeft: space[10] - 1,
    paddingRight: space[2] - 1,
  },
  lineMark: { alignItems: "center", height: 16, justifyContent: "center", width: 16 },
  lineSite: { flexShrink: 100 },
  lineTitle: { flexShrink: 1 },
  lineWords: {
    alignItems: "center",
    flexDirection: "row",
    flexShrink: 1,
    gap: space[6],
    minWidth: 0,
  },
  pause: {
    alignItems: "center",
    backgroundColor: "rgba(0, 0, 0, 0.5)",
    borderColor: "rgba(255, 255, 255, 0.28)",
    borderRadius: 12,
    borderWidth: 1,
    height: 24,
    justifyContent: "center",
    width: 24,
  },
  paused: { color: amberText },
  // A place the bar picked up by itself: present, but quieter than a choice.
  quiet: {
    backgroundColor: "rgba(255, 255, 255, 0.04)",
    backgroundImage: undefined,
    borderColor: "transparent",
    boxShadow: [],
  },
  remove: {
    alignItems: "center",
    borderRadius: removeSize / 2,
    height: removeSize,
    justifyContent: "center",
    width: removeSize,
  },
  removePressed: { backgroundColor: "rgba(255, 255, 255, 0.08)" },
  rim: {
    ...fill,
    borderColor: "rgba(255, 255, 255, 0.12)",
    borderRadius: shelf.radius,
    borderWidth: 1,
  },
  rimFailed: { borderColor: color.redLine },
  sending: { opacity: 0.6 },
  title: { fontWeight: "500" },
  titleQuiet: { color: color.textSoft },
  veil: {
    ...fill,
    alignItems: "center",
    backgroundColor: color.scrimMedia,
    justifyContent: "center",
  },
  veilFailed: { backgroundColor: "rgba(231, 126, 118, 0.22)" },
  well: {
    alignItems: "center",
    backgroundColor: color.surfaceRaised,
    borderColor: color.line,
    borderRadius: shelf.wellRadius,
    borderWidth: 1,
    height: shelf.well,
    justifyContent: "center",
    overflow: "hidden",
    width: shelf.well,
  },
  wellBare: { backgroundColor: "transparent", borderColor: "transparent" },
  // As wide as its words, between the card's bounds; the title gives way first.
  words: { flexGrow: 1, flexShrink: 1, minWidth: 0 },
});
