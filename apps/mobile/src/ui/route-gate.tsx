import type { ClientConnection, ClientConnectionState } from "@opensteer/client/connections";
import {
  clientIssueActions,
  presentConnectionGate,
  type ClientIssue,
  type ClientIssuePresentation,
} from "@opensteer/client/feedback";
import { useIsFocused } from "@react-navigation/native";
import { useCallback, useSyncExternalStore, type ReactNode } from "react";
import { phoneUpdateDetail } from "../client/deployment-rows.js";
import { useAppUpdates, useUpdateAction } from "../updates/use-app-updates.js";
import { CantWake } from "./cant-wake.js";
import {
  ConnectionGate,
  type ConnectionGateButton,
  type ConnectionGateSymbol,
} from "./connection-gate.js";
import { connectionIssueKey, retryConnection, shellIssue } from "./connection-live.js";
import { useShellGate } from "./shell-gate.js";

/** Before a connection exists: connecting, quietly, to a computer not yet named. */
const unstarted: ClientConnectionState = {
  epoch: 0,
  issue: null,
  lastConnectedAt: null,
  name: null,
  network: "unknown",
  pathRevision: 0,
  phase: "idle",
  readyRevision: 0,
  route: null,
  scope: null,
  showInterruption: false,
  target: "computer",
  trying: false,
  visibility: "foreground",
};
const noSubscribe = () => () => undefined;

/**
 * The single explanation for a route with nothing usable to show: what the
 * connection is doing, in the gate's words, and the one way on. The pill
 * steps aside while it is up. `issue` is a fact the app already holds about
 * this computer (a sign-in owed, a version refused) and wins over the
 * connection's own state; `signIn` is the door that sign-in opens.
 */
export function ConnectionRouteGate(props: {
  readonly connection: ClientConnection | null;
  readonly name?: string | null;
  readonly issue?: ClientIssue | null;
  readonly signIn?: ConnectionGateButton | null;
  readonly secondary?: ConnectionGateButton | null;
  /** What the last tap on the gate's own button came to, in place of its detail. */
  readonly line?: string | null;
  /**
   * What this phone holds no copy of ("This task isn't saved on this phone…"), in place of the
   * detail while the connection is all that is in the way. Nothing else on the screen can ask
   * again, so Try again stands here even while the app tries on its own.
   */
  readonly missing?: string | undefined;
  /** Shown under the explanation only while the computer can't be reached. */
  readonly unreachable?: ReactNode;
}): ReactNode {
  const { connection } = props;
  const read = useCallback(() => connection?.getSnapshot() ?? unstarted, [connection]);
  const state = useSyncExternalStore(connection?.subscribe ?? noSubscribe, read, read);
  useShellGate(true);
  const issue = props.issue ?? (connection === null ? null : shellIssue(state, connection)) ?? null;
  const focused = useIsFocused();
  const updates = useAppUpdates(focused && issue?.code === "update-app" ? "blocked" : null);
  const update = useUpdateAction();
  const name = state.name ?? props.name ?? null;
  const words = presentConnectionGate({ ...state, issue, name, showInterruption: issue !== null });
  if (issue === null)
    return <ConnectionGate detail={words.title} stateKey="connecting" symbol={null} title={null} />;
  const asleep =
    issue.code === "connection" &&
    issue.reason === "unreachable" &&
    (state.route ?? issue.route) !== "same-computer" &&
    (state.asleep ?? issue.asleep) !== false &&
    issue.signedOut !== true &&
    state.signedOut !== true;
  // Asleep: Try again really asks it again, and "Can't wake it?" says what to try.
  const missing = issue.code === "connection" ? props.missing : undefined;
  const retry =
    (asleep || missing !== undefined) && connection !== null
      ? {
          busy: state.trying,
          label: clientIssueActions.tryAgain,
          onPress: () => retryConnection(connection),
        }
      : null;
  return (
    <>
      {updates}
      <ConnectionGate
        below={
          asleep ? (
            <>
              <CantWake name={name} />
              {props.unreachable ?? null}
            </>
          ) : null
        }
        detail={
          props.line ??
          missing ??
          (issue.code === "update-app" ? phoneUpdateDetail : (words.detail ?? ""))
        }
        primary={
          retry ??
          primaryButton(issue, words.action, connection, state.trying, props.signIn ?? null, update)
        }
        secondary={props.secondary ?? null}
        stateKey={`${state.phase}:${connectionIssueKey(issue)}`}
        symbol={gateSymbol(issue)}
        title={words.title}
      />
    </>
  );
}

function gateSymbol(issue: ClientIssue): ConnectionGateSymbol {
  if (issue.code === "connection") return issue.reason === "offline" ? "offline" : "computer";
  if (issue.code === "sign-in") return "signed-out";
  if (issue.code === "update-app" || issue.code === "update-server") return "update";
  return "computer";
}

function primaryButton(
  issue: ClientIssue,
  action: ClientIssuePresentation["action"],
  connection: ClientConnection | null,
  trying: boolean,
  signIn: ConnectionGateButton | null,
  update: ConnectionGateButton,
): ConnectionGateButton | null {
  if (action === "sign-in") return signIn;
  if (action === "update") return update;
  if ((action === "retry" || issue.code === "update-server") && connection !== null)
    return {
      busy: trying,
      label: clientIssueActions.tryAgain,
      onPress: () => retryConnection(connection),
    };
  return null;
}
