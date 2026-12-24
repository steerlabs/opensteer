import {
  computerUseSessionTitle,
  computerUseStop,
  computerUseStops,
  computerUseStopSentence,
} from "@opensteer/client/integrations";
import { namedAgent, type HostClient, type NamedConnection } from "@opensteer/client/host";
import { useComputerUseStop, useConnectedAgents } from "@opensteer/client/react";
import type { WorkOwner } from "@opensteer/core";
import type { ComputerUseSessionSummary } from "@opensteer/protocol";
import type { ReactNode } from "react";
import { Platform, Pressable, StyleSheet, View } from "react-native";
import { material, space, touchTarget } from "../theme.js";
import { AppText, SecondaryButton, StatusDot } from "../ui/primitives.js";
import { useStackedLayout } from "../ui/stacked-layout.js";

/**
 * Who a session works for, as its row names it: a task by its title, a connected agent by the
 * name its connection gives (`connections`, the list of agents; a generic name until it is read).
 */
export function computerSessionOwnerTitle(
  session: Pick<ComputerUseSessionSummary, "owner" | "threadTitle">,
  connections: readonly NamedConnection[] | null | undefined,
): string {
  const owner = session.owner;
  switch (owner.kind) {
    case "task":
      return session.threadTitle ?? "Untitled thread";
    case "agent":
      return namedAgent(connections?.find(({ id }) => id === owner.connectionId) ?? null).name;
  }
}

/** A connected agent's name is read from the list of agents only where a session is one's. */
export function useComputerSessionOwners(
  hostClient: HostClient,
  sessions: readonly Pick<ComputerUseSessionSummary, "owner">[],
): readonly NamedConnection[] | null {
  const anAgent = sessions.some(({ owner }) => owner.kind === "agent");
  return useConnectedAgents(anAgent ? hostClient : null).connections;
}

/**
 * One live session on a device: the agent's ember, what it holds, the task or connected agent it
 * works for — which opens that Thread or that agent's view — and Stop. The Stop is the same one
 * the task's own line and Watch show, so pressing it here is seen there too. It is drawn flat, as
 * a row of the native section that holds it: the section is the card.
 */
export function ComputerUseSessionRow(props: {
  readonly canRespond: boolean;
  readonly hostClient: HostClient;
  readonly machineName: string;
  readonly onOpenOwner: (owner: WorkOwner) => void;
  readonly session: ComputerUseSessionSummary;
}): ReactNode {
  const { hostClient, machineName, session } = props;
  const connections = useComputerSessionOwners(hostClient, [session]);
  const title = computerSessionOwnerTitle(session, connections);
  const stop = useComputerUseStop(hostClient, session.sessionId);
  const stopping = stop?.phase === "stopping" || stop?.phase === "stopped";
  // At an accessibility size the dot, the words and Stop each take a line, the words the full
  // width and the task's whole title, so no word is squeezed beside Stop and broken inside.
  const stacked = useStackedLayout();
  return (
    <View style={Platform.OS === "android" && styles.sessionInset}>
      <View style={[styles.sessionRow, stacked && styles.sessionStacked]}>
        <StatusDot live tone="ember" />
        <Pressable
          accessibilityHint={
            session.owner.kind === "task" ? "Opens the thread" : "Opens this agent"
          }
          accessibilityLabel={`${computerUseSessionTitle(session)}, ${title}`}
          accessibilityRole="link"
          onPress={() => props.onOpenOwner(session.owner)}
          style={({ pressed }) => [
            styles.sessionText,
            stacked && styles.sessionTextStacked,
            pressed && styles.pressed,
          ]}
        >
          <AppText role="secondaryMedium">{computerUseSessionTitle(session)}</AppText>
          <AppText {...(stacked ? {} : { numberOfLines: 1 })} role="secondary" tone="ember">
            {title}
          </AppText>
        </Pressable>
        <SecondaryButton
          {...(stopping
            ? {}
            : { accessibilityLabel: `Stop ${computerUseSessionTitle(session)} on ${machineName}` })}
          compact
          disabled={!props.canRespond || stopping}
          label={stopping ? computerUseStop.busyLabel : "Stop"}
          onPress={() =>
            computerUseStops(hostClient).stop({
              machineName,
              runId: session.runId,
              sessionId: session.sessionId,
            })
          }
          tone="danger"
        />
      </View>
      {stop?.phase === "failed" ? (
        <View accessibilityLiveRegion="polite" style={styles.failure}>
          <AppText role="caption" tone="muted">
            {stop.message ?? computerUseStopSentence(stop)}
          </AppText>
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  failure: { paddingBottom: space[12], paddingHorizontal: space[16] },
  pressed: { ...material.quiet },
  sessionInset: { paddingHorizontal: space[16], paddingVertical: space[4] },
  sessionRow: { alignItems: "center", flexDirection: "row", gap: space[12] },
  sessionStacked: { alignItems: "flex-start", flexDirection: "column" },
  sessionText: { flex: 1, justifyContent: "center", minHeight: touchTarget, minWidth: 0 },
  sessionTextStacked: { alignSelf: "stretch", flex: 0 },
});
