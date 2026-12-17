import type { HostClient } from "@opensteer/client/host";
import { useClientConnectionEverReady } from "@opensteer/client/react";
import { normalizeThreadFolder } from "@opensteer/core";
import {
  useIsFocused,
  useNavigation,
  useNavigationState,
  useRoute,
  type StaticScreenProps,
} from "@react-navigation/native";
import type { NativeStackNavigationOptions } from "@react-navigation/native-stack";
import {
  memo,
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
} from "react";
import type { ScrollViewInstance } from "react-native";
import type { MobileClientState } from "../client/mobile-client.js";
import { searchHeaderOptions } from "../navigation-header.js";
import { usePhoneSetup } from "../phone-setup/use-phone-setup.js";
import { createHomePlacesNavigator } from "../shell/home-places.js";
import { useTabDockScroll } from "../shell/tab-dock-room.js";
import { enterTopLevel, homePlace, type HomePlace, type StackView } from "../top-level.js";
import { color } from "../theme.js";
import { dismissKeyboard } from "../ui/composer-editor.js";
import { Gated } from "../ui/connection-gate.js";
import { ConnectionTitle } from "../ui/connection-title.js";
import { useMobileSelector, useSavedSurface } from "../ui/mobile-client-context.js";
import { useContentInsets } from "../ui/pane.js";
import { Screen } from "../ui/screen.js";
import { useVerticalBar } from "../ui/vertical-bar.js";
import { DeploymentGate, useAttachedHostOf } from "./deployment-gate.js";
import { NewTaskPane, type HomeRoot } from "./new-task.js";
import { useNotificationsIntro } from "./notifications-intro.js";
import { useAiSetup } from "./setup-ai.js";
import { TabsPlace } from "./tabs.js";

export type HomeScreenProps = StaticScreenProps<{
  readonly deploymentId: string;
  readonly compose?: boolean | undefined;
  readonly folder?: string | undefined;
  readonly groupId?: string | undefined;
}>;

const Places = createHomePlacesNavigator<{ NewTask: undefined; Tabs: undefined }>();

/**
 * Home, the root of every computer's stack, mounted under every place: its two places, a new task
 * and Tabs, which the tab dock switches between (`top-level.ts`). Both are kept once shown
 * (`HomePlacesNavigator`), so the draft and the grid stay as they were left under every screen
 * opened over either.
 *
 * Its one bar shows the place in front. Both lead with the Menu; the new task's ends with Search,
 * and while the Home is still trying to reach the computer it says so where a title would stand
 * (`ConnectionTitle`), rather than a capsule floating over the stage; Tabs' is titled Tabs.
 * Beside iOS's vertical bar, where UIKit stands the Menu in that bar, Home has no row at all, as a
 * page has none there (`page-header.tsx`), and each place keeps clear of the status bar itself.
 * Elsewhere the bar keeps its opaque row, and the stack lays Home out below it: nothing in either
 * place clears it again. Both places have the same bar either way, so a switch moves nothing.
 */
