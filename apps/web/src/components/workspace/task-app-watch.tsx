import { useEffect, useState, type ReactNode } from "react";
import { DeviceIdSchema, type TabTarget, type WorkOwner } from "@opensteer/core";
import { agentLiveOf, namedAgent, type HostClient } from "@opensteer/client/host";
import {
  ownerComputerSessions,
  type WatchableComputerSession,
} from "@opensteer/client/integrations";
import { useConnectedAgents, useHostSelector } from "@opensteer/client/react";
import type { DesktopAppIdentity } from "@opensteer/integration-core/computer-app";
import {
  computerUseSessionAppKey,
  computerUseSessionApps,
  type MachineSummary,
} from "@opensteer/protocol";
import { ComputerWatchView } from "../computer-watch.js";
import { presentFailure } from "../use-action.js";

/** An app a task or connected agent holds on one of the person's computers, and which one to show. */
export interface TaskAppWatch {
  readonly watch: WatchableComputerSession;
  /** Every app the session holds, in the order the session took them: Mac, Windows or Linux. */
  readonly apps: readonly DesktopAppIdentity[];
  /** The bounded session key of each app in `apps`, as the session's own keys name it. */
  readonly keys: readonly string[];
  /** The one it used last, by its key: the last it acted in, else the last it took. */
  readonly lastUsed: string;
  /** It is acting in one of them right now. */
  readonly acting: boolean;
}

/**
 * What a task or connected agent is using on the person's computers, newest session first: only
 * an app session (a phone's whole display has its own tab), only on a computer that streams its
 * windows, and only what the Home shows this person, which is their own computers' sessions
 * alone. A Windows or Linux app rides in the session's `desktopApps`, and every app is named by
 * the session's bounded key, the one `actingAppKeys`, `windows` and the Host's Watch read.
 */
export function taskAppWatch(input: {
  readonly hostConnected: boolean;
  readonly machines: readonly MachineSummary[];
  readonly owner: WorkOwner | null;
  readonly computerId?: string | null;
}): TaskAppWatch | null {
  const watch = ownerComputerSessions(input).find(
    ({ machine, session }) =>
      (!input.computerId || machine.id === input.computerId) &&
      !session.display &&
      computerUseSessionApps(session).length > 0,
  );
  if (!watch) return null;
  const apps = computerUseSessionApps(watch.session);
  const keys = apps.map((app) => computerUseSessionAppKey(app));
  const held = new Set(keys);
  const acting = watch.session.actingAppKeys.findLast((key) => held.has(key));
  return {
    watch,
    apps,
    keys,
    lastUsed: acting ?? keys.at(-1)!,
    acting: acting !== undefined,
  };
}

/**
 * The Stop in a Watch pane: one Stop with one meaning. A task's stops as its Run's Stop does; a
 * connected agent's as its view's Stop does (every call refused until the person resumes it).
 * Never only the Mac's hold on the app.
 */
function WorkStopButton({
  hostClient,
  owner,
  runId,
}: {
  readonly hostClient: HostClient;
  readonly owner: WorkOwner;
  readonly runId: string | null;
}) {
  const agents = useConnectedAgents(owner.kind === "agent" ? hostClient : null);
  const [run, setRun] = useState<{ readonly busy: boolean; readonly error: string | null }>({
    busy: false,
    error: null,
  });
  const agentBusy =
    owner.kind === "agent" &&
    agents.pending === owner.connectionId &&
    agents.pendingAction === "stop";
  const busy = run.busy || agentBusy;
  const stop = () => {
    switch (owner.kind) {
      case "agent":
        void agents.stop?.(owner.connectionId);
        return;
      case "task": {
        if (runId === null) return;
        setRun({ busy: true, error: null });
        void hostClient.stopRun(owner.threadId, runId).then(
          () => setRun({ busy: false, error: null }),
          (error: unknown) =>
            setRun({ busy: false, error: presentFailure(error, "stop this task") }),
        );
      }
    }
  };
  return (
    <>
      <button
        aria-label={owner.kind === "agent" ? "Stop this agent" : "Stop this task"}
        className="btn btn--small computer-watch__stop"
        disabled={busy}
        onClick={stop}
        type="button"
      >
        {busy ? "Stopping…" : "Stop"}
      </button>
      {run.error ? (
        <span className="computer-watch__state" role="alert">
          {run.error}
        </span>
      ) : null}
    </>
  );
}

