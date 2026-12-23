import type { ShelfImagePiece, ShelfStatus } from "@opensteer/client/composer-shelf";
import type { HostClient } from "@opensteer/client/host";
import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  I18nManager,
  Image,
  Pressable,
  ScrollView,
  StyleSheet,
  useWindowDimensions,
  View,
  type LayoutChangeEvent,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  type ScrollViewInstance,
  type StyleProp,
  type ViewStyle,
} from "react-native";
import {
  GestureDetector,
  useNativeGesture,
  usePanGesture,
  useSimultaneousGestures,
} from "react-native-gesture-handler";
import Animated, {
  LayoutAnimationConfig,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withTiming,
} from "react-native-reanimated";
import { useSidebarSwipe } from "../../sidebar/sidebar-context.js";
import { color, controlFontScaleLimit, mix, shelf, space, touchTarget } from "../../theme.js";
import { duration, exit, move } from "../../ui/motion.js";
import { AppText } from "../../ui/primitives.js";
import { Symbol } from "../../ui/symbol.js";
import { fitRow, revealAt, type RowPiece } from "./row-fit.js";
import { FilePiece, ImagePiece, PlacePiece } from "./shelf-pieces.js";
import type { MobileComposerShelf } from "./use-composer-shelf.js";
import { Modal } from "../../ui/modal.js";

/**
 * Everything a message carries beside its words, inside the bar's glass and
 * above them for as long as it is carried: the update it answers, then one row of places, photos and files
 * that scrolls sideways and never wraps, then one line on anything that needs
 * the person. A piece added out of sight scrolls into view; while the row runs
 * past the bar's edge, that edge fades. A swipe that begins on the row is the
 * row's, also at its start, where the task list would otherwise come in.
 */
