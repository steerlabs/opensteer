import {
  agentCardLabel,
  runningCommandWords,
  SubagentCache,
  type HostClient,
  type HostSnapshot,
  type RunningNow,
} from "@opensteer/client/host";
import { useHostSelector, useRunningNow } from "@opensteer/client/react";
import { memo, useMemo, type ReactNode } from "react";
import { Pressable, StyleSheet, View, useWindowDimensions } from "react-native";
import { dismissKeyboard } from "../ui/composer-editor.js";
import Animated from "react-native-reanimated";
import { color, controlFontScaleLimit, pillHeight, space, touchTarget } from "../theme.js";
import { ActionLine } from "../ui/action-line.js";
import { GlassSurface } from "../ui/glass.js";
import { useKeyboardVisible } from "../ui/keyboard.js";
import { enter, exit } from "../ui/motion.js";
import { AppText, monoFontFamily } from "../ui/primitives.js";
import { Symbol } from "../ui/symbol.js";
import { AgentMark } from "./agent-mark.js";
import { AgentGround } from "./agent-ground.js";
import { AgentPhrases, Elapsed } from "./subagent-rows.js";
import { SubagentStop, useSubagentStopLine } from "./subagent-stop.js";
import { trace } from "./trace-styles.js";
import { handedOutCards, sameCards, withHandedOut } from "./running-now-model.js";

/**
 * What runs for a conversation now, for its capsule and its sheet alike:
 * Running now, with every open task it handed out (`withHandedOut`).
 */
export function useRunningHere(
  hostClient: HostClient,
  threadId: string,
  reachable: boolean,
  /** Whether its screen is in front; one stacked out of sight holds no subscription. */
  observed: boolean,
): RunningNow | null {
  const model = useRunningNow(hostClient, threadId, reachable, observed);
  const select = useMemo(() => {
    const cache = new SubagentCache();
    let held: {
      readonly inputs: readonly unknown[];
      readonly cards: ReturnType<typeof handedOutCards>;
    } | null = null;
    return (snapshot: HostSnapshot) => {
      // Only these snapshot fields move a task's card; anything else costs a comparison.
      const inputs = [
        snapshot.assignments,
        snapshot.connection,
        snapshot.environments,
        snapshot.network,
        snapshot.threads,
        snapshot.waitingRequests,
      ];
      if (held && inputs.every((input, index) => input === held?.inputs[index])) return held.cards;
      const cards = handedOutCards(
        { ...snapshot, connection: reachable ? snapshot.connection : "offline" },
        threadId,
        cache,
      );
      held = { cards, inputs };
      return cards;
    };
  }, [reachable, threadId]);
  const tasks = useHostSelector(hostClient, select, sameCards);
  return useMemo(() => withHandedOut(model, tasks), [model, tasks]);
}

/** Below this height the keyboard leaves the conversation too little room for the dock's capsules. */
const shortWindow = 560;

export function useDockCrowded(): boolean {
  const keyboard = useKeyboardVisible();
  const { height } = useWindowDimensions();
  return keyboard && height < shortWindow;
}

/**
 * Running now, as a capsule leading the composer dock while anything runs:
 * how many, and what is under way. It opens the list in a sheet, and leaves when the last one settles. It stands in the dock, so the
 * transcript's clearance and the jump button make room for it.
 */
export const RunningNowCapsule = memo(function RunningNowCapsule(props: {
  readonly hostClient: HostClient;
  readonly onOpen: () => void;
  readonly reachable: boolean;
  readonly threadId: string;
  readonly observed: boolean;
}): ReactNode {
  const model = useRunningHere(props.hostClient, props.threadId, props.reachable, props.observed);
  const crowded = useDockCrowded();
  if (model === null || crowded) return null;
  return (
    <Animated.View entering={enter} exiting={exit} style={styles.place}>
      <Pressable
        accessibilityLabel={`${model.name}. Show the list`}
        accessibilityRole="button"
        onPress={() => {
          void dismissKeyboard();
          props.onOpen();
        }}
        style={({ pressed }) => [styles.target, pressed && styles.pressed]}
      >
        <GlassSurface interactive shape="capsule" style={styles.capsule} tint={color.floatTint}>
          <View style={trace.slot}>
            {model.lead === null ? (
              <Symbol name="terminal" size={13} tint={color.mutedDim} />
            ) : (
              <AgentGround value={color.surfaceElevated}>
                <AgentMark card={model.lead} />
              </AgentGround>
            )}
          </View>
          <View style={styles.words}>
            <AppText maxFontSizeMultiplier={controlFontScaleLimit} numberOfLines={1} role="caption">
              <AppText
                maxFontSizeMultiplier={controlFontScaleLimit}
                role="caption"
                style={styles.count}
                tone="soft"
              >
                {model.count}
              </AppText>
              {model.detail.length === 0 ? null : " "}
              <AgentPhrasesInline model={model} />
            </AppText>
          </View>
          <Symbol name="chevron.up" size={11} tint={color.mutedDim} />
        </GlassSurface>
      </Pressable>
    </Animated.View>
  );
});

