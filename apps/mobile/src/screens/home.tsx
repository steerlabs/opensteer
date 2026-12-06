import {
  StackActions,
  useIsFocused,
  useNavigation,
  type StaticScreenProps,
} from "@react-navigation/native";
import { useClientConnectionEverReady, useUiSurfaces } from "@opensteer/client/react";
import { normalizeThreadFolder } from "@opensteer/core";
import { lazy, Suspense, useCallback, useLayoutEffect, type ReactNode } from "react";
import { dismissKeyboard } from "../ui/composer-editor.js";
import { Gated } from "../ui/connection-gate.js";
import { ConnectionTitle } from "../ui/connection-title.js";
import { useHostValue, useMobileSelector, useSavedSurface } from "../ui/mobile-client-context.js";
import { useContentInsets } from "../ui/pane.js";
import { Screen } from "../ui/screen.js";

const HomeSurfacePane = lazy(() => import("./home-surface.js"));
import { useVerticalBar } from "../ui/vertical-bar.js";
import { DeploymentGate, useAttachedHostOf } from "./deployment-gate.js";
import { NeedsYouCard, needsYouShown } from "./needs-you.js";
import { HeldNewTaskPane, NewTaskPane } from "./new-task.js";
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
 * Home: what the reader's agent should do next, and what is waiting on the
 * reader already. Today's composer, with the AI that runs the task; empty, its
 * circle starts Voice. Above what to ask, a card names the first request
 * waiting on them and how many more. A task once started becomes the place, in
 * front of Home. The live tasks are in the sidebar; the rest are in Done. It
 * is the root of every computer's stack and stays mounted under every place.
 *
 * Until the computer has answered once, or a saved view of it is on this
 * phone, a task can't start and there is nothing to show: the gate explains,
 * as it does on the web. Over a saved view the composer stays, under the pill.
 *
 * Its bar carries no title: the question below already says what this is.
 * While the Home is still trying to reach the computer, the bar says so where a
 * title would stand (`ConnectionTitle`), rather than a
 * capsule floating over the question.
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
  const bypassHomeSurface = compose === true || initialFolder !== null;
  const navigation = useNavigation();
  const insets = useContentInsets();
  const noRow = useVerticalBar();
  useLayoutEffect(() => {
    navigation.setOptions({
      headerTransparent: noRow,
      // With no row there is nowhere in the bar to say it: the pill does.
      headerTitle: noRow ? "" : connectionTitle,
    });
  }, [navigation, noRow]);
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
      if (bypassHomeSurface) clearHomeParams({ compose: undefined, folder: undefined });
      navigation.dispatch(StackActions.push("Thread", { deploymentId, threadId }));
      return true;
    },
    [bypassHomeSurface, clearHomeParams, deploymentId, navigation],
  );
  // Drawn only while a request waits: the stage and the dock make room for it then.
  const waiting =
    useHostValue(hostClient, needsYouShown, false) && hostClient !== null ? (
      <NeedsYouCard client={hostClient} deploymentId={deploymentId} />
    ) : null;
  const surfaces = useUiSurfaces(live ? hostClient : null, live);
  const homeBinding = surfaces.surfaces.find((binding) => binding.slot === "home");
  const defaultHome = live ? (
    <NewTaskPane
      autoFocus={false}
      avoidKeyboard
      deploymentId={deploymentId}
      folder={initialFolder}
      hostClient={hostClient}
      key={deploymentId}
      onBackToHome={
        homeBinding && bypassHomeSurface
          ? () => clearHomeParams({ compose: undefined, folder: undefined })
          : undefined
      }
      onClearFolder={initialFolder ? () => clearHomeParams({ folder: undefined }) : undefined}
      onStarted={onStarted}
      savedUserId={savedUserId}
      topInset={topInset}
      voice
      waiting={waiting}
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
          <Screen edgeToEdge>
            {!bypassHomeSurface && homeBinding && hostClient ? (
              <Suspense fallback={null}>
                <HomeSurfacePane
                  binding={homeBinding}
                  deploymentId={deploymentId}
                  fallback={defaultHome}
                  hostClient={hostClient}
                  onReset={() => void surfaces.reset("home")}
                  resetPending={surfaces.pendingSlot === "home"}
                  topInset={topInset}
                />
              </Suspense>
            ) : (
              defaultHome
            )}
          </Screen>
        ) : held !== null ? (
          <Screen edgeToEdge>
            <HeldNewTaskPane
              avoidKeyboard
              connection={held.connection}
              deploymentId={deploymentId}
              key={deploymentId}
              name={held.name}
              topInset={topInset}
              userId={held.userId}
              voice
              waiting={waiting}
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