export function ComposerShelf(props: {
  readonly disabled: boolean;
  readonly hostClient: HostClient | null;
  readonly onDismissNotice: () => void;
  readonly onRemoveFile: (key: string) => void;
  readonly onRemovePlace: (key: string) => void;
  readonly onRemoveReply: () => void;
  readonly onRetry: (keys: readonly string[]) => void;
  readonly shelf: MobileComposerShelf;
}): ReactNode {
  const { shelf: model } = props;
  const [previewing, setPreviewing] = useState<string | null>(null);
  const reduceMotion = useReducedMotion();
  const moves = reduceMotion ? {} : { exiting: exit, layout: move };
  const drawer = useSidebarSwipe();
  // The scroll view's own touches cannot hold the drawer back: they can be let go at the row's
  // start, or as the finger drifts off it. A swipe of the row's own, sooner than the drawer's, does.
  const held = usePanGesture({
    activeOffsetX: rowSwipe,
    ...(drawer === null ? {} : { block: drawer }),
  });
  const swipe = useSimultaneousGestures(useNativeGesture({}), held);
  const row = useRowScroll(
    model.pieces.map((piece) => piece.key),
    !reduceMotion,
  );
  const fit = useRowFit(model.pieces);
  if (model.empty) return null;
  const shown = model.pieces.find(
    (piece): piece is ShelfImagePiece<unknown> =>
      piece.kind === "image" && piece.key === previewing,
  );
  // What it held goes at once with the last of it: the bar closes over that room, and anything
  // still fading there would lie over the words and the `+`.
  return (
    <LayoutAnimationConfig skipExiting>
      <Arriving>
        {model.reply === null ? null : (
          <View accessibilityLabel={model.reply.label} style={styles.reply}>
            <Symbol
              name="arrowshape.turn.up.left"
              size={13}
              tint={color.emberDim}
              weight="medium"
            />
            <View style={styles.replyWords}>
              <AppText
                maxFontSizeMultiplier={controlFontScaleLimit}
                numberOfLines={1}
                role="caption"
                style={styles.replyAttribution}
              >
                {model.reply.attribution}
              </AppText>
              {model.reply.excerpt === "" ? null : (
                <AppText
                  maxFontSizeMultiplier={controlFontScaleLimit}
                  numberOfLines={1}
                  role="caption"
                  style={styles.replyExcerpt}
                  tone="muted"
                >
                  {model.reply.excerpt}
                </AppText>
              )}
            </View>
            <Pressable
              accessibilityLabel="Remove quote"
              accessibilityRole="button"
              hitSlop={(touchTarget - 28) / 2}
              onPress={props.onRemoveReply}
              style={styles.replyRemove}
            >
              <Symbol name="xmark" size={11} tint={color.muted} weight="semibold" />
            </Pressable>
          </View>
        )}
        {model.pieces.length === 0 ? null : (
          <View style={styles.rowFrame}>
            <GestureDetector gesture={swipe}>
              <ScrollView
                accessibilityLabel="Included with your message"
                contentContainerStyle={[styles.row, { gap: fit.gap }]}
                horizontal
                keyboardShouldPersistTaps="handled"
                onContentSizeChange={row.onContentSizeChange}
                onLayout={(event) => {
                  row.onLayout(event);
                  fit.onRow(event);
                }}
                onScroll={row.onScroll}
                onScrollBeginDrag={row.onScrollBeginDrag}
                ref={row.ref}
                scrollEventThrottle={32}
                showsHorizontalScrollIndicator={false}
                style={[styles.scroll, mirrored?.row]}
              >
                {model.pieces.map((piece) => (
                  <Animated.View
                    {...moves}
                    key={piece.key}
                    onLayout={(event) => {
                      row.onPieceLayout(piece.key, event);
                      fit.onPiece(piece, event);
                    }}
                    style={fit.style(piece)}
                  >
                    <Arriving style={mirrored?.piece}>
                      {piece.kind === "place" ? (
                        <PlacePiece
                          hostClient={props.hostClient}
                          onRemove={props.onRemovePlace}
                          piece={piece}
                        />
                      ) : piece.kind === "image" ? (
                        <ImagePiece
                          onPreview={setPreviewing}
                          onRemove={props.onRemoveFile}
                          onRetry={props.onRetry}
                          piece={piece}
                        />
                      ) : (
                        <FilePiece
                          onRemove={props.onRemoveFile}
                          onRetry={props.onRetry}
                          piece={piece}
                        />
                      )}
                    </Arriving>
                  </Animated.View>
                ))}
              </ScrollView>
            </GestureDetector>
            {row.faded ? <View pointerEvents="none" style={styles.fade} /> : null}
          </View>
        )}
        {model.status === null ? null : (
          <StatusLine
            disabled={props.disabled}
            onDismiss={props.onDismissNotice}
            onRetry={props.onRetry}
            status={model.status}
          />
        )}
        {shown === undefined ? null : (
          <ShelfPreview onClose={() => setPreviewing(null)} piece={shown} />
        )}
      </Arriving>
    </LayoutAnimationConfig>
  );
}

/** How far a finger goes before a swipe is the row's, either way: less than opens the drawer. */
const rowSwipe: [number, number] = [-8, 8];

/**
 * Fades in what the row gains, by a value of its own. An arrival on the view that also moves can be
 * cut short by the move: Android then leaves the piece as faint as it was.
 */
function Arriving(props: {
  readonly children: ReactNode;
  readonly style?: StyleProp<ViewStyle>;
}): ReactNode {
  const seen = useSharedValue(0);
  useEffect(() => {
    seen.value = withTiming(1, { duration: duration.enter });
  }, [seen]);
  const fade = useAnimatedStyle(() => ({ opacity: seen.value }));
  return <Animated.View style={[props.style, fade]}>{props.children}</Animated.View>;
}

/**
 * How wide each piece stands, so that the row never seems to end where it goes on (`fitRow`). A
 * piece's own width is what it measured while nothing held it, kept for its words as they are.
 */