export function HomeScreen(props: HomeScreenProps): ReactNode {
  const { deploymentId, compose, groupId, folder: rawFolder } = props.route.params;
  const navigation = useNavigation();
  const noRow = useVerticalBar();
  const [tabHeader, setTabHeader] = useState<NativeStackNavigationOptions | null>(null);
  // Read from the stack's own state, as the dock and the sidebar read it: a switch changes only
  // Home's nested state, which redraws no screen by itself.
  const { key } = useRoute();
  const place = useNavigationState((state) => placeOf(state as StackView, key));
  useLayoutEffect(() => {
    navigation.setOptions({
      ...homeBar(place, noRow, () => {
        // The Search the sidebar opens: a root beside Home, not a page over it.
        enterTopLevel(navigation, { name: "TaskSearch", params: { deploymentId } });
      }),
      ...(place === "Tabs" && !noRow ? tabHeader : null),
    });
  }, [deploymentId, navigation, noRow, place, tabHeader]);
  const folder = rawFolder ? normalizeThreadFolder(rawFolder) : null;
  const composing = compose === true || folder !== null;
  const setHomeParams = useCallback(
    (next: {
      readonly groupId?: string | undefined;
      readonly compose?: boolean | undefined;
      readonly folder?: string | undefined;
    }) => {
      if (typeof navigation.setParams === "function") {
        (navigation.setParams as (params: Record<string, unknown>) => void)(next);
      }
    },
    [navigation],
  );
  const onClearGroup = useCallback(() => setHomeParams({ groupId: undefined }), [setHomeParams]);
  const onClearFolder = useMemo(
    () => (folder === null ? undefined : () => setHomeParams({ folder: undefined })),
    [folder, setHomeParams],
  );
  const onStarted = useCallback(
    (threadId: string): boolean => {
      if (composing) setHomeParams({ compose: undefined, folder: undefined });
      // The new task is a root beside Home, as one chosen from the sidebar is, so it fades in
      // over the composer that sent it as the sent words settle in the same place.
      return enterTopLevel(navigation, { name: "Thread", params: { deploymentId, threadId } });
    },
    [composing, deploymentId, navigation, setHomeParams],
  );
  return (
    <Places.Navigator>
      <Places.Screen name="NewTask">
        {() => (
          <NewTaskPlace
            deploymentId={deploymentId}
            folder={folder}
            groupId={groupId}
            onClearGroup={onClearGroup}
            onClearFolder={onClearFolder}
            onStarted={onStarted}
          />
        )}
      </Places.Screen>
      <Places.Screen name="Tabs">
        {() => (
          <TabsPlace
            deploymentId={deploymentId}
            onHeaderChange={noRow ? undefined : setTabHeader}
          />
        )}
      </Places.Screen>
    </Places.Navigator>
  );
}

/** The place the Home route `key` shows; the new task until its navigator has state. */
function placeOf(state: StackView, key: string): HomePlace {
  const home = state.routes.find((route) => route.key === key);
  return home === undefined ? "NewTask" : homePlace(home);
}

/** Drawn as an element: the bar calls its title as a function, and the title has hooks. */
const connectionTitle = () => <ConnectionTitle />;

/**
 * The bar over Home for the place in front, every option either place sets named by both, so
 * the one in front never keeps the other's. `noRow` is beside iOS's vertical bar.
 */
function homeBar(
  place: HomePlace,
  noRow: boolean,
  onSearch: () => void,
): NativeStackNavigationOptions {
  // headerTransparent alone still paints the stack's background over the first part
  // of the pane on iOS while the controls are in the vertical bar.
  const headerStyle = { backgroundColor: noRow ? "transparent" : color.background };
  if (place === "Tabs")
    return {
      headerStyle,
      headerRight: () => null,
      headerTitle: noRow ? "" : "Tabs",
      headerTransparent: noRow,
      title: "Tabs",
      unstable_headerRightItems: () => [],
    };
  return {
    headerStyle,
    // With no row there is nowhere in the bar to say it: the pill does.
    headerTitle: noRow ? "" : connectionTitle,
    headerTransparent: noRow,
    title: "New task",
    ...searchHeaderOptions(onSearch),
  };
}

/**
 * A new task, always: what the reader's agent should do next, ways to begin, and the composer
 * with the AI that runs the task; empty, its circle starts Voice; a task once sent opens in front
 * of it, so Back returns here. The reader's tasks — open ones, anything asking them first, then
 * Done and Scheduled — are in the sidebar, which the Menu or a swipe from anywhere on Home opens.
 *
 * Until the computer has answered once, or a saved view of it is on this phone, a task can't
 * start and there is nothing to show: the gate explains, as it does on the web. Over a saved view
 * the composer stays, under the pill.
 */