/**
 * The centre of a task or connected agent's view while it uses an app: that app's live
 * picture, view only, with Stop, where the launcher shows otherwise. When it no longer holds an
 * app there, it is the launcher again. The person's own view of the same window shares the
 * capture, and is how they take over.
 */
export function TaskAppWatchPane({
  fallback,
  hostClient,
  hostConnected,
  leading,
  onTakeOver,
  owner,
  trailing,
  visible,
}: {
  /** What the centre shows when nothing is being used: the launcher. */
  readonly fallback: ReactNode;
  readonly hostClient: HostClient;
  readonly hostConnected: boolean;
  readonly leading: ReactNode;
  /** Opens the person's own view of the window, as a tab of theirs. */
  readonly onTakeOver: (target: TabTarget) => void;
  /** The task or connected agent the path shows. */
  readonly owner: WorkOwner | null;
  readonly trailing: ReactNode;
  readonly visible: boolean;
}) {
  const machines = useHostSelector(hostClient, (snapshot) => snapshot.machines);
  // An agent at work on a Mac shows that Mac's app; a task shows the app its Run holds.
  const workingComputerId = useHostSelector(hostClient, (snapshot) => {
    const place = owner?.kind === "agent" ? agentLiveOf(snapshot, owner.connectionId)?.place : null;
    return place?.kind === "computer" ? place.computerId : null;
  });
  const using = taskAppWatch({ hostConnected, machines, owner, computerId: workingComputerId });
  // A connected agent is named from the connections list, read only while it is watched.
  const { connections } = useConnectedAgents(using && owner?.kind === "agent" ? hostClient : null);
  const sessionId = using?.watch.session.sessionId ?? null;
  // The person's pick among the apps it holds, kept while the session holds it.
  const [picked, setPicked] = useState<{ sessionId: string; appKey: string } | null>(null);
  useEffect(() => {
    if (picked && picked.sessionId !== sessionId) setPicked(null);
  }, [picked, sessionId]);
  if (!using) return fallback;
  const { watch, apps, keys } = using;
  const appKey =
    picked?.sessionId === watch.session.sessionId && keys.includes(picked.appKey)
      ? picked.appKey
      : using.lastUsed;
  const app = apps[keys.indexOf(appKey)]!;
  const machine = watch.machine;
  const who =
    owner?.kind === "agent"
      ? `“${namedAgent(connections?.find(({ id }) => id === owner.connectionId) ?? null).name}”`
      : "The agent in this task";
  const window = watch.session.windows?.find((entry) => entry.appKey === appKey);
  const computerId = DeviceIdSchema.parse(machine.id);
  // A Mac app opens by its bundle id; a Windows or Linux app only by a window the session bound.
  const takeOver: TabTarget | null = window
    ? { kind: "window", computerId, windowId: window.windowId }
    : "bundleId" in app
      ? { kind: "window", computerId, bundleId: app.bundleId }
      : null;
  return (
    <section aria-label={`${app.displayName} on ${machine.name}`} className="place place--watch">
      <ComputerWatchView
        app={app}
        appKey={appKey}
        hostClient={hostClient}
        hostConnected={hostConnected}
        key={`${watch.session.sessionId}:${appKey}`}
        leading={leading}
        machineId={machine.id}
        machines={machines}
        sessionId={watch.session.sessionId}
        stop={
          owner ? (
            <WorkStopButton hostClient={hostClient} owner={owner} runId={watch.session.runId} />
          ) : undefined
        }
        trailing={trailing}
        visible={visible}
      />
      <div className="task-app-watch">
        <p>{`${who} is using ${app.displayName} on ${machine.name}. You are watching it.`}</p>
        {apps.length > 1 ? (
          <ul aria-label="Apps it is using" className="task-app-watch__apps">
            {apps.map((candidate, index) => (
              <li key={keys[index]}>
                <button
                  aria-pressed={keys[index] === appKey}
                  className="btn btn--small"
                  onClick={() =>
                    setPicked({ sessionId: watch.session.sessionId, appKey: keys[index]! })
                  }
                  type="button"
                >
                  {candidate.displayName}
                </button>
              </li>
            ))}
          </ul>
        ) : null}
        {takeOver ? (
          <button className="btn btn--small" onClick={() => onTakeOver(takeOver)} type="button">
            {`Use ${app.displayName} yourself`}
          </button>
        ) : null}
      </div>
    </section>
  );
}
