import { classifyClientFailure, isMissingClientResource } from "@opensteer/client/connections";
import type { HostClient } from "@opensteer/client/host";
import {
  refTarget,
  tabReferenceState,
  type FileOpenInput,
  type PersonalReferenceNavigationPorts,
} from "@opensteer/client/references";
import { classifyHref, type ThreadId } from "@opensteer/core";
import { openReferenceDestination } from "./open-reference.js";
import { useNavigation } from "@react-navigation/native";
import * as Haptics from "expo-haptics";
import { useEffect, useMemo, useRef, type ReactNode } from "react";
import { Alert } from "react-native";
import type { MobileClient } from "../client/mobile-client.js";
import { useMobileClient } from "../ui/mobile-client-context.js";
import { ReferenceNavigationContext, type ReferenceNavigation } from "./reference-context.js";

/** An open that a newer open, or another Deployment's selection, made moot. */
class Superseded extends Error {
  override readonly name = "AbortError";
}

/**
 * The attached Host of exactly this Deployment, opening it when it is not the
 * one attached. A selection that moves while it opens cancels this open rather
 * than letting another Deployment answer for these words.
 */
async function attachedHost(
  mobile: Pick<MobileClient, "getSnapshot" | "openDeployment" | "subscribe">,
  deploymentId: string,
  signal: AbortSignal,
): Promise<HostClient> {
  const held = mobile.getSnapshot().selection;
  if (held.deploymentId === deploymentId && held.hostClient !== null) return held.hostClient;
  await mobile.openDeployment(deploymentId);
  return currentHost(mobile, deploymentId, signal);
}

function currentHost(
  mobile: Pick<MobileClient, "getSnapshot">,
  deploymentId: string,
  signal: AbortSignal,
): HostClient {
  const selection = mobile.getSnapshot().selection;
  if (signal.aborted || selection.deploymentId !== deploymentId || selection.hostClient === null)
    throw new Superseded("Another Deployment was opened");
  return selection.hostClient;
}

/**
 * An open that failed for its own reasons. One the connection stopped says
 * nothing here: the connection indicator is the one place that speaks of it.
 */
function cannotOpen(error?: unknown): void {
  const kind = classifyClientFailure(error).kind;
  if (kind === "transport" || kind === "service" || kind === "session" || kind === "cancelled")
    return;
  Alert.alert("Couldn't open this", "Try again.");
}

/**
 * The words of one personal Deployment: its tasks, Runs, Requests, automations,
 * computers, attachments and files, each opened on that Deployment's screens.
 */
export function PersonalReferenceProvider(props: {
  readonly children: ReactNode;
  readonly client: HostClient | null;
  readonly deploymentId: string;
  readonly threadId: string | null;
}): ReactNode {
  const { client, deploymentId } = props;
  const threadId = (props.threadId as ThreadId | null) ?? null;
  const navigation = useNavigation();
  const mobile = useMobileClient();
  const current = useRef<AbortController | null>(null);
  useEffect(() => () => current.current?.abort(), [client, deploymentId]);
  const value = useMemo((): ReferenceNavigation | null => {
    if (client === null) return null;
    const ports: PersonalReferenceNavigationPorts = {
      openReference: async (destination) => {
        openReferenceDestination(navigation, deploymentId, threadId, destination);
      },
      openFile: async (input: FileOpenInput) => {
        navigation.navigate("FileViewer", { deploymentId, threadId, ...input });
      },
    };
    const open = async (href: string, runId?: import("@opensteer/core").RunId): Promise<void> => {
      const link = classifyHref(href);
      if (link.kind !== "reference" && link.kind !== "file") return;
      // A newer tap replaces one still on its way.
      current.current?.abort();
      const controller = new AbortController();
      current.current = controller;
      const release = mobile.subscribe(() => {
        const selection = mobile.getSnapshot().selection.deploymentId;
        if (selection !== null && selection !== deploymentId) controller.abort();
      });
      let host: HostClient | null = null;
      try {
        void Haptics.selectionAsync();
        host = await attachedHost(mobile, deploymentId, controller.signal);
        if (link.kind === "file") {
          const { path, ...position } = link.file;
          return await ports.openFile({
            source: { kind: "path", path, ...(runId ? { runId } : {}) },
            ...position,
          });
        }
        // A tab opens only while it is in the list; a closed one is never reopened by a link.
        const { reference } = link;
        if (reference.kind === "tab") {
          if (tabReferenceState(host.getSnapshot().tabs, reference.id).state === "available")
            await ports.openReference({ kind: "tab", tabId: reference.id });
          return;
        }
        // Held or recently confirmed answers open at once; anything else is asked for now.
        const answer = await host.references.resolve(reference.id);
        currentHost(mobile, deploymentId, controller.signal);
        // Unavailable is drawn by the chip itself, from the same store.
        if (answer.status === "available") await ports.openReference(refTarget(answer));
      } catch (error) {
        if (error instanceof Superseded || controller.signal.aborted) return;
        // A stale positive the Host now refuses becomes the same unavailable chip.
        if (
          link.kind === "reference" &&
          host !== null &&
          isMissingClientResource(classifyClientFailure(error))
        )
          host.references.unavailable(link.reference.id);
        else cannotOpen(error);
      } finally {
        release();
        if (current.current === controller) current.current = null;
      }
    };
    return {
      context: { kind: "personal", client, deploymentId, threadId },
      ports,
      open,
    };
  }, [client, deploymentId, mobile, navigation, threadId]);
  return (
    <ReferenceNavigationContext.Provider value={value}>
      {props.children}
    </ReferenceNavigationContext.Provider>
  );
}