function useRowFit(pieces: MobileComposerShelf["pieces"]) {
  const { fontScale } = useWindowDimensions();
  const [room, setRoom] = useState(0);
  const [own, setOwn] = useState<ReadonlyMap<string, number>>(new Map());
  const name = (piece: (typeof pieces)[number]) => `${fontScale} ${piece.key} ${piece.label}`;
  const measured = pieces.map((piece) => ({
    gives: piece.kind !== "image",
    width: own.get(name(piece)),
  }));
  const fit =
    room > 0 && measured.every((piece): piece is RowPiece => piece.width !== undefined)
      ? fitRow(measured, room)
      : null;
  const held = new Map<string, number>();
  fit?.widths.forEach((width, index) => {
    if (width < measured[index]!.width!) held.set(pieces[index]!.key, width);
  });
  return {
    gap: fit?.gap ?? shelf.gap,
    onPiece: (piece: (typeof pieces)[number], event: LayoutChangeEvent) => {
      if (held.has(piece.key)) return;
      const { width } = event.nativeEvent.layout;
      setOwn((known) =>
        known.get(name(piece)) === width ? known : new Map(known).set(name(piece), width),
      );
    },
    onRow: (event: LayoutChangeEvent) => setRoom(event.nativeEvent.layout.width),
    style: (piece: (typeof pieces)[number]) => {
      const maxWidth = held.get(piece.key);
      return maxWidth === undefined ? undefined : { maxWidth };
    },
  };
}

/**
 * The row's scroll: whether it runs past its edge, and the piece added last brought into view
 * (`revealAt`). Pieces are still finding their widths as one is added, and the bar its own, so the
 * row follows them from where it stood until the person scrolls it or it changes again.
 */
function useRowScroll(keys: readonly string[], animated: boolean) {
  const ref = useRef<ScrollViewInstance | null>(null);
  const width = useRef(0);
  const content = useRef(0);
  const offset = useRef(0);
  const frames = useRef(new Map<string, { readonly x: number; readonly width: number }>());
  const seen = useRef<ReadonlySet<string> | null>(null);
  const fresh = useRef<{ readonly key: string; readonly from: number; at: number } | null>(null);
  const [faded, setFaded] = useState(false);
  const before = seen.current;
  if (before === null || keys.length !== before.size || keys.some((key) => !before.has(key))) {
    const added = before === null ? [] : keys.filter((key) => !before.has(key));
    const from = offset.current;
    fresh.current = added.length === 0 ? null : { at: from, from, key: added.at(-1)! };
    seen.current = new Set(keys);
  }
  const measure = () =>
    setFaded(
      content.current > width.current + 1 && offset.current + width.current < content.current - 1,
    );
  const reveal = () => {
    const piece = fresh.current;
    const pieces = keys.map((key) => frames.current.get(key));
    if (piece === null || width.current === 0) return;
    if (!pieces.every((frame) => frame !== undefined)) return;
    const x = revealAt(pieces, keys.indexOf(piece.key), piece.from, width.current);
    if (Math.abs(x - piece.at) < 1) return;
    piece.at = x;
    ref.current?.scrollTo({ animated, x });
  };
  return {
    faded,
    ref,
    onContentSizeChange: (next: number) => {
      content.current = next;
      const last = Math.max(0, next - width.current);
      if (offset.current > last) ref.current?.scrollTo({ animated: false, x: last });
      measure();
      reveal();
    },
    onLayout: (event: LayoutChangeEvent) => {
      width.current = event.nativeEvent.layout.width;
      measure();
      reveal();
    },
    onPieceLayout: (key: string, event: LayoutChangeEvent) => {
      const { width: pieceWidth, x } = event.nativeEvent.layout;
      frames.current.set(key, { width: pieceWidth, x });
      reveal();
    },
    onScroll: (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      offset.current = event.nativeEvent.contentOffset.x;
      measure();
    },
    onScrollBeginDrag: () => {
      fresh.current = null;
    },
  };
}

const amberText = mix(color.amber, color.text, 0.45);

/** The row's one line: what needs the person, and the one thing that answers it. */
function StatusLine(props: {
  readonly disabled: boolean;
  readonly onDismiss: () => void;
  readonly onRetry: (keys: readonly string[]) => void;
  readonly status: ShelfStatus;
}): ReactNode {
  const { action, tone } = props.status;
  return (
    <View
      accessibilityLiveRegion="polite"
      accessibilityRole={tone === "danger" ? "alert" : "text"}
      style={styles.status}
    >
      <AppText
        maxFontSizeMultiplier={controlFontScaleLimit}
        role="caption"
        style={[styles.statusWords, tone === "caution" && styles.caution]}
        tone={tone === "danger" ? "danger" : "muted"}
      >
        {props.status.text}
      </AppText>
      {action?.kind === "retry" ? (
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ disabled: props.disabled }}
          disabled={props.disabled}
          hitSlop={space[10]}
          onPress={() => props.onRetry(action.keys)}
        >
          <AppText
            maxFontSizeMultiplier={controlFontScaleLimit}
            role="caption"
            style={styles.statusAction}
            tone="ember"
          >
            {action.label}
          </AppText>
        </Pressable>
      ) : action?.kind === "dismiss" ? (
        <Pressable
          accessibilityLabel={action.label}
          accessibilityRole="button"
          hitSlop={space[12]}
          onPress={props.onDismiss}
          style={styles.statusDismiss}
        >
          <Symbol name="xmark" size={10} tint={color.muted} weight="semibold" />
        </Pressable>
      ) : null}
    </View>
  );
}

