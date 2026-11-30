import {
  phoneSentence,
  sessionActionParts,
  workWords,
  type HostClient,
  type SessionAgent,
} from "@opensteer/client/host";
import type { ReactNode } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import { ExternalAgentMark } from "../screens/external-agent-mark.js";
import { color, space, touchTarget } from "../theme.js";
import { ActionLine } from "../ui/action-line.js";
import { AppText } from "../ui/primitives.js";
import { useAgentSessionStop } from "./agent-session-hooks.js";

export function ConnectedAgentLine({
  agent,
  host,
  threadId,
  sessionId,
  title,
  detail,
  needsYou,
  distinction,
  openLabel,
  onOpen,
}: {
  readonly agent: SessionAgent;
  readonly host: HostClient;
  readonly threadId: string;
  readonly sessionId: string | null;
  readonly title: string;
  readonly detail?: string | null;
  readonly needsYou?: boolean;
  readonly distinction?: string | undefined;
  readonly openLabel?: string | undefined;
  /** What a tap opens; without it the line is not a button and does not look like one. */
  readonly onOpen?: (() => void) | undefined;
}): ReactNode {
  const stop = useAgentSessionStop(host, threadId, sessionId);
  const stopLabel = phoneSentence(sessionActionParts("work.stop", agent, distinction));
  const content = (
    <>
      <ExternalAgentMark initial={agent.initial} providerId={agent.providerId} size={20} />
      <View style={styles.words}>
        <AppText role="secondaryMedium">{title}</AppText>
        {detail ? (
          <AppText role="caption" style={needsYou ? styles.attention : undefined} tone="muted">
            {detail}
          </AppText>
        ) : null}
      </View>
    </>
  );
  return (
    <View style={styles.group}>
      <View style={styles.row}>
        {onOpen ? (
          <Pressable
            accessibilityLabel={openLabel}
            accessibilityRole="button"
            onPress={onOpen}
            style={styles.open}
          >
            {content}
          </Pressable>
        ) : (
          <View style={styles.open}>{content}</View>
        )}
        {sessionId === null ? null : (
          <Pressable
            accessibilityLabel={stopLabel}
            accessibilityRole="button"
            accessibilityState={{ busy: stop.running, disabled: stop.running }}
            disabled={stop.running}
            onPress={() => void stop.run()}
            style={styles.stop}
          >
            <AppText role="action" tone="ember">
              {workWords("tab.stop")}
            </AppText>
          </Pressable>
        )}
      </View>
      {stop.line ? <ActionLine line={stop.line} /> : null}
    </View>
  );
}

const styles = StyleSheet.create({
  group: { paddingHorizontal: space[12] },
  row: { alignItems: "center", flexDirection: "row", gap: space[8] },
  open: {
    alignItems: "center",
    flex: 1,
    flexDirection: "row",
    gap: space[12],
    minHeight: touchTarget,
    paddingVertical: space[4],
  },
  words: { flex: 1 },
  stop: { minHeight: touchTarget, justifyContent: "center", paddingHorizontal: space[8] },
  attention: { color: color.amber },
});
