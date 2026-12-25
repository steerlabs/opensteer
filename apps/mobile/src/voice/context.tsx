import { WorkspaceSidebarContext, type WorkspaceSidebar } from "./workspace-sidebar.js";
import { authorizeAiSharing, useAiSharing } from "../ui/ai-sharing.js";
import { AppScreen } from "@opensteer/client/screen";
import { VoiceController } from "@opensteer/client/voice";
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
import { softKeyboardUp } from "../ui/keyboard.js";
import { useMobileClient, useSelectedHostClient } from "../ui/mobile-client-context.js";

/**
 * This phone's screen as agents see and use it, and its one voice controller, for the attached
 * Host: a new Host ends the call. Starting voice ends dictation, keeping its words, so only one
 * thing holds the microphone; leaving the foreground ends the call.
 */
export function VoiceProvider({ children }: { readonly children: ReactNode }): ReactNode {
  const client = useMobileClient();
  const aiSharing = useAiSharing();
  const hostClient = useSelectedHostClient();
  const dictation = useDictation();
  const [controller, setController] = useState<VoiceController | null>(null);
  const [items] = useState(() => new Map<string, WorkspaceList>());
  const [screen, setScreen] = useState<AppScreen | null>(null);
  const current = useRef<AppScreen | null>(null);
  const sidebar = useRef<WorkspaceSidebar | null>(null);
  const registerSidebar = useCallback((panel: WorkspaceSidebar) => {
    sidebar.current = panel;
    current.current?.refresh();
    return () => {
      if (sidebar.current !== panel) return;
      sidebar.current = null;
      current.current?.refresh();
    };
  }, []);
  const publish = useCallback(
    (key: string, list: WorkspaceList | null) => {
      if (list) items.set(key, list);
      else if (!items.delete(key)) return;
      current.current?.refresh();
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
            typing: softKeyboardUp() && created.getSnapshot().phase === "idle",
          }
        : null;
    };
    const opened = new AppScreen(
      {
        currentView: () => workspaceView(workspace()),
        navigate: (target) => navigateWorkspace(workspace(), target),
      },
      hostClient,
    );
    const created = new VoiceController({
      hostClient,
      screen: opened,
      authorize: (account) => authorizeAiSharing(aiSharing, hostClient, account),
      media: voiceMediaPort,
      createId: randomUUID,
      onStart: async () => {
        const owner = dictation.getSnapshot().owner;
        if (owner) await dictation.stop(owner);
      },
    });
    const unsubscribeNavigation = navigationRef.addListener("state", () => opened.refresh());
    current.current = opened;
    setScreen(opened);
    setController(created);
    return () => {
      current.current = null;
      unsubscribeNavigation();
      created.dispose();
      opened.dispose();
      setScreen(null);
      setController(null);
    };
  }, [aiSharing, client, dictation, hostClient, items]);
  return (
    <VoiceContext value={controller}>
      {controller && screen ? <CallLifecycle controller={controller} screen={screen} /> : null}
      <WorkspaceSidebarContext value={registerSidebar}>
        <WorkspaceItems value={publish}>{children}</WorkspaceItems>
      </WorkspaceSidebarContext>
    </VoiceContext>
  );
}

function CallLifecycle({
  controller,
  screen,
}: {
  readonly controller: VoiceController;
  readonly screen: AppScreen;
}): null {
  const client = useMobileClient();
  const active = useVoiceOn();
  useVoiceBackgroundStop(controller, screen);
  useEffect(() => {
    return active ? client.drafts.subscribe(() => screen.refresh()) : undefined;
  }, [active, client, screen]);
  return null;
}
