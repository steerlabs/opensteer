import { personalRouteInvalid } from "../side-memory-validity.js";
import { sideMemory } from "../side-memory.js";
import { layoutRoute, presentedFrom } from "../navigation-presentations.js";
import { StackActions, type NavigationAction } from "@react-navigation/native";
import { isRecord } from "@opensteer/shared/isRecord";
import {
  isTopLevel,
  openTopLevel,
  sidebarSwipes,
  type StackView,
  type TopLevelTarget,
} from "../top-level.js";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  AccessibilityInfo,
  BackHandler,
  I18nManager,
  StyleSheet,
  useWindowDimensions,
  type HostInstance,
  type LayoutChangeEvent,
} from "react-native";
import { dismissKeyboard } from "../ui/composer-editor.js";
import ReanimatedDrawerLayout, {
  DrawerKeyboardDismissMode,
  DrawerLockMode,
  DrawerPosition,
  DrawerState,
  DrawerType,
  type DrawerLayoutMethods,
} from "react-native-gesture-handler/ReanimatedDrawerLayout";
import Animated, { useSharedValue, type SharedValue } from "react-native-reanimated";
import {
  ReservedRegionsProvider,
  useReservedRegions,
  useReservedRegionsReady,
} from "react-native-reserved-regions";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useVerticalBar } from "../ui/vertical-bar.js";
import { paramsTabId } from "../browser/surface-route.js";
import {
  deriveShell,
  edgesAround,
  occlusionClearance,
  surfaceRegions,
  type SidebarArrangement,
  type Size,
} from "../layout.js";
import { color } from "../theme.js";
import { useHostUserId, useSelectedHostClient } from "../ui/mobile-client-context.js";
import { appear, exit } from "../ui/motion.js";
import { Pane } from "../ui/pane.js";
import { TabDockLayer, type TabDockDestination } from "../shell/tab-dock.js";
import { SidebarBackdrop, useSidebarStageStyle } from "./backdrop.js";
import type { ScrollMemory } from "../ui/retained-scroll.js";
import {
  SidebarControlContext,
  SidebarDockedContext,
  SidebarVisibleContext,
  sidebarDockedRef,
  sidebarRef,
  type SidebarControl,
} from "./sidebar-context.js";
import {
  SidebarPanel,
  type ShelfMemory,
  type SidebarActions,
  type SidebarDestination,
} from "./sidebar-panel.js";

/**
 * The sidebar around the app's one native stack.
 *
 * It is the stack's own `layout`, so it wraps the navigator in place: there is
 * still exactly one navigator and one `navigationRef`. The active side
 * resumes its route chain over the same mounted Home.
 * Native sheets present above it, because UIKit presents them from the stack
 * itself.
 *
 * Where the window has room, the sidebar docks as a column beside the stack,
 * so a task or a destination is always one press from another; there is
 * no hiding it. A page in front takes the sidebar's side instead, for itself
 * and its agent's Thread: never three panes. Elsewhere it is Gesture Handler's
 * Reanimated drawer, whose drag and settle run on the UI thread and honour the
 * system's Reduce Motion setting. The shell measures its own surface and the
 * regions the system reserves in it — a fold, a camera — and decides which.
 * Deciding never navigates and never moves the stack in the tree, so folding
 * and unfolding keep every screen, draft, scroll position and stream exactly
 * where it was.
 *
 * The drawer can be dragged open only from a root — Tasks or Tabs, which
 * carry the Menu and have no Back of their own — so it never competes with
 * a drill-in's swipe back or a sheet's gestures.
 *
 * The drawer is not a panel beside the screen: it comes in over the whole
 * window, every platform alike, and the screen beneath blurs and dims away
 * under it as it comes (`SidebarBackdrop`), following the finger. Its rows and
 * round controls stand on that backdrop with no panel edge of their own, so
 * closing it is its Close, a tap on its empty ground, the swipe back toward
 * the leading edge, Back on Android and the screen reader's escape.
 *
 * Over the stack's own pane it draws the tab dock between those two roots
 * (`TabDockLayer`), once, so the backdrop covers it and switching roots
 * fades one into the other beneath a dock that stays where it is. Docked as a
 * column, the sidebar's rows switch between them and there is no dock.
 */
/** The narrowest drawer worth opening: past a fold nearer than this it may cross it. */
const sidebarMinimumWidth = 260;

/**
 * The sidebar row each place over Home belongs to, or Home's own (Tasks) with
 * nothing over it: a tab opened alone is one of Tabs, and the Home's own page
 * is its footer row. A task is marked by its own row instead.
 */
