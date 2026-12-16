import { agentAskAnswers, namedAgent, type NamedConnection } from "@opensteer/client/host";
import type { WorkOwner } from "@opensteer/core";
import { ActivityIndicator, Modal, Pressable, ScrollView, TextInput, View } from "react-native";
import { AppText, Notice, SecondaryButton, SectionLabel, StatusDot } from "../ui/primitives.js";
import { Symbol } from "../ui/symbol.js";
import { MacAppIcon } from "./app-mark.js";
import { FailureText } from "./block-actions.js";
import { useComputerAppApproval } from "./computer-app-approval.js";
import { unwrapRpcResult } from "@opensteer/client/host";
import type { ComputerUseInstalledApp } from "@opensteer/protocol";
import { splitDesktopAppIdentity, type ComputerAppIdentity } from "@opensteer/core";
import { useState } from "react";

import { mutationIdempotencyKey, type HostClient } from "@opensteer/client/host";
import {
  askForEachComputerUseApp,
  cancelComputerUseSetup,
  computerUseAccessLabel,
  computerUseAppApprovalDetail,
  computerUseAppApprovalLabel,
  computerUseSessionTitle,
  computerUseSetUpFromSteps,
  computerUseStatusLine,
  computerUseStop,
  computerUseStops,
  computerUseStopSentence,
  computerUseTakeBack,
  takeBackComputerUseApp,
  type ComputerUseAppRow,
  type ComputerUseView,
  type ComputerUseViewer,
} from "@opensteer/client/integrations";
import { useComputerUseStop, useConnectedAgents } from "@opensteer/client/react";
import type { ComputerUseSessionSummary, MachineSummary } from "@opensteer/protocol";
import { type ReactNode } from "react";
import { Platform, StyleSheet } from "react-native";
import { color, material, space, touchTarget } from "../theme.js";

import { useStackedLayout } from "../ui/stacked-layout.js";
import { useBlockActions } from "./block-actions.js";

/** The installed-apps listing is a Mac's; Windows and Linux apps arrive as a task asks. */
type InstalledMacApp = Omit<ComputerUseInstalledApp, "identity"> & {
  readonly identity: ComputerAppIdentity;
};

/**
 * A Mac's apps for computer use: why it can't use them, where that is so, then App approvals, the
 * apps approved and the apps asked for. Owner approvals work here; macOS grants still require the
 * target Mac. What is using the Mac now is the device page's, above this.
 */
