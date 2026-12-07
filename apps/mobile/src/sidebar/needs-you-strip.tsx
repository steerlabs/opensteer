import {
  needsYouAgentRequest,
  needsYouEntryKey,
  phoneSentence,
  sessionSlotFromHome,
  threadInDirectory,
  threadMark,
  type HostClient,
  type TaskMark as TaskMarkValue,
} from "@opensteer/client/host";
import { useHostSelector } from "@opensteer/client/react";
import type { NeedsYouEntry } from "@opensteer/protocol";
import type { ReactNode } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import { ExternalAgentMark } from "../screens/external-agent-mark.js";
import { color, controlFontScaleLimit, material, radius, space, touchTarget } from "../theme.js";
import { AppText } from "../ui/primitives.js";
import { Symbol } from "../ui/symbol.js";
import { TaskMark } from "../ui/task-mark.js";

/** Marks shown for several waiting entries: enough to say who asks, never a list. */
const shownMarks = 3;
const markSize = 20;

const sameMark = (left: TaskMarkValue, right: TaskMarkValue) =>
  left.icon === right.icon && left.color === right.color;

/**
 * What waits on the person, in one slim row above Tasks: the one thing itself, or how many and
 * who asks. It answers nothing; it opens Needs you, where each is answered in full.
 */
export function NeedsYouStrip(props: {
  readonly client: HostClient;
  readonly onOpen: () => void;
}): ReactNode {
  const page = useHostSelector(props.client, (snapshot) => snapshot.needsYou);
  const count = page?.count ?? 0;
  if (page == null || count === 0) return null;
  const only = count === 1 ? page.entries[0] : undefined;
  if (only !== undefined)
    return <OneNeedsYou client={props.client} entry={only} onOpen={props.onOpen} />;
  return (
    <Pressable
      accessibilityHint="Opens everything that needs you"
      accessibilityLabel={`${count} need you`}
      accessibilityRole="button"
      onPress={props.onOpen}
      style={({ pressed }) => [styles.strip, pressed && styles.pressed]}
    >
      <View style={styles.bang}>
        <AppText
          maxFontSizeMultiplier={controlFontScaleLimit}
          role="caption"
          style={styles.bangInk}
        >
          !
        </AppText>
      </View>
      <AppText
        maxFontSizeMultiplier={controlFontScaleLimit}
        numberOfLines={1}
        role="secondaryMedium"
        style={styles.words}
      >
        {`${count} need you`}
      </AppText>
      <View
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
        style={styles.marks}
      >
        {page.entries.slice(0, shownMarks).map((entry, index) => (
          <View key={needsYouEntryKey(entry)} style={index > 0 ? styles.overlap : undefined}>
            <EntryMark client={props.client} entry={entry} />
          </View>
        ))}
      </View>
      <Symbol name="chevron.right" size={12} tint={color.amber} weight="semibold" />
    </Pressable>
  );
}

function OneNeedsYou(props: {
  readonly client: HostClient;
  readonly entry: NeedsYouEntry;
  readonly onOpen: () => void;
}): ReactNode {
  const agentRequest = useAgentRequest(props.client, props.entry);
  const title = agentRequest ? phoneSentence(agentRequest.listTitleParts) : props.entry.title;
  return (
    <Pressable
      accessibilityHint="Opens everything that needs you"
      accessibilityLabel={`Needs you: ${title}`}
      accessibilityRole="button"
      onPress={props.onOpen}
      style={({ pressed }) => [styles.strip, pressed && styles.pressed]}
    >
      <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
        <EntryMark client={props.client} entry={props.entry} />
      </View>
      <AppText
        maxFontSizeMultiplier={controlFontScaleLimit}
        numberOfLines={1}
        role="secondaryMedium"
        style={styles.words}
      >
        {title}
      </AppText>
      <Symbol name="chevron.right" size={12} tint={color.amber} weight="semibold" />
    </Pressable>
  );
}

/** The agent behind a request it asked through Opensteer, or null for a task's own. */
function useAgentRequest(client: HostClient, entry: NeedsYouEntry) {
  const threadId = entry.request.originatingThreadId;
  const work = useHostSelector(
    client,
    (snapshot) => threadInDirectory(threadId, snapshot)?.externalWork,
  );
  return needsYouAgentRequest(entry.request, sessionSlotFromHome(work));
}

/** Who asks: the agent's mark for an agent's request, the task's otherwise. */
function EntryMark(props: {
  readonly client: HostClient;
  readonly entry: NeedsYouEntry;
}): ReactNode {
  const agentRequest = useAgentRequest(props.client, props.entry);
  const mark = useHostSelector(
    props.client,
    (snapshot) => threadMark(props.entry.originThreadId, snapshot),
    sameMark,
  );
  return agentRequest ? (
    <ExternalAgentMark
      initial={agentRequest.agent.initial}
      providerId={agentRequest.agent.providerId}
      size={markSize}
    />
  ) : (
    <TaskMark mark={mark} size={markSize} />
  );
}

const styles = StyleSheet.create({
  bang: {
    alignItems: "center",
    backgroundColor: color.amber,
    borderRadius: radius.full,
    height: 18,
    justifyContent: "center",
    width: 18,
  },
  bangInk: { color: color.inkOnAmber, fontWeight: "800", lineHeight: 14 },
  marks: { alignItems: "center", flexDirection: "row" },
  overlap: { marginStart: -markSize / 4 },
  pressed: { ...material.quiet },
  strip: {
    alignItems: "center",
    backgroundColor: color.amberWash,
    borderColor: color.amberLine,
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    gap: space[10],
    marginHorizontal: space[4],
    marginTop: space[12],
    minHeight: touchTarget,
    paddingHorizontal: space[12],
    paddingVertical: space[6],
  },
  words: { color: color.text, flex: 1 },
});