const destinations: Readonly<Partial<Record<string, SidebarDestination>>> = {
  Deployment: "Deployment",
  Home: "Tasks",
  Tabs: "Tabs",
  WorkspaceBrowser: "Tabs",
};

interface ShellProps {
  readonly children: ReactNode;
  readonly navigation: { readonly dispatch: (action: NavigationAction) => void };
  readonly state: StackView;
}

export function SidebarShell(props: ShellProps): ReactNode {
  // The shell's surface is this provider's view: the one place window geometry
  // is measured for the shell, in the coordinates its regions arrive in.
  const [bounds, setBounds] = useState<Size>({ height: 0, width: 0 });
  const onLayout = useCallback((event: LayoutChangeEvent) => {
    const { height, width } = event.nativeEvent.layout;
    setBounds((current) =>
      current.height === height && current.width === width ? current : { height, width },
    );
  }, []);
  return (
    <ReservedRegionsProvider onLayout={onLayout} style={styles.fill}>
      <SidebarFrame bounds={bounds} navigation={props.navigation} state={props.state}>
        {props.children}
      </SidebarFrame>
    </ReservedRegionsProvider>
  );
}

function SidebarFrame(props: ShellProps & { readonly bounds: Size }): ReactNode {
  const drawer = useRef<DrawerLayoutMethods>(null);
  const regions = useReservedRegions();
  const ready = useReservedRegionsReady();
  const window = useWindowDimensions();
  // The shell surface's own safe area: a conversation is judged on the room it
  // has once the notch or bar at its edge is taken out.
  const insets = useSafeAreaInsets();
  const { fontScale } = window;
  const verticalBar = useVerticalBar();
  const rtl = I18nManager.isRTL;
  const [visible, setVisible] = useState(false);
  const visibleRef = useRef(false);
  const trigger = useRef<HostInstance | null>(null);
  const restoreFocus = useRef(false);
  const latest = useRef(props.state);
  useLayoutEffect(() => {
    latest.current = props.state;
  });

  const base = props.state.routes[0];
  const deploymentId =
    base?.name === "Home" &&
    isRecord(base.params) &&
    typeof base.params["deploymentId"] === "string"
      ? base.params["deploymentId"]
      : null;
  // The drawer and column share the list's place. A new Home starts at the top.
  const scrollMemory = useMemo<ScrollMemory>(() => ({ offset: 0 }), [deploymentId]);
  const shelfMemory = useMemo<ShelfMemory>(() => ({ list: null }), [deploymentId]);
  const focused = layoutRoute(props.state);
  // The sidebar marks the place the stack was opened into over Home, not
  // whatever is drilled into over it: a subagent opened from a task leaves that
  // task the one marked open, and a tab opened from Tabs leaves Tabs marked.
  const presented = presentedFrom(props.state);
  const opened = props.state.routes.slice(0, presented < 0 ? props.state.index + 1 : presented);
  const place = deploymentId === null ? undefined : (opened[1] ?? opened[0]);
  const destination = place === undefined ? null : (destinations[place.name] ?? null);
  const task = opened.slice(1).find((route) => route.name === "Thread");
  const taskParams = isRecord(task?.params) ? task.params : null;
  const selectedThreadId =
    typeof taskParams?.["threadId"] === "string" ? taskParams["threadId"] : null;
  // The screen in front, sheets included: Find over a task is not the task.
  const front = props.state.routes[props.state.index];
  const frontParams = isRecord(front?.params) ? front.params : null;
  const viewedThreadId =
    front?.name === "Thread" && typeof frontParams?.["threadId"] === "string"
      ? frontParams["threadId"]
      : null;
  const swipes = sidebarSwipes(focused, props.state);
  // The root in front, sheets aside, which the tab dock marks; on any other screen, none. The
  // dock itself is away while anything is presented over that root (`covered`), on every
  // platform: Android draws a sheet inside the stack's view, where a dock left in view would
  // stand over it and take its taps.
  const covered = presented >= 0;
  const root: TabDockDestination | null =
    deploymentId === null || focused === undefined || !isTopLevel(props.state, focused.key)
      ? null
      : focused.name === "Tabs"
        ? "Tabs"
        : "Tasks";
  // However it was reached, a page in front — a tab, app or phone its route
  // names — arranges itself and whoever is beside it around the folds it can
  // use, in the sidebar's room too.
  const page = focused?.name === "WorkspaceBrowser" && paramsTabId(focused.params) !== null;

  // The arrangement room last chose, held across renders so a width hovering
  // on the threshold does not flip it. A page borrows the sidebar's room
  // without changing that, so leaving it finds the sidebar as room left it.
  const previous = useRef<SidebarArrangement>({ mode: "drawer" });
  const shell = deriveShell({
    bounds: props.bounds,
    fontScale,
    insets,
    page,
    previous: previous.current,
    ready,
    regions,
    rtl,
  });
  useLayoutEffect(() => {
    if (!page) previous.current = shell.sidebar;
  });
  const column = shell.sidebar.mode === "column" ? shell.sidebar : null;
  const measured = props.bounds.width > 0 && props.bounds.height > 0;
  const contentEdges = edgesAround(props.bounds, shell.content, rtl);
  const sidebarEdges =
    shell.sidebarRect === null ? null : edgesAround(props.bounds, shell.sidebarRect, rtl);
  // The stack keeps to its own span: after the column, or alone on the larger
  // side of any fold it is not beside. Margins, not a new parent, so the stack
  // keeps its place in the tree.
  const contentPlace = measured
    ? {
        flex: 0,
        marginBottom: contentEdges.bottom,
        marginStart:
          contentEdges.start -
          (sidebarEdges === null ? 0 : sidebarEdges.start + (column?.width ?? 0)),
        marginTop: contentEdges.top,
        width: shell.content.width,
      }
    : styles.fill;
  const geometry = `${shell.sidebar.mode}:${shell.content.x},${shell.content.y},${shell.content.width},${shell.content.height}`;
  const docked = column !== null;
  const dockedRef = useRef(docked);
  dockedRef.current = docked;
  useLayoutEffect(() => {
    sidebarDockedRef.current = docked;
  }, [docked]);
  useEffect(
    () => () => {
      sidebarDockedRef.current = false;
    },
    [],
  );

  // The whole window, opened from the leading edge, unless a fold stands nearer than the far
  // side: then it stops at the fold rather than lying across it, unless that leaves no list.
  const surfaceWidth = measured ? props.bounds.width : window.width;
  const drawerWidth =
    measured && shell.leadingRoom >= sidebarMinimumWidth
      ? Math.min(surfaceWidth, shell.leadingRoom)
      : surfaceWidth;
  const drawerClearance = occlusionClearance(
    {
      height: props.bounds.height,
      width: drawerWidth,
      x: rtl ? props.bounds.width - drawerWidth : 0,
      y: 0,
    },
    surfaceRegions(props.bounds, regions).occlusions,
  );

  // A choice closes the drawer and the screen it changes closes it again; a
  // second close would restart the spring from rest, so the slide would stall.
  const closing = useRef(false);
  const close = useCallback(() => {
    if (!visibleRef.current || closing.current) return;
    closing.current = true;
    drawer.current?.closeDrawer();
  }, []);
  const open = useCallback((from?: HostInstance | null) => {
    // Docked, the sidebar is already beside the screen: the keyboard and the
    // draft's focus stay where they are.
    if (dockedRef.current) return;
    // The keyboard would otherwise stay up over the drawer. The draft is the
    // composer's and is untouched; only the field loses focus.
    void dismissKeyboard();
    trigger.current = from ?? null;
    restoreFocus.current = true;
    closing.current = false;
    drawer.current?.openDrawer();
  }, []);
  const control = useMemo<SidebarControl>(() => ({ close, open }), [close, open]);
  useEffect(() => {
    sidebarRef.current = control;
    return () => {
      if (sidebarRef.current === control) sidebarRef.current = null;
    };
  }, [control]);

  const onDrawerStateChanged = useCallback((state: DrawerState, willShow: boolean) => {
    if (state === DrawerState.IDLE || willShow) closing.current = false;
    // A drag reports `willShow` as false while it is still deciding, so any
    // movement counts as covering the screen until the drawer settles.
    const next = state === DrawerState.IDLE ? willShow : true;
    if (visibleRef.current === next) return;
    visibleRef.current = next;
    setVisible(next);
    // The drawer's own drag dismissal reaches only React Native's text inputs, not the composer's.
    if (next) {
      void dismissKeyboard();
      return;
    }
    const from = trigger.current;
    trigger.current = null;
    if (restoreFocus.current && from !== null)
      AccessibilityInfo.sendAccessibilityEvent(from, "focus");
  }, []);

  // Anything that changes what is underneath — a destination, a link, a sheet,
  // another Deployment, the Host attachment being released or replaced, or a
  // different person signed in to the same one — takes the drawer away with
  // it. Sign-out keeps the route, so the route alone would not say so. So does
  // the window docking the sidebar: the column replaces the drawer.
  const focusedKey = focused?.key ?? null;
  const hostClient = useSelectedHostClient();
  const readerId = useHostUserId(hostClient);
  useEffect(() => {
    if (hostClient === null) return;
    const reconcile = (): void => {
      const snapshot = hostClient.getSnapshot();
      const action = sideMemory.trim(latest.current, (route) =>
        personalRouteInvalid(route, snapshot),
      );
      if (action !== null) props.navigation.dispatch(action);
    };
    reconcile();
    return hostClient.subscribe(reconcile);
  }, [hostClient, props.navigation]);
  useEffect(() => {
    close();
  }, [close, deploymentId, docked, focusedKey, hostClient, readerId]);

  useEffect(() => {
    if (!visible) return;
    const subscription = BackHandler.addEventListener("hardwareBackPress", () => {
      close();
      return true;
    });
    return () => subscription.remove();
  }, [close, visible]);

  const leave = useCallback(() => {
    restoreFocus.current = false;
    close();
  }, [close]);

  const actions = useMemo<SidebarActions>(() => {
    const navigation = props.navigation;
    /** An explicit row replaces its own side over the mounted Home. */
    const go = (target: TopLevelTarget): void => {
      leave();
      const action = openTopLevel(latest.current, target);
      if (action !== null) navigation.dispatch(action);
    };
    const homeDeployment = (): string | null => {
      const home = latest.current.routes[0];
      return home !== undefined &&
        isRecord(home.params) &&
        typeof home.params["deploymentId"] === "string"
        ? home.params["deploymentId"]
        : null;
    };
    /** One of the Deployment's own screens, which name nothing but the Deployment. */
    const show = (name: "Deployment" | "DoneTasks" | "Home" | "Tabs" | "TaskSearch"): void => {
      const deployment = homeDeployment();
      if (deployment === null) return leave();
      go({ name, params: { deploymentId: deployment } });
    };
    const present = (action: NavigationAction): void => {
      leave();
      navigation.dispatch(action);
    };
    return {
      close,
      onDeployment: () => show("Deployment"),
      onHome: () => show("Home"),
      onOpenDone: () => show("DoneTasks"),
      onOpenQuietlyMoved: (targetDeploymentId) =>
        present(StackActions.push("QuietlyMoved", { deploymentId: targetDeploymentId })),
      onAgents: (targetDeploymentId) =>
        present(StackActions.push("Agents", { deploymentId: targetDeploymentId })),
      onOpenTask: (targetDeploymentId, threadId, requestId) =>
        go({
          name: "Thread",
          params: {
            deploymentId: targetDeploymentId,
            threadId,
            ...(requestId === undefined ? {} : { requestId }),
          },
        }),
      onOpenLayoutPage: (targetDeploymentId, pluginId, path, title) =>
        present(
          StackActions.push("LayoutPage", {
            deploymentId: targetDeploymentId,
            pluginId,
            path,
            title,
          }),
        ),
      onSearch: () => show("TaskSearch"),
      onSettings: () => {
        const deployment = homeDeployment();
        present(
          StackActions.push(
            "Settings",
            deployment === null ? undefined : { deploymentId: deployment },
          ),
        );
      },
      onTabs: () => show("Tabs"),
    };
  }, [close, leave, props.navigation]);

  // The dock goes between the roots the same way the sidebar's rows do.
  const switchRoot = useCallback(
    (to: TabDockDestination) => {
      const home = latest.current.routes[0];
      const deployment =
        home !== undefined && isRecord(home.params) ? home.params["deploymentId"] : undefined;
      if (typeof deployment !== "string") return;
      const action = openTopLevel(latest.current, {
        name: to === "Tabs" ? "Tabs" : "Home",
        params: { deploymentId: deployment },
      });
      if (action !== null) props.navigation.dispatch(action);
    },
    [props.navigation],
  );

  const { bottom: drawerBottom, top: drawerTop } = drawerClearance;
  const renderDrawer = useCallback(
    (progress: SharedValue<number>) =>
      docked ? null : (
        <SidebarPanel
          actions={actions}
          clearanceBottom={drawerBottom}
          clearanceTop={drawerTop}
          deploymentId={deploymentId}
          destination={destination}
          docked={false}
          key={deploymentId}
          progress={progress}
          rail={verticalBar}
          scroll={scrollMemory}
          shelves={shelfMemory}
          selectedThreadId={selectedThreadId}
          viewedThreadId={viewedThreadId}
          visible={visible}
          width={drawerWidth}
        />
      ),
    [
      actions,
      deploymentId,
      destination,
      docked,
      drawerBottom,
      drawerTop,
      drawerWidth,
      scrollMemory,
      selectedThreadId,
      shelfMemory,
      verticalBar,
      viewedThreadId,
      visible,
    ],
  );

  return (
    <SidebarControlContext.Provider value={control}>
      <SidebarDockedContext.Provider value={docked}>
        <SidebarVisibleContext.Provider value={visible}>
          <ReanimatedDrawerLayout
            drawerBackgroundColor="transparent"
            drawerLockMode={
              swipes && !docked ? DrawerLockMode.UNLOCKED : DrawerLockMode.LOCKED_CLOSED
            }
            // The leading edge, where the column docks and iOS's own swipe starts.
            drawerPosition={rtl ? DrawerPosition.RIGHT : DrawerPosition.LEFT}
            drawerType={DrawerType.FRONT}
            drawerWidth={drawerWidth}
            edgeWidth={28}
            keyboardDismissMode={DrawerKeyboardDismissMode.ON_DRAG}
            onDrawerStateChanged={onDrawerStateChanged}
            // The backdrop under the drawer is the shell's own; the library's scrim stays clear.
            overlayColor="transparent"
            ref={drawer}
            renderNavigationView={renderDrawer}
          >
            {(progress?: SharedValue<number>) => (
              /* The children keep their place in this row whatever the window
                 does: the column and its gap come and go before them. */
              <Stage docked={docked} progress={progress} visible={visible}>
                {column === null ? null : (
                  <Animated.View
                    entering={appear}
                    exiting={exit}
                    style={[
                      styles.column,
                      {
                        marginBottom: sidebarEdges?.bottom ?? 0,
                        marginStart: sidebarEdges?.start ?? 0,
                        marginTop: sidebarEdges?.top ?? 0,
                        width: column.width,
                      },
                    ]}
                  >
                    <Pane
                      clearance={shell.sidebarClearance}
                      style={styles.fill}
                      testID="sidebar-column"
                    >
                      <SidebarPanel
                        actions={actions}
                        clearanceBottom={shell.sidebarClearance.bottom}
                        clearanceTop={shell.sidebarClearance.top}
                        deploymentId={deploymentId}
                        destination={destination}
                        docked
                        key={deploymentId}
                        scroll={scrollMemory}
                        shelves={shelfMemory}
                        selectedThreadId={selectedThreadId}
                        viewedThreadId={viewedThreadId}
                        visible
                        width={column.width}
                      />
                    </Pane>
                  </Animated.View>
                )}
                <Pane
                  clearance={shell.contentClearance}
                  geometry={geometry}
                  style={contentPlace}
                  testID="stack-column"
                >
                  <TabDockLayer
                    covered={covered}
                    current={root}
                    onSelect={switchRoot}
                    placement={
                      deploymentId === null || docked ? null : verticalBar ? "rail" : "bar"
                    }
                  >
                    {props.children}
                  </TabDockLayer>
                </Pane>
              </Stage>
            )}
          </ReanimatedDrawerLayout>
        </SidebarVisibleContext.Provider>
      </SidebarDockedContext.Provider>
    </SidebarControlContext.Provider>
  );
}

/**
 * The row the stack and any docked column stand in, and over it, while the drawer can come in,
 * the backdrop it arrives over. The row is the same element whatever the window does, so the
 * stack never remounts; on Android 12 and later the row itself is what blurs.
 */
function Stage(props: {
  readonly children: ReactNode;
  readonly docked: boolean;
  readonly progress: SharedValue<number> | undefined;
  readonly visible: boolean;
}): ReactNode {
  const fallback = useSharedValue(0);
  const progress = props.progress ?? fallback;
  const blur = useSidebarStageStyle(progress, props.visible);
  return (
    <>
      <Animated.View style={[styles.row, blur]}>{props.children}</Animated.View>
      {props.docked ? null : <SidebarBackdrop progress={progress} visible={props.visible} />}
    </>
  );
}

const styles = StyleSheet.create({
  // The seam between the list and what it opens is one hairline, at the
  // strength the rest of the app frames a surface with.
  column: {
    backgroundColor: color.background,
    borderColor: color.lineStrong,
    borderEndWidth: StyleSheet.hairlineWidth,
  },
  fill: { flex: 1 },
  row: { backgroundColor: color.background, flex: 1, flexDirection: "row" },
});