export function ComputerUseBlock(props: {
  readonly canRespond: boolean;
  readonly hostClient: HostClient;
  readonly machine: MachineSummary;
  readonly onChanged: () => Promise<void>;
  readonly view: ComputerUseView;
}): ReactNode {
  const { hostClient, machine, view } = props;
  const approval = useComputerAppApproval(hostClient);
  const { busy, failureFor, run } = useBlockActions(
    props.canRespond,
    props.onChanged,
    props.hostClient,
  );
  const [apps, setApps] = useState<readonly InstalledMacApp[] | null>(null);
  const [query, setQuery] = useState("");
  // A Windows or Linux computer is never called a Mac.
  const viewer = { here: false, machineName: machine.name, desktop: view.desktop !== undefined };
  const disabled = busy !== null;
  async function request(
    input:
      | {
          readonly kind: "app";
          readonly app: ComputerUseAppRow["identity"];
          readonly access: "read" | "read-write";
        }
      | { readonly kind: "policy"; readonly appApproval: "automatic" },
  ) {
    const result = await hostClient.dispatch({
      type: "integration.computer.setup.request",
      idempotencyKey: mutationIdempotencyKey(`computer-app:${machine.id}`),
      input:
        input.kind === "app"
          ? {
              kind: "app",
              access: input.access,
              // A Windows or Linux app rides beside the Mac-only `app` slot.
              ...splitDesktopAppIdentity(input.app),
              definitionId: view.definition.id,
              runnerId: machine.id,
            }
          : { ...input, runnerId: machine.id },
    });
    if (result.type !== "integration.computer.setup.request")
      throw new Error("The approval was not requested.");
    await approval.ask(result.request.id);
  }
  async function listApps(search: string) {
    const result = unwrapRpcResult(
      await hostClient.rpc["integration.computer.apps.installed"]({
        runnerId: machine.id,
        query: search,
        limit: 100,
        offset: 0,
        icons: false,
      }),
    );
    if (result.unavailableReason) throw new Error("The computer can't list apps right now.");
    setApps(result.apps);
  }
  return (
    <View style={styles.block}>
      {approval.dialog}
      {/* Offline is the device's own status; ready is what the lists below show. */}
      {view.state.kind === "unavailable" || view.state.kind === "permission-required" ? (
        <AppText role="secondary">{computerUseStatusLine(view, viewer)}</AppText>
      ) : null}
      {/* A Windows or Linux driver names its own remedy in the status line, never a macOS grant. */}
      {view.state.kind === "permission-required" && view.state.missing.length > 0 ? (
        <Notice title="macOS permissions needed" detail={computerUseSetUpFromSteps(machine.name)} />
      ) : null}
      {/* The installed-apps listing is a Mac's; elsewhere apps arrive as a task asks. */}
      {viewer.desktop ? null : (
        <SecondaryButton
          label="Add app"
          disabled={disabled || view.state.kind === "offline"}
          onPress={() => run("list", () => listApps(""))}
        />
      )}
      <FailureText detail={failureFor("add-app")} />
      <SectionLabel>App approvals</SectionLabel>
      {/* Automatic approval is a Mac's: elsewhere acting takes the person's own pointer. */}
      {(viewer.desktop ? (["ask"] as const) : (["ask", "automatic"] as const)).map((choice) => (
        <PolicyOption
          key={choice}
          busy={busy === `policy:${choice}`}
          checked={view.appApproval === choice}
          detail={computerUseAppApprovalDetail(choice, machine.name)}
          disabled={disabled}
          note={null}
          title={computerUseAppApprovalLabel[choice]}
          onPress={() => {
            if (choice !== view.appApproval)
              run(`policy:${choice}`, () =>
                choice === "ask"
                  ? askForEachComputerUseApp(hostClient, machine.id)
                  : request({ kind: "policy", appApproval: "automatic" }),
              );
          }}
        />
      ))}
      {view.apps.map((row) => (
        <View key={row.connectionId}>
          <AppRow
            automatic={view.appApproval === "automatic"}
            busy={busy === appKey(row.connectionId)}
            disabled={disabled}
            failure={failureFor(appKey(row.connectionId))}
            hostClient={hostClient}
            machineId={machine.id}
            machineName={machine.name}
            onTakeBack={() =>
              run(appKey(row.connectionId), () =>
                takeBackComputerUseApp(hostClient, {
                  appApproval: view.appApproval,
                  connectionId: row.connectionId,
                }),
              )
            }
            onUnblock={() =>
              run(appKey(row.connectionId), () =>
                request({ kind: "app", app: row.identity, access: row.access }),
              )
            }
            row={row}
            viewer={viewer}
          />
          {!row.blocked ? (
            <SecondaryButton
              label={row.access === "read" ? "Allow control" : "Read only"}
              disabled={disabled}
              onPress={() =>
                run(appKey(row.connectionId), async () => {
                  if (row.access === "read")
                    await request({ kind: "app", app: row.identity, access: "read-write" });
                  else
                    await hostClient.dispatch({
                      type: "integration.computer.setup.set",
                      idempotencyKey: mutationIdempotencyKey(`computer-app:${row.connectionId}`),
                      input: {
                        kind: "app",
                        runnerId: machine.id,
                        ...splitDesktopAppIdentity(row.identity),
                        definitionId: view.definition.id,
                        access: "read",
                      },
                    });
                })
              }
            />
          ) : null}
        </View>
      ))}
      {view.pending.map((pending) => (
        <View key={pending.request.id}>
          <AppText role="body">{pending.identity.displayName}</AppText>
          <AppText role="secondary">{computerUseAccessLabel[pending.request.access]}</AppText>
          {pending.request.threadTitle ? (
            <AppText role="caption">Asked in {pending.request.threadTitle}</AppText>
          ) : null}
          <SecondaryButton
            label="Review"
            disabled={disabled}
            onPress={() =>
              run(pending.request.id, async () => {
                await approval.ask(pending.request.id);
              })
            }
          />
          <SecondaryButton
            label={agentAskAnswers.notNow}
            disabled={disabled}
            onPress={() =>
              run(pending.request.id, () => cancelComputerUseSetup(hostClient, pending.request.id))
            }
          />
          <FailureText detail={failureFor(pending.request.id)} />
        </View>
      ))}
      <FailureText
        detail={failureFor("list") ?? failureFor("policy:automatic") ?? failureFor("policy:ask")}
      />
      {/* Choosing the app to add is a short choice over the device's page: it closes on the
          choice, before its approval opens. */}
      {apps !== null ? (
        <Modal visible presentationStyle="pageSheet" onRequestClose={() => setApps(null)}>
          <View
            style={{
              flex: 1,
              padding: space[24],
              paddingTop: space[48],
              backgroundColor: color.surface,
            }}
          >
            <TextInput
              accessibilityLabel="Search installed apps"
              value={query}
              onChangeText={setQuery}
              onSubmitEditing={() => run("list", () => listApps(query))}
            />
            <SecondaryButton label="Search" onPress={() => run("list", () => listApps(query))} />
            <ScrollView>
              {apps.map((app) => (
                <View key={app.identity.bundleId}>
                  <AppText role="body">{app.identity.displayName}</AppText>
                  {(["read", "read-write"] as const).map((access) => (
                    <SecondaryButton
                      key={access}
                      label={computerUseAccessLabel[access]}
                      disabled={disabled}
                      onPress={() => {
                        setApps(null);
                        run("add-app", () => request({ kind: "app", app: app.identity, access }));
                      }}
                    />
                  ))}
                </View>
              ))}
            </ScrollView>
            <SecondaryButton label="Close" onPress={() => setApps(null)} />
          </View>
        </Modal>
      ) : null}
    </View>
  );
}

