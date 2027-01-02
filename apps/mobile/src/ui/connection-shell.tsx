import { homeWakeLabel, type ClientConnection } from "@opensteer/client/connections";
import { feedbackActions, presentClientIssue, type ClientIssue } from "@opensteer/client/feedback";
import { useClientConnection } from "@opensteer/client/react";
import { useCallback, useMemo, useSyncExternalStore, type ReactNode } from "react";
import type { MobileClient, MobileClientState } from "../client/mobile-client.js";
import { navigationRef } from "../navigation-ref.js";
import { runDeploymentRecovery } from "../screens/deployment-recovery.js";
import { deploymentMark, type DeploymentMark } from "../threads/deployment-identity.js";
import { updateNow, useAppUpdates, useUpdateAction } from "../updates/use-app-updates.js";
import { ConnectionPillView, type ConnectionPillNotice } from "./connection-pill.js";
import { saysInBar } from "./connection-status.js";
import { useMobileClient, useMobileSelector } from "./mobile-client-context.js";
import { connectionIssueKey, retryConnection, shellIssue } from "./connection-live.js";
import { gated, saidInBar, subscribeBars, subscribeGates } from "./shell-gate.js";

/**
 * The shell's one voice for each connection the person is using: the pill,
 * the bar's status, the details sheet and the app's gates read a session's
 * connection here and nowhere else, and only ask it to recover. The connection's
 * own trying is said quietly in the focused screen's bar where that bar has room
 * for it (`ConnectionTitle`, a thread's title), and the pill
 * floats only for the rest: what waits on the person, or a screen whose bar
 * cannot say it.
 */

/** The connection the shell speaks for: the open computer. */
export interface ShellSession {
  readonly key: "tasks";
  readonly name: string;
  readonly mark: DeploymentMark;
  readonly connection: ClientConnection;
  readonly signIn: () => Promise<void>;
}

interface ShellSessionTarget {
  readonly connection: ClientConnection | null;
  readonly deploymentId: string | null;
  readonly name: string | null;
}

const selectShellSessionTarget = ({ selection }: MobileClientState): ShellSessionTarget => ({
  connection: selection.session?.connection ?? null,
  deploymentId: selection.row?.deploymentId ?? null,
  name: selection.row?.name ?? null,
});

const sameShellSessionTarget = (left: ShellSessionTarget, right: ShellSessionTarget): boolean =>
  left.connection === right.connection &&
  left.deploymentId === right.deploymentId &&
  left.name === right.name;

/** The open computer's session, when there is one. */
export function useShellSessions(): readonly ShellSession[] {
  const client = useMobileClient();
  const { connection, deploymentId, name } = useMobileSelector(
    selectShellSessionTarget,
    sameShellSessionTarget,
  );
  return useMemo(() => {
    const sessions: ShellSession[] = [];
    if (connection !== null && deploymentId !== null && name !== null)
      sessions.push({
        connection,
        key: "tasks",
        mark: deploymentMark({ deploymentId, name }),
        name,
        signIn: () => signInPersonal(client, deploymentId),
      });
    return sessions;
  }, [client, connection, deploymentId, name]);
}

async function signInPersonal(client: MobileClient, deploymentId: string): Promise<void> {
  const row = client.getSnapshot().rows.find((each) => each.deploymentId === deploymentId);
  if (row === undefined) return;
  await runDeploymentRecovery(client, row);
}

/** What the person can do from the pill or the sheet about one issue. */
export function shellAction(
  issue: ClientIssue,
  session: ShellSession,
): { readonly kind: "retry" | "sign-in" | "update"; readonly run: () => void } | null {
  const action = presentClientIssue(issue).action;
  if (action === "retry") return { kind: "retry", run: () => retryConnection(session.connection) };
  if (action === "sign-in")
    return { kind: "sign-in", run: () => void session.signIn().catch(() => undefined) };
  if (action === "update") return { kind: "update", run: () => void updateNow() };
  return null;
}

const amberCodes = new Set<ClientIssue["code"]>([
  "sign-in",
  "update-app",
  "update-server",
  "web-outdated",
  "access-lost",
]);

/** The pill for the open computer's session. */
export function ConnectionPill(): ReactNode {
  const updates = useAppUpdates("background");
  const sessions = useShellSessions();
  const session = sessions[0] ?? null;
  const isGated = useSyncExternalStore(subscribeGates, gated, gated);
  return (
    <>
      {updates}
      {session === null ? null : (
        <SessionPill gated={isGated} key={session.key} session={session} />
      )}
    </>
  );
}

function SessionPill(props: { readonly session: ShellSession; readonly gated: boolean }) {
  const { session } = props;
  const state = useClientConnection(session.connection);
  const issue = shellIssue(state, session.connection);
  const readInBar = useCallback(() => saidInBar(session.connection), [session.connection]);
  const wakeLabel = homeWakeLabel(state);
  const barSays = useSyncExternalStore(subscribeBars, readInBar, readInBar);
  const key = issue === null ? null : connectionIssueKey(issue);
  const words = issue === null ? null : presentClientIssue(issue);
  const label = words?.title ?? null;
  const actionKind =
    issue === null || words?.action === null ? null : (shellAction(issue, session)?.kind ?? null);
  const amber = issue !== null && amberCodes.has(issue.code);
  const update = useUpdateAction();
  const trying = state.trying || (actionKind === "update" && update.busy);
  const notice = useMemo<ConnectionPillNotice | null>(() => {
    if (key === null || label === null) return null;
    return {
      action: actionKind === null ? null : pillAction(actionKind, session, update),
      key,
      label,
      tone: amber ? "amber" : "muted",
      trying,
    };
  }, [actionKind, amber, key, label, session, trying, update]);
  return (
    <ConnectionPillView
      gated={props.gated}
      inBar={barSays && issue !== null && saysInBar(issue)}
      notice={
        wakeLabel && !barSays
          ? {
              action: null,
              key: "home-wake",
              label: wakeLabel,
              tone: "muted",
              trying: false,
            }
          : notice
      }
      onOpenDetails={openConnectionDetails}
    />
  );
}

function pillAction(
  kind: "retry" | "sign-in" | "update",
  session: ShellSession,
  update: ReturnType<typeof useUpdateAction>,
): ConnectionPillNotice["action"] {
  if (kind === "retry")
    return {
      accessibilityLabel: "Try connecting now",
      label: feedbackActions.tryAgain,
      onPress: () => retryConnection(session.connection),
    };
  if (kind === "sign-in")
    return {
      label: feedbackActions.signIn,
      onPress: () => void session.signIn().catch(() => undefined),
    };
  return update;
}

/** The open computer's connection details, with what can be done about it. */
export function openConnectionDetails(): void {
  if (navigationRef.isReady()) navigationRef.navigate("ConnectionDetails", { session: "tasks" });
}