/** A photo on the shelf, as large as the screen allows. A tap anywhere puts it away. */
function ShelfPreview(props: {
  readonly onClose: () => void;
  readonly piece: ShelfImagePiece<unknown>;
}): ReactNode {
  return (
    <Modal
      animationType="fade"
      onRequestClose={props.onClose}
      statusBarTranslucent
      transparent
      visible
    >
      <Pressable
        accessibilityHint="Closes the preview"
        accessibilityLabel={`${props.piece.name}, ${props.piece.detail}`}
        accessibilityRole="imagebutton"
        onPress={props.onClose}
        style={styles.preview}
      >
        <Image
          accessibilityIgnoresInvertColors
          resizeMode="contain"
          source={{ uri: props.piece.preview }}
          style={styles.previewImage}
        />
        <AppText numberOfLines={1} role="caption" style={styles.previewCaption} tone="soft">
          {props.piece.name}
        </AppText>
      </Pressable>
    </Modal>
  );
}

/**
 * Right to left, the row is laid out from the left and mirrored whole, and each piece mirrored back.
 * Android keeps a row's distance from the left when the bar changes width or a piece leaves; this
 * makes that the distance from the row's start, whichever way the app reads.
 */
const mirrored = I18nManager.isRTL
  ? StyleSheet.create({
      piece: { direction: "rtl", transform: [{ scaleX: -1 }] },
      row: { direction: "ltr", transform: [{ scaleX: -1 }] },
    })
  : null;

const styles = StyleSheet.create({
  caution: { color: amberText },
  // A dark edge the row runs into, as wide as the space a piece's end needs to read as cut.
  fade: {
    backgroundImage: `linear-gradient(to ${I18nManager.isRTL ? "left" : "right"}, rgba(23, 23, 23, 0), rgba(23, 23, 23, 0.85))`,
    bottom: 0,
    end: 0,
    position: "absolute",
    top: 0,
    width: 28,
  },
  preview: {
    alignItems: "center",
    backgroundColor: "rgba(0, 0, 0, 0.9)",
    flex: 1,
    gap: space[12],
    justifyContent: "center",
    padding: space[16],
  },
  previewCaption: { maxWidth: "100%" },
  previewImage: { borderRadius: 12, height: "80%", width: "100%" },
  reply: {
    alignItems: "center",
    borderBottomColor: color.lineStrong,
    borderBottomWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    gap: space[8],
    minHeight: touchTarget,
    paddingLeft: space[14],
    paddingRight: space[8],
  },
  replyAttribution: { flexShrink: 0, fontWeight: "600", maxWidth: "50%" },
  replyExcerpt: { flexShrink: 1 },
  replyRemove: { alignItems: "center", height: 28, justifyContent: "center", width: 28 },
  replyWords: { alignItems: "baseline", flex: 1, flexDirection: "row", gap: space[6] },
  row: { alignItems: "center", gap: shelf.gap, paddingHorizontal: shelf.inset },
  rowFrame: { paddingTop: shelf.inset },
  // As tall as its pieces, whatever room the bar, a card or a message being edited offers it.
  scroll: { flexGrow: 0 },
  status: {
    alignItems: "center",
    flexDirection: "row",
    gap: space[8],
    paddingHorizontal: space[14],
    paddingTop: space[8],
  },
  statusAction: { fontWeight: "600" },
  statusDismiss: { alignItems: "center", height: 20, justifyContent: "center", width: 20 },
  statusWords: { flex: 1 },
});