const NewTaskPlace = memo(function NewTaskPlace(props: {
  readonly deploymentId: string;
  readonly folder: string | null;
  readonly groupId: string | undefined;
  readonly onClearGroup: () => void;
  readonly onClearFolder: (() => void) | undefined;
  /** Opens the task just sent, and says whether it did. */
  readonly onStarted: (threadId: string) => boolean;
}): ReactNode {
  const { deploymentId, folder } = props;
  // This place's own: focused only while the new task is in front, with nothing over Home.
  const navigation = useNavigation();
  const insets = useContentInsets();
  const noRow = useVerticalBar();
  // With no row, Home reaches the top of the screen and keeps clear of the status bar itself.
  const topInset = noRow ? insets.top : 0;
  const hostClient = useAttachedHostOf(deploymentId);
  const answered = useClientConnectionEverReady(hostClient?.connection ?? null);
  const view = useSavedSurface(deploymentId, "tasks");
  // A saved view stands in for the first answer, also while it hands over to
  // the live list, and before this launch has reached the computer at all.
  const savedUserId = view.source === "saved" ? view.userId : null;
  const live = hostClient !== null && (answered || savedUserId !== null || view.source === "live");
  const selectHeldHome = useCallback(
    ({ rows, selection }: MobileClientState) => {
      if (live || savedUserId === null || selection.deploymentId !== deploymentId) return null;
      const row = rows.find((candidate) => candidate.deploymentId === deploymentId);
      return row?.signIn === null ? { connection: selection.session?.connection ?? null } : null;
    },
    [deploymentId, live, savedUserId],
  );
  const held = useMobileSelector(
    selectHeldHome,
    (left, right) =>
      left === right || (left !== null && right !== null && left.connection === right.connection),
  );
  const { onStarted: open } = props;
  const onStarted = useCallback(
    (threadId: string): boolean => {
      // Sent from here, but answered once the person may have moved on: only a new task still
      // in front opens what it started.
      if (!navigation.isFocused()) return false;
      void dismissKeyboard();
      return open(threadId);
    },
    [navigation, open],
  );
  // Pressing Home in the dock while here goes back to the top of the question.
  const scroll = useRef<ScrollViewInstance>(null);
  useTabDockScroll("NewTask", () => scroll.current?.scrollTo({ animated: true, y: 0 }));
  const root = useMemo<HomeRoot>(() => ({ scrollRef: scroll }), []);
  return (
    <Gated
      gate={
        live || held !== null ? null : (
          <DeploymentGate deploymentId={deploymentId} paddingTop={topInset} />
        )
      }
    >
      <HomeContent
        autoFocus={false}
        avoidKeyboard
        deploymentId={deploymentId}
        folder={folder}
        hostClient={hostClient}
        key={deploymentId}
        onClearFolder={props.onClearFolder}
        groupId={props.groupId}
        onClearGroup={props.onClearGroup}
        onStarted={onStarted}
        root={root}
        savedConnection={held?.connection}
        savedUserId={savedUserId}
        topInset={topInset}
        voice
      />
    </Gated>
  );
});

// The first touch changes only the setup prompts, not the editor.
const HomeComposer = memo(NewTaskPane);

/** A late setup sheet must wait for the next visit once someone starts using Home. */
function HomeContent(props: ComponentProps<typeof NewTaskPane>): ReactNode {
  const focused = useIsFocused();
  const [interacted, setInteracted] = useState(false);
  // Removing the touch listener lets Fabric flatten the screen's children again.
  // Reparenting the native editor on its first touch clears Android focus.
  const startInteraction = useCallback(() => setInteracted(true), []);
  useLayoutEffect(() => {
    if (!focused) setInteracted(false);
  }, [focused]);
  const idle = focused && !interacted;
  return (
    <Screen edgeToEdge onInteractionStart={startInteraction}>
      {idle && props.hostClient !== null ? (
        <HomeSetupPrompts deploymentId={props.deploymentId} hostClient={props.hostClient} />
      ) : null}
      <HomeComposer {...props} onEditorFocus={startInteraction} />
    </Screen>
  );
}

function HomeSetupPrompts(props: { deploymentId: string; hostClient: HostClient }): null {
  const { deploymentId, hostClient } = props;
  const setupDue = usePhoneSetup(hostClient, deploymentId);
  const aiSetupDue = useAiSetup(setupDue ? null : hostClient, deploymentId);
  useNotificationsIntro(setupDue || aiSetupDue ? null : hostClient);
  return null;
}
