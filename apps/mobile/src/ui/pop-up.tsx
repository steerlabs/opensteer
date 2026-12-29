import {
  clientIssue,
  feedbackActions,
  popUpsInView,
  PopUpStore,
  presentClientIssue,
  type PopUp as SharedPopUp,
  type PopUpCard as SharedPopUpCard,
  type PopUps as SharedPopUps,
} from "@opensteer/client/feedback";
import { useStandingPopUpIn } from "@opensteer/client/react";
import {
  createContext,
  memo,
  use,
  useCallback,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import {
  AccessibilityInfo,
  Keyboard,
  type KeyboardEvent,
  Pressable,
  ScrollView,
  StyleSheet,
  useWindowDimensions,
  View,
} from "react-native";
import Animated from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import {
  color,
  controlFontScaleLimit,
  material,
  radius,
  space,
  stackedFontScale,
  touchTarget,
} from "../theme.js";
import { useAppForeground } from "./foreground.js";
import { deriveOverlayKeyboardInset } from "./menu-placement.js";
import { descend, exit, move } from "./motion.js";
import { AppText } from "./primitives.js";
import { Symbol, type SymbolName } from "./symbol.js";

export type PopUp = SharedPopUp<SymbolName>;
export type PopUps = SharedPopUps<SymbolName>;
type Card = SharedPopUpCard<SymbolName>;

const PopUpContext = createContext<PopUps | null>(null);

/**
 * The phone's pop-ups, over every screen under the status bar, as the system's own alerts come:
 * the same ones, by the same rules, as the web's (`PopUpStore`).
 */
export function PopUpProvider(props: {
  readonly children: ReactNode;
  /** Whether a sheet stands over them, as over the connection's pill: their time waits. */
  readonly covered?: boolean;
}): ReactNode {
  const [store] = useState(() => new PopUpStore<SymbolName>());
  return (
    <PopUpContext value={store}>
      {props.children}
      <PopUpLayer covered={props.covered === true} store={store} />
    </PopUpContext>
  );
}

function PopUpLayer(props: {
  readonly covered: boolean;
  readonly store: PopUpStore<SymbolName>;
}): ReactNode {
  const { covered, store } = props;
  const cards = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
  const shown = useMemo(() => popUpsInView(cards, "one"), [cards]);
  const [held, setHeld] = useState<string | null>(null);
  const insets = useSafeAreaInsets();
  const foreground = useAppForeground();
  const paused = covered || !foreground || shown.some(({ key }) => key === held);
  const passing = shown
    .filter(({ stays }) => !stays)
    .map(({ key }) => key)
    .join("\n");
  // Time counts only while it is in view and not under a finger. One said again starts over:
  // `cards` changes with it.
  useEffect(() => {
    return paused || !passing ? undefined : store.run(passing.split("\n"));
  }, [cards, passing, paused, store]);
  if (shown.length === 0) return null;
  return (
    <View
      pointerEvents="box-none"
      style={[
        styles.layer,
        {
          paddingLeft: space[12] + insets.left,
          paddingRight: space[12] + insets.right,
          top: insets.top + space[6],
        },
      ]}
    >
      {shown.map((card) => (
        <PopUpCard card={card} key={card.key} onHold={setHeld} store={store} />
      ))}
    </View>
  );
}

const toneSymbols = {
  asking: { name: "questionmark.circle", tint: color.amber },
  said: { name: "bubble.left", tint: color.ember },
  done: { name: "checkmark.circle", tint: color.ember },
  failed: { name: "exclamationmark.circle", tint: color.red },
} as const satisfies Readonly<
  Record<Card["tone"], { readonly name: SymbolName; readonly tint: string }>
>;

const PopUpCard = memo(function PopUpCard(props: {
  readonly card: Card;
  readonly onHold: (key: string | null) => void;
  readonly store: PopUpStore<SymbolName>;
}): ReactNode {
  const { card, onHold, store } = props;
  const { action, detail, icon, key, title, tone } = card;
  const words = detail ? `${title}. ${detail}` : title;
  useEffect(() => {
    void AccessibilityInfo.announceForAccessibility(words);
  }, [words]);
  const access = card.layout === "agent-access";
  const mark = toneSymbols[tone];
  const symbol = <Symbol name={icon ?? mark.name} size={18} tint={mark.tint} />;
  const sentence = (
    <AppText numberOfLines={access ? 0 : 3} role="secondaryMedium">
      {title}
    </AppText>
  );
  const heading = card.onOpen ? (
    <Pressable accessibilityRole="button" accessibilityLabel={title} onPress={card.onOpen}>
      {sentence}
    </Pressable>
  ) : (
    sentence
  );
  const button = action ? (
    <Pressable
      accessibilityLabel={action.label}
      accessibilityRole="button"
      accessibilityState={{ disabled: action.busy === true }}
      disabled={action.busy === true}
      onPress={() => store.act(key)}
      style={({ pressed }) => [
        styles.action,
        access && styles.accessAction,
        pressed && styles.pressed,
      ]}
    >
      <AppText
        maxFontSizeMultiplier={controlFontScaleLimit}
        numberOfLines={1}
        role="secondaryMedium"
        tone="ember"
      >
        {action.label}
      </AppText>
    </Pressable>
  ) : null;
  const close = (
    <Pressable
      accessibilityLabel={feedbackActions.close}
      accessibilityRole="button"
      onPress={() => store.close(key)}
      style={({ pressed }) => [styles.close, pressed && styles.pressed]}
    >
      <Symbol name="xmark" size={12} tint={color.muted} />
    </Pressable>
  );
  return (
    <Animated.View
      entering={descend}
      exiting={exit}
      layout={move}
      onTouchCancel={() => onHold(null)}
      onTouchEnd={() => onHold(null)}
      onTouchStart={() => onHold(key)}
      style={styles.card}
      testID={`pop-up-${tone}`}
    >
      {access ? (
        <AgentAccessNotice mark={symbol} close={close} action={button}>
          {heading}
        </AgentAccessNotice>
      ) : (
        <>
          {symbol}
          <View style={styles.words}>
            {heading}
            {detail ? (
              <AppText numberOfLines={2} role="caption" tone="muted">
                {detail}
              </AppText>
            ) : null}
          </View>
          {button}
          {close}
        </>
      )}
    </Animated.View>
  );
});

/** Keep the controls in reach even when the sentence is taller than the phone. */
function AgentAccessNotice({
  mark,
  close,
  action,
  children,
}: {
  readonly mark: ReactNode;
  readonly close: ReactNode;
  readonly action: ReactNode;
  readonly children: ReactNode;
}) {
  const { height, fontScale } = useWindowDimensions();
  const { top, bottom } = useSafeAreaInsets();
  const [keyboard, setKeyboard] = useState(() => Keyboard.metrics());
  useEffect(() => {
    const moved = ({ endCoordinates }: KeyboardEvent) => setKeyboard(endCoordinates);
    const subscriptions = [
      Keyboard.addListener("keyboardDidShow", moved),
      Keyboard.addListener("keyboardWillChangeFrame", moved),
      Keyboard.addListener("keyboardDidHide", () => setKeyboard(undefined)),
    ];
    return () => {
      for (const subscription of subscriptions) subscription.remove();
    };
  }, []);
  const covered = deriveOverlayKeyboardInset({
    keyboardHeight: keyboard?.height ?? 0,
    keyboardScreenY: keyboard?.screenY,
    overlayHeight: height,
    overlayY: 0,
    windowHeight: height,
  });
  const maxHeight = height - top - Math.max(bottom, covered) - 2 * space[6];
  const stacked = fontScale >= stackedFontScale;
  const words = (
    <ScrollView bounces={false} keyboardShouldPersistTaps="handled" style={styles.accessText}>
      {children}
    </ScrollView>
  );
  if (stacked)
    return (
      <View style={[styles.accessStack, { maxHeight }]}>
        <View style={styles.accessHeader}>
          {mark}
          {close}
        </View>
        {words}
        {action}
      </View>
    );
  return (
    <>
      <View style={styles.accessMark}>{mark}</View>
      <View style={[styles.accessWords, { maxHeight }]}>
        {words}
        {action}
      </View>
      <View style={styles.accessClose}>{close}</View>
    </>
  );
}

/** The pop-ups of the app this view is in; outside it, as in a test of one view, they go nowhere. */
export function usePopUps(): PopUps {
  return use(PopUpContext) ?? noPopUps;
}

/** A pop-up for a failure whose own control is gone by the answer, naming what failed. */
export function useReportFailure(): (action: string) => (error: unknown) => void {
  const popUps = usePopUps();
  return useCallback(
    (action) => (error) => {
      const issue = clientIssue(error, { operation: "action", label: action });
      if (!issue) return;
      const { detail, title } = presentClientIssue(issue);
      popUps.failed({ detail, title });
    },
    [popUps],
  );
}

/** `useStandingPopUpIn` this app. */
export function useStandingPopUp(key: string, popUp: PopUp | null): void {
  useStandingPopUpIn(usePopUps(), key, popUp);
}

const noPopUps: PopUps = {
  done: () => undefined,
  failed: () => undefined,
  hint: () => () => undefined,
  show: () => () => undefined,
};

const styles = StyleSheet.create({
  accessAction: { alignSelf: "flex-start", marginStart: -space[8] },
  accessClose: { alignSelf: "flex-start" },
  accessHeader: { alignItems: "center", flexDirection: "row", justifyContent: "space-between" },
  accessMark: { alignSelf: "flex-start", paddingTop: space[12] },
  accessStack: { flex: 1, paddingBottom: space[4] },
  accessText: { flexGrow: 0, flexShrink: 1 },
  accessWords: { flex: 1, paddingTop: space[10], paddingBottom: space[4] },
  action: {
    flexShrink: 0,
    justifyContent: "center",
    minHeight: touchTarget,
    paddingHorizontal: space[8],
  },
  card: {
    ...material.float,
    alignItems: "center",
    borderRadius: radius.lg,
    flexDirection: "row",
    gap: space[10],
    maxWidth: 480,
    paddingEnd: space[4],
    paddingStart: space[14],
    width: "100%",
  },
  close: {
    alignItems: "center",
    height: touchTarget,
    justifyContent: "center",
    width: touchTarget,
  },
  layer: { alignItems: "center", gap: space[6], left: 0, position: "absolute", right: 0 },
  pressed: { opacity: 0.6 },
  words: { flex: 1, gap: space[2], paddingVertical: space[10] },
});