function AgentPhrasesInline(props: { readonly model: RunningNow }): ReactNode {
  return props.model.detail.map((phrase, index) => (
    <AppText
      key={index}
      maxFontSizeMultiplier={controlFontScaleLimit}
      role="caption"
      style={phrase.tone === "attention" ? styles.attention : undefined}
      tone="muted"
    >
      {index > 0 ? " · " : ""}
      {phrase.text}
    </AppText>
  ));
}

/**
 * One row of the open list: the subagent or task with its live line and
 * time, opening it; Stop beside it where its engine allows one. A nested one
 * hangs under the one that started it and says which.
 */
export const RunningRowView = memo(function RunningRowView(props: {
  readonly hostClient: HostClient;
  readonly onOpen: () => void;
  readonly row: RunningNow["rows"][number];
}): ReactNode {
  const { card, depth, within } = props.row;
  const line = useSubagentStopLine(props.hostClient, card);
  return (
    <View style={[styles.row, { paddingLeft: depth * space[16] }]}>
      <Pressable
        accessibilityLabel={agentCardLabel(card, Date.now())}
        accessibilityRole="button"
        onPress={props.onOpen}
        style={({ pressed }) => [styles.open, pressed && trace.pressed]}
      >
        <View style={[trace.slot, trace.cardMark]}>
          <AgentMark card={card} />
        </View>
        <View style={trace.words}>
          <AppText numberOfLines={1} role="secondary" style={trace.cardTitle}>
            {card.title}
            {within === null ? null : (
              <AppText role="caption" tone="muted">{`  in ${within}`}</AppText>
            )}
          </AppText>
          {line === null ? <AgentPhrases phrases={card.detail} /> : <ActionLine line={line} />}
        </View>
        <Elapsed endedAt={card.endedAt} startedAt={card.startedAt} />
      </Pressable>
      <View style={styles.stop}>
        <SubagentStop card={card} hostClient={props.hostClient} look="icon" />
      </View>
    </View>
  );
});

/**
 * A command, monitor or wake-up the agent left running, never named as a subagent. One that
 * outlived its reply shows its latest output when pressed.
 */
export function RunningCommandView(props: {
  readonly command: RunningNow["commands"][number];
  /** Its output, once asked for; undefined while it is not. */
  readonly output: string | undefined;
  readonly onPress: (() => void) | undefined;
}): ReactNode {
  const { command } = props;
  const words = runningCommandWords(command);
  return (
    <View style={[styles.row, styles.command]}>
      <Pressable
        accessibilityHint={props.onPress ? "Shows its latest output" : undefined}
        accessibilityLabel={`${words.name} ${command.command}, ${words.state.toLowerCase()}`}
        accessibilityRole={props.onPress ? "button" : undefined}
        accessibilityState={props.onPress ? { expanded: props.output !== undefined } : undefined}
        disabled={!props.onPress}
        onPress={props.onPress}
        style={({ pressed }) => [styles.open, pressed && trace.pressed]}
      >
        <View style={[trace.slot, trace.cardMark]}>
          <Symbol
            name={command.left?.kind === "scheduled" ? "clock" : "terminal"}
            size={13}
            tint={color.mutedDim}
          />
        </View>
        <View style={trace.words}>
          <AppText numberOfLines={1} role="secondary" style={trace.cardTitle}>
            {words.name}
            {"  "}
            <AppText role="caption" style={styles.code} tone="muted">
              {command.command}
            </AppText>
          </AppText>
          <AppText numberOfLines={1} role="caption" style={trace.cardLine}>
            {words.state}
          </AppText>
        </View>
        {command.startedAt ? <Elapsed endedAt={null} startedAt={command.startedAt} /> : null}
      </Pressable>
      {props.output === undefined ? null : (
        <AppText role="caption" selectable style={[styles.code, styles.output]} tone="muted">
          {props.output}
        </AppText>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  attention: { color: color.amber },
  command: { alignItems: "stretch", flexDirection: "column", gap: 0 },
  capsule: {
    alignItems: "center",
    flexDirection: "row",
    gap: space[6],
    maxWidth: "100%",
    minHeight: pillHeight,
    paddingLeft: space[8],
    paddingRight: space[12],
  },
  code: { fontFamily: monoFontFamily, fontSize: 12 },
  count: { fontWeight: "600" },
  open: {
    alignItems: "center",
    borderRadius: 9,
    flex: 1,
    flexDirection: "row",
    gap: space[10],
    minHeight: touchTarget,
    paddingVertical: space[8],
  },
  output: { paddingBottom: space[10], paddingLeft: space[24] },
  place: { alignSelf: "flex-start", maxWidth: "100%" },
  pressed: { opacity: 0.7 },
  row: {
    alignItems: "center",
    borderBottomColor: color.line,
    borderBottomWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    gap: space[4],
  },
  stop: { alignItems: "center", justifyContent: "center", width: touchTarget },
  target: { justifyContent: "center", maxWidth: "100%", minHeight: touchTarget },
  words: { flexShrink: 1 },
});
