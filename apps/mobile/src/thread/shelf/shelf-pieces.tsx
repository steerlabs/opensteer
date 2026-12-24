import type {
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
import { PlaceMark } from "./place-mark.js";
import type { ShelfPlace } from "./use-composer-shelf.js";

/**
 * The pieces of the composer's shelf, one look for all: as tall as each other, with the same × in
 * the same corner. A place or a file is a card — its mark, its title and one line under it — and
 * a photo is the picture itself, square. Each × has a full touch target, and VoiceOver offers the
 * same actions on the piece.
 *
 * Words grow with Dynamic Type up to `controlFontScaleLimit`, on one line each. From
 * `stackedFontScale` a card keeps only its title, so it does not have to grow; below it a card
 * grows to its two lines and a photo grows with it, so the row stays one height.
 */

/** The height the row's pieces share at this text size. */
export function useShelfMetrics(): { readonly stacked: boolean; readonly tile: number } {
  const { fontScale } = useWindowDimensions();
  const scale = Math.min(fontScale, controlFontScaleLimit);
  const stacked = fontScale >= stackedFontScale;
  const words = type.caption.lineHeight * scale * (stacked ? 1 : 2);
  return { stacked, tile: Math.max(shelf.tile, Math.ceil(words + cardPadding * 2)) };
}

const cardPadding = space[6];
const badgeSlop = (touchTarget - shelf.badge) / 2;
const amberText = mix(color.amber, color.text, 0.45);

type Remove = (key: string) => void;

function actionHandler(handlers: Readonly<Record<string, (() => void) | null>>) {
  return (event: AccessibilityActionEvent) => handlers[event.nativeEvent.actionName]?.();
}

/** The × in a piece's corner, on a ground that reads over any picture. */
function RemoveBadge(props: { readonly label: string; readonly onPress: () => void }): ReactNode {
  return (
    <Pressable
      accessibilityLabel={props.label}
      accessibilityRole="button"
      hitSlop={badgeSlop}
      onPress={props.onPress}
      style={({ pressed }) => [styles.badge, pressed && styles.badgePressed]}
    >
      <Symbol name="xmark" size={9} tint={color.text} weight="bold" />
    </Pressable>
  );
}

/** A place the message carries: its mark, its title as a person reads it, and where it is. */
export const PlacePiece = memo(function PlacePiece(props: {
  readonly hostClient: HostClient | null;
  readonly onRemove: Remove;
  readonly piece: ShelfPlacePiece<ShelfPlace>;
}): ReactNode {
  const { piece } = props;
  const metrics = useShelfMetrics();
  const app = piece.source.icon.kind === "app";
  const remove = () => props.onRemove(piece.key);
  return (
    <View style={piece.state === "gone" && styles.gone}>
      <View
        accessibilityActions={[{ name: "remove", label: piece.removeLabel }]}
        accessibilityLabel={piece.label}
        accessible
        onAccessibilityAction={actionHandler({ remove })}
        style={[styles.card, { minHeight: metrics.tile }, piece.auto && styles.quiet]}
      >
        <View style={[styles.well, app && styles.wellBare]}>
          <PlaceMark
            hostClient={props.hostClient}
            icon={piece.source.icon}
            size={app ? shelf.well : 20}
          />
        </View>
        <View style={styles.words}>
          <AppText
            maxFontSizeMultiplier={controlFontScaleLimit}
            numberOfLines={1}
            role="caption"
            style={[styles.title, piece.auto && styles.titleQuiet]}
          >
            {piece.title}
          </AppText>
          {metrics.stacked ? null : piece.site !== null && piece.subtitleLead !== null ? (
            // A page's site is drawn as an address, never as plain words (`HostLine`); a state,
            // or the computer an app or phone is on, is plain words.
            <HostLine
              before={piece.subtitleLead}
              host={piece.site}
              maxFontSizeMultiplier={controlFontScaleLimit}
              oneLine
              role="caption"
              tone="muted"
            />
          ) : (
            <AppText
              maxFontSizeMultiplier={controlFontScaleLimit}
              numberOfLines={1}
              role="caption"
              tone="muted"
            >
              {piece.subtitle}
            </AppText>
          )}
        </View>
      </View>
      <RemoveBadge label={piece.removeLabel} onPress={remove} />
    </View>
  );
});

/**
 * A photo: the picture is the piece. A tap opens it larger, or tries a failed
 * upload again.
 */
export const ImagePiece = memo(function ImagePiece(props: {
  readonly onPreview: (key: string) => void;
  readonly onRemove: Remove;
  readonly onRetry: (keys: readonly string[]) => void;
  readonly piece: ShelfImagePiece<unknown>;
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
      {remove === null ? null : <RemoveBadge label={piece.removeLabel} onPress={remove} />}
    </View>
  );
});

/**
 * A file: a document marked with its kind, its name, and where its upload stands. A tap tries a
 * failed upload again.
 */
export const FilePiece = memo(function FilePiece(props: {
  readonly onRemove: Remove;
  readonly onRetry: (keys: readonly string[]) => void;
  readonly piece: ShelfFilePiece<unknown>;
}): ReactNode {
  const { piece } = props;
  const metrics = useShelfMetrics();
  const failed = piece.transfer === "failed";
  const sending = piece.transfer === "sending";
  const retry = failed && piece.retryable ? () => props.onRetry([piece.key]) : null;
  const remove = sending ? null : () => props.onRemove(piece.key);
  return (
    <View style={sending && styles.sending}>
      <Pressable
        accessibilityActions={[
          ...(retry ? [{ name: "retry", label: piece.retryLabel }] : []),
          ...(remove ? [{ name: "remove", label: piece.removeLabel }] : []),
        ]}
        accessibilityLabel={piece.label}
        accessibilityState={{ busy: busy(piece.transfer) }}
        onAccessibilityAction={actionHandler({ remove, retry })}
        {...(retry === null
          ? {}
          : {
              accessibilityHint: "Tries the upload again",
              accessibilityRole: "button" as const,
              onPress: retry,
            })}
        style={[styles.card, { minHeight: metrics.tile }, failed && styles.cardFailed]}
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
              style={piece.transfer === "paused" ? styles.paused : undefined}
              tone={failed ? "danger" : "muted"}
            >
              {piece.detail}
            </AppText>
          )}
        </View>
      </Pressable>
      {remove === null ? null : <RemoveBadge label={piece.removeLabel} onPress={remove} />}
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
    end: shelf.badgeInset,
    position: "absolute",
    top: shelf.badgeInset,
    width: shelf.badge,
  },
  badgePressed: { opacity: 0.6 },
  card: {
    ...material.plate,
    alignItems: "center",
    borderRadius: shelf.radius,
    flexDirection: "row",
    gap: space[10],
    maxWidth: shelf.cardMaxWidth,
    minWidth: shelf.cardMinWidth,
    // The words end where the × begins.
    paddingEnd: shelf.badgeInset + shelf.badge + space[4] - 1,
    paddingStart: (shelf.tile - shelf.well) / 2 - 1,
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
