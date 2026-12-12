import { WorkspaceSidebarContext, type WorkspaceSidebar } from "./workspace-sidebar.js";
import { authorizeAiSharing, useAiSharing } from "../ui/ai-sharing.js";
import { conversationRoute, show, type ShowTarget } from "./navigation.js";
import { VoiceController, type VoiceTarget } from "@opensteer/client/voice";
import { handlePersonShow } from "@opensteer/client/host";
import { VoiceContext, useVoiceOn } from "@opensteer/client/react";
import { AppState } from "react-native";
import { randomUUID } from "expo-crypto";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { navigateWorkspace, workspaceView, type MobileWorkspace } from "./workspace.js";
import { WorkspaceItems, type WorkspaceList } from "./workspace-items.js";
import { useDictation } from "../dictation/context.js";
import { navigationRef } from "../navigation-ref.js";
import { useVoiceBackgroundStop } from "../platform/use-voice-background-stop.js";
import { voiceMediaPort } from "../platform/voice.js";
import { useMobileClient, useSelectedHostClient } from "../ui/mobile-client-context.js";

type RouteParams = { deploymentId?: string; threadId?: string; tabId?: string } | undefined;

/**
 * The runtime's one voice controller for the attached Host: a new Host ends
 * the call. Starting voice ends dictation, keeping its words, so only one
 * thing holds the microphone; leaving the foreground ends the call. A Run's
 * `host.show` changes the screen here when it comes from the conversation on
 * screen or beneath a place on it, or from the voice call this phone holds.
 */
export function VoiceProvider({ children }: { readonly children: ReactNode }): ReactNode {
  const client = useMobileClient();
  const aiSharing = useAiSharing();
  const hostClient = useSelectedHostClient();
  const dictation = useDictation();
  const [controller, setController] = useState<VoiceController | null>(null);
  const [items] = useState(() => new Map<string, WorkspaceList>());
  const current = useRef<VoiceController | null>(null);
  const sidebar = useRef<WorkspaceSidebar | null>(null);
  const registerSidebar = useCallback((panel: WorkspaceSidebar) => {
    sidebar.current = panel;
    current.current?.refreshContext();
    return () => {
      if (sidebar.current !== panel) return;
      sidebar.current = null;
      current.current?.refreshContext();
    };
  }, []);
  const publish = useCallback(
    (key: string, list: WorkspaceList | null) => {
      const previous = items.get(key);
      if (!list || (!list.ids.length && !list.threadId)) {
        if (!items.delete(key)) return;
      } else {
        if (
          previous &&
          previous.threadId === list.threadId &&
          previous.ids.length === list.ids.length &&
          previous.ids.every((id, index) => id === list.ids[index])
        )
          return;
        items.set(key, list);
      }
      current.current?.refreshContext();
    },
    [items],
  );
  useEffect(() => {
    if (!hostClient) return;
    const workspace = (): MobileWorkspace | null => {
      const { deploymentId, user, voiceThreadId, personalSettings } = hostClient.getSnapshot();
      const { selection } = client.getSnapshot();
      if (
        !deploymentId ||
        !user ||
        selection.hostClient !== hostClient ||
        selection.deploymentId !== deploymentId ||
        AppState.currentState !== "active" ||
        !navigationRef.isReady()
      )
        return null;
      const state = navigationRef.getRootState();
      return state
        ? {
            deploymentId,
            userId: user.id,
            drafts: client.drafts,
            items,
            state,
            voiceThreadId,
            personalSettings,
            sidebar: sidebar.current?.hostClient === hostClient ? sidebar.current : null,
          }
        : null;
    };
    const created = new VoiceController({
      hostClient,
      authorize: (account) => authorizeAiSharing(aiSharing, hostClient, account),
      media: voiceMediaPort,
      createId: randomUUID,
      currentView: () => workspaceView(workspace()),
      navigate: (target) => navigateWorkspace(workspace(), target),
      onStart: async () => {
        const owner = dictation.getSnapshot().owner;
        if (owner) await dictation.stop(owner);
      },
    });
    const unsubscribeShow = hostClient.subscribePersonShow((message) => {
      const route = conversationRoute();
      const params = route?.params as RouteParams;
      const snapshot = hostClient.getSnapshot();
      // A screen without this Deployment's id, such as Settings, shows none of its conversations.
      const here = params?.deploymentId === snapshot.deploymentId;
      const shown = handlePersonShow(
        snapshot,
        message,
        {
          foreground: AppState.currentState === "active",
          call: created.call(),
          threadId: here && route?.name === "Thread" ? (params?.threadId ?? null) : null,
        },
        (target) => {
          return show(client.getSnapshot().selection.deploymentId, showTarget(target));
        },
      );
      if (shown) created.showed(message);
    });
    const unsubscribeNavigation = navigationRef.addListener("state", () =>
      created.refreshContext(),
    );
    current.current = created;
    setController(created);
    return () => {
      current.current = null;
      unsubscribeShow();
      unsubscribeNavigation();
      created.dispose();
      setController(null);
    };
  }, [aiSharing, client, dictation, hostClient, items]);
  return (
    <VoiceContext value={controller}>
      {controller ? <CallLifecycle controller={controller} /> : null}
      <WorkspaceSidebarContext value={registerSidebar}>
        <WorkspaceItems value={publish}>{children}</WorkspaceItems>
      </WorkspaceSidebarContext>
    </VoiceContext>
  );
}

function CallLifecycle({ controller }: { readonly controller: VoiceController }): null {
  const client = useMobileClient();
  const active = useVoiceOn();
  useVoiceBackgroundStop(controller);
  useEffect(() => {
    return active ? client.drafts.subscribe(() => controller.refreshContext()) : undefined;
  }, [active, client, controller]);
  return null;
}

/** Where a show goes on this phone: `handlePersonShow` passes only a listed tab, never a closed one. */
function showTarget(target: VoiceTarget): ShowTarget {
  return target.kind === "thread" ? target : { kind: "tab", tabId: target.destination.tabId };
}
