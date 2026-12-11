import { useIsFocused, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { useClientConnectionEverReady } from "@opensteer/client/react";
import { normalizeThreadFolder } from "@opensteer/core";
import { useCallback, useLayoutEffect, useMemo, useRef, type ReactNode } from "react";
import type { ScrollViewInstance } from "react-native";
import { searchHeaderOptions } from "../navigation-header.js";
import { enterTopLevel } from "../top-level.js";
import { useTabDockScroll } from "../shell/tab-dock-room.js";
import { dismissKeyboard } from "../ui/composer-editor.js";
import { Gated } from "../ui/connection-gate.js";
import { ConnectionTitle } from "../ui/connection-title.js";
import { useMobileSelector, useSavedSurface } from "../ui/mobile-client-context.js";
import { useContentInsets } from "../ui/pane.js";
import { Screen } from "../ui/screen.js";

import { useVerticalBar } from "../ui/vertical-bar.js";
import { DeploymentGate, useAttachedHostOf } from "./deployment-gate.js";
import { HeldNewTaskPane, NewTaskPane, type HomeRoot } from "./new-task.js";
import { useNotificationsIntro } from "./notifications-intro.js";
import { useAiSetup } from "./setup-ai.js";
import type { HostClient } from "@opensteer/client/host";
import type { MobileClientState } from "../client/mobile-client.js";
import { usePhoneSetup } from "../phone-setup/use-phone-setup.js";

export type HomeScreenProps = StaticScreenProps<{
  readonly deploymentId: string;
  readonly compose?: boolean | undefined;
  readonly folder?: string | undefined;
}>;

/**
 * Home: a new task, always, one of the Home's two roots. What the reader's
 * agent should do next, ways to begin, and the composer with the AI that runs
 * the task; empty, its circle starts Voice; a task once sent opens in front of
 * it, so Back returns here. The reader's tasks — open ones, anything asking
 * them first, then Done and Scheduled — are in the sidebar, which the Menu or a
 * swipe from anywhere on Home opens. It is the root of every computer's stack
 * and stays mounted, with its draft, under every place.
 *
 * Until the computer has answered once, or a saved view of it is on this
 * phone, a task can't start and there is nothing to show: the gate explains,
 * as it does on the web. Over a saved view the composer stays, under the pill.
 *
 * Its bar leads with the Menu and ends with Search; while the Home is still
 * trying to reach the computer, the bar says so where a title would stand
 * (`ConnectionTitle`), rather than a capsule floating over the stage.
 * Beside iOS's vertical bar, where UIKit stands the Menu in that bar, Home has
 * no row at all, as a page has none there (`page-header.tsx`), and the row's
 * height goes back to the question. Elsewhere the bar keeps its opaque row for
 * the Menu, and the stack lays Home out below it: nothing here clears it again.
 */
/** Drawn as an element: the bar calls its title as a function, and the title has hooks. */
const connectionTitle = () => <ConnectionTitle />;

export function HomeScreen(props: HomeScreenProps): ReactNode {
  const { deploymentId, compose, folder: rawFolder } = props.route.params;
  const initialFolder = rawFolder ? normalizeThreadFolder(rawFolder) : null;
  const hasComposeParams = compose === true || initialFolder !== null;
  const navigation = useNavigation();
  const insets = useContentInsets();
  const noRow = useVerticalBar();
  useLayoutEffect(() => {
    navigation.setOptions({
      headerTransparent: noRow,
      // With no row there is nowhere in the bar to say it: the pill does.
      headerTitle: noRow ? "" : connectionTitle,
      // The Search the sidebar opens: a root beside Home, not a page over it.
      ...searchHeaderOptions(() => {
        enterTopLevel(navigation, { name: "TaskSearch", params: { deploymentId } });
      }),
    });
  }, [deploymentId, navigation, noRow]);
  // With no row, Home reaches the top of the screen and keeps clear of the status bar itself.
  const topInset = noRow ? insets.top : 0;
  const hostClient = useAttachedHostOf(deploymentId);
  const answered = useClientConnectionEverReady(hostClient?.connection ?? null);
  const view = useSavedSurface(deploymentId, "tasks");
  const focused = useIsFocused();
  // A saved view stands in for the first answer, also while it hands over to
  // the live list, and before this launch has reached the computer at all.
  const savedUserId = view.source === "saved" ? view.userId : null;
  const live = hostClient !== null && (answered || savedUserId !== null || view.source === "live");
  const selectHeldHome = useCallback(
    ({ rows, selection }: MobileClientState) => {
      if (live || savedUserId === null || selection.deploymentId !== deploymentId) return null;
      const row = rows.find((candidate) => candidate.deploymentId === deploymentId);
      return row?.signIn === null
        ? { name: row.name, userId: savedUserId, connection: selection.session?.connection ?? null }
        : null;
    },
    [deploymentId, live, savedUserId],
  );
  const held = useMobileSelector(
    selectHeldHome,
    (left, right) =>
      left === right ||
      (left?.name === right?.name &&
        left?.userId === right?.userId &&
        left?.connection === right?.connection),
  );
  const clearHomeParams = useCallback(
    (next: { readonly compose?: boolean | undefined; readonly folder?: string | undefined }) => {
      if (typeof navigation.setParams === "function") {
        (navigation.setParams as (params: Record<string, unknown>) => void)(next);
      }
    },
    [navigation],
  );
  const onStarted = useCallback(
    (threadId: string): boolean => {
      if (!navigation.isFocused()) return false;
      void dismissKeyboard();
      if (hasComposeParams) clearHomeParams({ compose: undefined, folder: undefined });
      // The new task is a root beside Home, as one chosen from the sidebar is, so it fades in
      // over the composer that sent it as the sent words settle in the same place.
      return enterTopLevel(navigation, { name: "Thread", params: { deploymentId, threadId } });
    },
    [hasComposeParams, clearHomeParams, deploymentId, navigation],
  );
  // Pressing Home in the dock while here goes back to the top of the question.
  const scroll = useRef<ScrollViewInstance>(null);
  useTabDockScroll("Home", () => scroll.current?.scrollTo({ animated: true, y: 0 }));
  const root = useMemo<HomeRoot>(() => ({ scrollRef: scroll }), []);
  const defaultHome = live ? (
    <NewTaskPane
      autoFocus={false}
      avoidKeyboard
      deploymentId={deploymentId}
      folder={initialFolder}
      hostClient={hostClient}
      key={deploymentId}
      onClearFolder={initialFolder ? () => clearHomeParams({ folder: undefined }) : undefined}
      onStarted={onStarted}
      root={root}
      savedUserId={savedUserId}
      topInset={topInset}
      voice
    />
  ) : null;
  return (
    <>
      {focused ? <HomeSetupPrompts deploymentId={deploymentId} hostClient={hostClient} /> : null}
      <Gated
        gate={
          live || held !== null ? null : (
            <DeploymentGate deploymentId={deploymentId} paddingTop={topInset} />
          )
        }
      >
        {live ? (
          <Screen edgeToEdge>{defaultHome}</Screen>
        ) : held !== null ? (
          <Screen edgeToEdge>
            <HeldNewTaskPane
              avoidKeyboard
              connection={held.connection}
              deploymentId={deploymentId}
              key={deploymentId}
              name={held.name}
              scrollRef={scroll}
              tabDock
              topInset={topInset}
              userId={held.userId}
              voice
            />
          </Screen>
        ) : null}
      </Gated>
    </>
  );
}

function HomeSetupPrompts(props: { deploymentId: string; hostClient: HostClient | null }): null {
  const { deploymentId, hostClient } = props;
  const setupDue = usePhoneSetup(hostClient, deploymentId);
  const aiSetupDue = useAiSetup(setupDue ? null : hostClient, deploymentId);
  useNotificationsIntro(setupDue || aiSetupDue ? null : hostClient);
  return null;
}
