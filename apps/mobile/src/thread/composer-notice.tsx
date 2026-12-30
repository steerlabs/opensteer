import { mainComputerNotice } from "@opensteer/client/computers";
import { feedbackActions } from "@opensteer/client/feedback";
import { canRespondToRequests, type HostClient, type HostSnapshot } from "@opensteer/client/host";
import { useHostSelector, useMinuteClock } from "@opensteer/client/react";
import type { ReactNode } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import Animated from "react-native-reanimated";
import { color, controlFontScaleLimit, material, radius, space, touchTarget } from "../theme.js";
import { useSaidOnce, type ActionLineValue } from "../ui/action-line.js";
import { useShowsLive } from "../ui/connection-live.js";
import { enter, exit } from "../ui/motion.js";
import { AppText, Notice } from "../ui/primitives.js";
import { Symbol, type SymbolName } from "../ui/symbol.js";

type Line = ReturnType<typeof mainComputerNotice>;
const sameLine = (left: Line, right: Line) =>
  left?.title === right?.title && left?.detail === right?.detail;
const timingSwitchPause = (snapshot: HostSnapshot) =>
  snapshot.mainComputer?.state === "moving" &&
  snapshot.mainComputer.change?.step !== "stopping" &&
  snapshot.mainComputer.pausedForMs !== undefined &&
  snapshot.mainComputerPauseStart !== undefined &&
  canRespondToRequests(snapshot);

/** The same line above the first message and every reply while agents can't work; else null. */
export function useMainComputerNotice(host: HostClient): ReactNode {
  const live = useShowsLive(host.connection ?? null);
  const timing = useHostSelector(host, timingSwitchPause);
  const tick = useMinuteClock(live && timing);
  const line = useHostSelector(
    host,
    (snapshot) => {
      void tick;
      return mainComputerNotice(snapshot, performance.now(), { live });
    },
    sameLine,
  );
  return line ? <Notice detail={line.detail} title={line.title} tone="neutral" /> : null;
}

/**
 * What stands between the person and their next message, in one stack above the message box: one
 * card style. Whoever draws them keeps one order, the web's (`composer-notices.tsx`): the
 * computer first, since nothing below it works until it does, then what this task and this
 * message need.
 */
export function ComposerNotice(props: {
  /** `failed`: something went wrong. `waiting`: it passes, or the person can end it. */
  readonly tone?: "plain" | "waiting" | "failed";
  readonly icon?: SymbolName | Exclude<ReactNode, string>;
  /** What is so, and why. */
  readonly children: ReactNode;
  readonly action?: {
    readonly label: string;
    readonly accessibilityLabel?: string | undefined;
    readonly onPress: () => void;
  } | null;
  /** What the words themselves open. */
  readonly open?: {
    readonly hint: string;
    readonly label: string;
    readonly onPress: () => void;
  };
  readonly onClose?: (() => void) | undefined;
  /** What closing it does, when that is more than putting it away. */
  readonly closeLabel?: string;
}): ReactNode {
  const { action, children, closeLabel, icon, onClose, open, tone = "plain" } = props;
  const mark = icon ?? "exclamationmark.circle";
  const words = (
    <AppText role="caption" tone="soft">
      {children}
    </AppText>
  );
  return (
    <Animated.View
      accessibilityLiveRegion="polite"
      entering={enter}
      exiting={exit}
      style={styles.card}
      testID={`composer-notice-${tone}`}
    >
      {typeof mark === "string" ? (
        <Symbol name={mark as SymbolName} size={15} tint={tints[tone]} />
      ) : (
        mark
      )}
      {open ? (
        <Pressable
          accessibilityHint={open.hint}
          accessibilityLabel={open.label}
          accessibilityRole="button"
          onPress={open.onPress}
          style={styles.words}
        >
          {words}
        </Pressable>
      ) : (
        <View style={styles.words}>{words}</View>
      )}
      {action ? (
        <Pressable
          accessibilityLabel={action.accessibilityLabel ?? action.label}
          accessibilityRole="button"
          onPress={action.onPress}
          style={styles.action}
        >
          <AppText
            maxFontSizeMultiplier={controlFontScaleLimit}
            numberOfLines={1}
            role="caption"
            style={styles.actionLabel}
            tone="ember"
          >
            {action.label}
          </AppText>
        </Pressable>
      ) : null}
      {onClose ? (
        <Pressable
          accessibilityLabel={closeLabel ?? feedbackActions.close}
          accessibilityRole="button"
          onPress={onClose}
          style={styles.close}
        >
          <Symbol name="xmark" size={12} tint={color.mutedDim} />
        </Pressable>
      ) : null}
    </Animated.View>
  );
}

/** What came of something the person asked of this task or this message, as one of the stack. */
export function ComposerOutcome(props: {
  readonly line: ActionLineValue;
  readonly onClose?: () => void;
}): ReactNode {
  const { line, onClose } = props;
  useSaidOnce(line);
  return (
    <ComposerNotice
      action={line.link ?? null}
      onClose={onClose}
      tone={line.tone === "danger" ? "failed" : "waiting"}
    >
      {line.text}
    </ComposerNotice>
  );
}

const tints = { failed: color.red, plain: color.muted, waiting: color.amber } as const;

const styles = StyleSheet.create({
  action: { justifyContent: "center", minHeight: touchTarget, paddingHorizontal: space[4] },
  actionLabel: { fontWeight: "600" },
  card: {
    ...material.plate,
    alignItems: "center",
    borderRadius: radius.md,
    flexDirection: "row",
    gap: space[10],
    paddingEnd: space[4],
    paddingStart: space[12],
  },
  close: {
    alignItems: "center",
    height: touchTarget,
    justifyContent: "center",
    width: touchTarget,
  },
  words: { flex: 1, justifyContent: "center", minHeight: touchTarget, paddingVertical: space[8] },
});