function appKey(connectionId: string): string {
  return `app:${connectionId}`;
}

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
      <FailureText
        detail={stop?.phase === "failed" ? (stop.message ?? computerUseStopSentence(stop)) : null}
      />
    </View>
  );
}

/** One of the two App approvals choices, as a native radio row. */
function PolicyOption(props: {
  readonly busy: boolean;
  readonly checked: boolean;
  readonly detail: string;
  readonly disabled: boolean;
  readonly note: string | null;
  readonly onPress: () => void;
  readonly title: string;
}): ReactNode {
  return (
    <Pressable
      accessibilityHint={props.note ?? undefined}
      accessibilityLabel={props.title}
      accessibilityRole="radio"
      accessibilityState={{
        busy: props.busy,
        checked: props.checked,
        disabled: props.disabled && !props.checked,
      }}
      // The chosen row stays pressable-looking but does nothing: choosing what
      // is already chosen changes nothing.
      disabled={props.disabled || props.checked}
      onPress={props.onPress}
      style={({ pressed }) => [styles.row, pressed && styles.pressed]}
    >
      <View style={styles.rowText}>
        <AppText role="bodyMedium" tone={props.disabled && !props.checked ? "muted" : "default"}>
          {props.title}
        </AppText>
        <AppText role="secondary" tone="muted">
          {props.detail}
        </AppText>
        {props.note === null ? null : (
          <AppText role="caption" tone="soft">
            {props.note}
          </AppText>
        )}
      </View>
      <View style={styles.trailing}>
        {props.busy ? (
          <ActivityIndicator color={color.ember} />
        ) : props.checked ? (
          <Symbol name="checkmark" size={17} tint={color.ember} weight="semibold" />
        ) : null}
      </View>
    </Pressable>
  );
}

function AppRow(props: {
  readonly automatic: boolean;
  readonly busy: boolean;
  readonly disabled: boolean;
  readonly failure: string | null;
  readonly hostClient: HostClient;
  readonly machineId: string;
  readonly machineName: string;
  readonly onTakeBack: () => void;
  readonly onUnblock: () => void;
  readonly row: ComputerUseAppRow;
  readonly viewer: ComputerUseViewer;
}): ReactNode {
  const { row } = props;
  const name = row.identity.displayName;
  const takeBack = computerUseTakeBack({
    appApproval: props.automatic ? "automatic" : "ask",
    appName: name,
    machineName: props.machineName,
  });
  return (
    <View style={styles.appRow}>
      <View style={styles.row}>
        <MacAppIcon
          app={row.identity}
          blocked={row.blocked}
          hostClient={props.hostClient}
          machineId={props.machineId}
        />
        <View style={styles.rowText}>
          <AppText numberOfLines={1} role="body" tone={row.blocked ? "muted" : "default"}>
            {name}
          </AppText>
          <View style={styles.meta}>
            {row.blocked ? (
              <AppText role="caption" tone="danger">
                Blocked
              </AppText>
            ) : (
              <AppText role="caption" tone="muted">
                {computerUseAccessLabel[row.access]}
              </AppText>
            )}
            {row.inUse && !row.blocked ? (
              <AppText role="caption" tone="ember">
                In use
              </AppText>
            ) : null}
          </View>
        </View>
        {row.blocked ? (
          <SecondaryButton label="Unblock" disabled={props.disabled} onPress={props.onUnblock} />
        ) : (
          <SecondaryButton
            accessibilityLabel={`${takeBack.label} ${name}`}
            busy={props.busy}
            compact
            disabled={props.disabled}
            label={takeBack.label}
            onPress={props.onTakeBack}
          />
        )}
      </View>
      <FailureText detail={props.failure} />
    </View>
  );
}

const styles = StyleSheet.create({
  appRow: { gap: space[4] },
  block: { gap: space[20] },
  meta: { flexDirection: "row", flexWrap: "wrap", gap: space[8] },
  pressed: { ...material.quiet },
  row: {
    alignItems: "center",
    flexDirection: "row",
    gap: space[12],
    minHeight: touchTarget + space[12],
    paddingHorizontal: space[16],
    paddingVertical: space[10],
  },
  rowText: { flex: 1, gap: space[2], minWidth: 0 },
  sessionInset: { paddingHorizontal: space[16], paddingVertical: space[4] },
  sessionRow: { alignItems: "center", flexDirection: "row", gap: space[12] },
  sessionStacked: { alignItems: "flex-start", flexDirection: "column" },
  sessionText: { flex: 1, justifyContent: "center", minHeight: touchTarget, minWidth: 0 },
  sessionTextStacked: { alignSelf: "stretch", flex: 0 },
  trailing: { alignItems: "center", justifyContent: "center", minWidth: 24 },
});
