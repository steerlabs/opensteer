import { pageClosed, personalRouteInvalid } from "../side-memory-validity.js";
import { sideMemory } from "../side-memory.js";
import { isTabsGrid } from "../navigation-places.js";
import { layoutRoute, presentedFrom } from "../navigation-presentations.js";
import { StackActions, type NavigationAction } from "@react-navigation/native";
import type { TabId } from "@opensteer/core";
import { isRecord } from "@opensteer/shared/isRecord";
import {
  dockPlace,
  openSearch,
  openTopLevel,
  switchDock,
  topLevelRoute,
  type DockPlace,
  type StackView,
  type TopLevelTarget,
} from "../top-level.js";
import {
  useCallback,
  useDeferredValue,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
} from "react";
import {
  AccessibilityInfo,
  BackHandler,
  I18nManager,
  StyleSheet,
  useWindowDimensions,
  View,
  type HostInstance,
  type LayoutChangeEvent,
} from "react-native";
import { dismissKeyboard } from "../ui/composer-editor.js";
import Animated, { type SharedValue } from "react-native-reanimated";
import {
  ReservedRegionsProvider,
  useReservedRegions,
  useReservedRegionsReady,
} from "react-native-reserved-regions";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useVerticalBar } from "../ui/vertical-bar.js";
import { paramsTabId, tabRoute } from "../browser/surface-route.js";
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
import { Pane, PaneClearance } from "../ui/pane.js";
import { TabDockLayer } from "../shell/tab-dock.js";
import { PinsLayer } from "../shell/pins-layer.js";
import { TabZoomLayer } from "../shell/tab-zoom.js";
import { SidebarDrawer, type SidebarDrawerMethods } from "./sidebar-drawer.js";
import type { ScrollMemory } from "../ui/retained-scroll.js";
import {
  SidebarControlContext,
  SidebarDockedContext,
  SidebarVisibleContext,
  sidebarDockedRef,
  sidebarRef,
  type SidebarControl,
} from "./sidebar-context.js";
import { SidebarPanel, type ShelfMemory, type SidebarActions } from "./sidebar-panel.js";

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
 * and its agent's Thread: never three panes. Elsewhere it is the shell's own
 * drawer (`SidebarDrawer`), whose drag and settle run on the UI thread and
 * honour the system's Reduce Motion setting. The shell measures its own
 * surface and the regions the system reserves in it — a fold, a camera — and
 * decides which. Deciding never navigates and never moves the stack in the
 * tree, so folding and unfolding keep every screen, draft, scroll position and
 * stream exactly where it was.
 *
 * The drawer can be swiped open only from a root — anything the sidebar opens,
 * which carries the Menu and has no Back of its own (`top-level.ts`) — so it
 * never competes with a drill-in's swipe back or a sheet's gestures. There
 * the swipe starts anywhere on the screen, not only at its edge.
 *
 * The drawer is not a panel beside the screen: it comes in over the whole
 * window, every platform alike, and the screen beneath stays in place as it
 * blurs and dims away under it (`SidebarBackdrop`), following the finger.
 * Its rows and round controls stand on that glass with no panel edge of their
 * own, so closing it is its Close, a tap on its empty ground, the swipe back
 * toward the leading edge, Back on Android and the screen reader's escape.
 *
 * Over the stack's own pane it draws one tab dock between the current task
 * and Tabs (`TabDockLayer`), so the glass covers it and
 * switching fades one place into the other beneath a dock that stays where it
 * is.
 * Docked as a column, the sidebar's rows switch between them and there is no
 * dock.
 */
/** The narrowest drawer worth opening: past a fold nearer than this it may cross it. */
const sidebarMinimumWidth = 260;

interface ShellProps {
  readonly children: ReactNode;
  readonly navigation: {
    readonly dispatch: (action: NavigationAction) => void;
    readonly getState: () => StackView;
  };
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

/**
 * The panel in the drawer. Closed, it marks the place in front only once the switch there is
 * drawn: nobody sees it, and marking a place draws the whole of its list again, which the commit
 * that answers a press on the dock would otherwise wait for. Open, it marks it at once.
 */
function DrawerPanel(props: ComponentProps<typeof SidebarPanel>): ReactNode {
  const { destination, selectedThreadId, viewedThreadId } = props;
  const marks = useMemo(
    () => ({ destination, selectedThreadId, viewedThreadId }),
    [destination, selectedThreadId, viewedThreadId],
  );
  const settled = useDeferredValue(marks);
  return <SidebarPanel {...props} {...(props.visible ? marks : settled)} />;
}

function SidebarFrame(props: ShellProps & { readonly bounds: Size }): ReactNode {
  const drawer = useRef<SidebarDrawerMethods>(null);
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
  const trigger = useRef<HostInstance | null>(null);
  const restoreFocus = useRef(false);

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
  const presented = presentedFrom(props.state);
  // The root in front (`top-level.ts`), whatever is drilled into over it or presented over it.
  // The sidebar marks it, and tapping its mark returns to it: a subagent opened from a task leaves
  // that task marked, and a tab opened from Tabs leaves Tabs marked.
  const current = deploymentId === null ? undefined : topLevelRoute(props.state);
  const destination =
    current?.name === "Deployment" ? "Deployment" : isTabsGrid(current) ? "Tabs" : null;
  const selectedThreadId = current?.name === "Thread" ? threadIdOf(current.params) : null;
  // The screen in front, sheets included: Find over a task is not the task.
  const front = props.state.routes[props.state.index];
  const viewedThreadId = front?.name === "Thread" ? threadIdOf(front.params) : null;
  const viewed = useRef(viewedThreadId);
  viewed.current = viewedThreadId;
  // The drawer's swipe belongs to roots. A nested conversation still gets the dock.
  const atRoot = focused !== undefined && focused.key === current?.key;
  // Sheets keep the underlying field's geometry while taking all input themselves.
  const covered = presented >= 0;
  const dock = dockPlace(props.state);
  // However it was reached, a page in front — a tab, app or phone its route
  // names — arranges itself and whoever is beside it around the folds it can
  // use, in the sidebar's room too.
  const page = focused?.name === "WorkspaceBrowser" && paramsTabId(focused.params) !== null;

  // The arrangement room last chose, held across renders so a width hovering
  // on the threshold does not flip it. A page borrows the sidebar's room
  // without changing that, so leaving it finds the sidebar as room left it.
  const previous = useRef<SidebarArrangement>({ mode: "drawer" });
  const shell = useMemo(
    () =>
      deriveShell({
        bounds: props.bounds,
        fontScale,
        insets,
        page,
        previous: previous.current,
        ready,
        regions,
        rtl,
      }),
    [fontScale, insets, page, props.bounds, ready, regions, rtl],
  );
  useLayoutEffect(() => {
    if (!page) previous.current = shell.sidebar;
  });
  const column = shell.sidebar.mode === "column" ? shell.sidebar : null;
  const measured = props.bounds.width > 0 && props.bounds.height > 0;
  const contentEdges = useMemo(
    () => edgesAround(props.bounds, shell.content, rtl),
    [props.bounds, rtl, shell.content],
  );
  const sidebarEdges = useMemo(
    () => (shell.sidebarRect === null ? null : edgesAround(props.bounds, shell.sidebarRect, rtl)),
    [props.bounds, rtl, shell.sidebarRect],
  );
  const docked = column !== null;
  // A tab opens out of its card only where its page takes the very room the grid has: the whole
  // surface, as a page always does. Beside a docked column or a fold the stack has less.
  const wholeSurface =
    !docked &&
    shell.content.width === props.bounds.width &&
    shell.content.height === props.bounds.height;
  // The stack keeps to its own span: after the column, or alone on the larger
  // side of any fold it is not beside. Margins, not a new parent, so the stack
  // keeps its place in the tree. The whole surface is a share of it rather than a
  // measured width, so it is right in the very frame the window turns.
  const contentPlace = useMemo(
    () =>
      measured
        ? {
            flex: 0,
            marginBottom: contentEdges.bottom,
            marginStart:
              contentEdges.start -
              (sidebarEdges === null ? 0 : sidebarEdges.start + (column?.width ?? 0)),
            marginTop: contentEdges.top,
            width: wholeSurface ? ("100%" as const) : shell.content.width,
          }
        : styles.fill,
    [column?.width, contentEdges, measured, shell.content.width, sidebarEdges, wholeSurface],
  );
  const geometry = `${shell.sidebar.mode}:${shell.content.x},${shell.content.y},${shell.content.width},${shell.content.height}`;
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
  // What the surface reserves over the drawer, handed to it as a pane's clearance is, so its head
  // and foot reckon with it and the window's bar band together.
  const drawerClearance = useMemo(
    () =>
      occlusionClearance(
        {
          height: props.bounds.height,
          width: drawerWidth,
          x: rtl ? props.bounds.width - drawerWidth : 0,
          y: 0,
        },
        surfaceRegions(props.bounds, regions).occlusions,
      ),
    [drawerWidth, props.bounds, regions, rtl],
  );

  // A choice closes the drawer and the screen it changes closes it again: the
  // drawer itself knows whether anything is left to close, so every close goes
  // to it.
  const close = useCallback(() => {
    drawer.current?.close();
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
    drawer.current?.open();
  }, []);
  const control = useMemo<SidebarControl>(() => ({ close, open }), [close, open]);
  useEffect(() => {
    sidebarRef.current = control;
    return () => {
      if (sidebarRef.current === control) sidebarRef.current = null;
    };
  }, [control]);

  // The drawer says when it starts and stops covering the screen, a drag
  // included from its first point, as its own position has it.
  const onDrawerShownChanged = useCallback((next: boolean) => {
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
      const action = sideMemory.trim(props.navigation.getState(), (route) =>
        personalRouteInvalid(route, snapshot),
      );
      if (action !== null) props.navigation.dispatch(action);
    };
    reconcile();
    const { tabs } = hostClient.getSnapshot();
    const detachTabs = tabs.subscribe(() => sideMemory.closePage((page) => pageClosed(page, tabs)));
    const detach = hostClient.subscribe(reconcile);
    return () => {
      detachTabs();
      detach();
    };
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
      const action = openTopLevel(navigation.getState(), target);
      if (action !== null) navigation.dispatch(action);
    };
    const homeDeployment = (): string | null => {
      const home = navigation.getState().routes[0];
      return home !== undefined &&
        isRecord(home.params) &&
        typeof home.params["deploymentId"] === "string"
        ? home.params["deploymentId"]
        : null;
    };
    /** One of the Deployment's own screens, which name nothing but the Deployment. */
    const show = (name: "Deployment" | "DoneTasks" | "Home" | "Schedules" | "Tabs"): void => {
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
      onNewTaskInGroup: (groupId) => {
        const deploymentId = homeDeployment();
        if (!deploymentId) return leave();
        go({ name: "Home", params: { deploymentId, groupId } });
      },
      onOpenDone: () => show("DoneTasks"),
      onOpenScheduled: () => show("Schedules"),
      onOpenQuietlyMoved: (targetDeploymentId) =>
        present(StackActions.push("QuietlyMoved", { deploymentId: targetDeploymentId })),
      onArrangeTasks: (targetDeploymentId) =>
        present(StackActions.push("ArrangeTasks", { deploymentId: targetDeploymentId })),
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
      // Over the screen the drawer covers, which Search's Cancel and Back return to.
      onSearch: () => {
        const deployment = homeDeployment();
        if (deployment === null) return leave();
        present(openSearch(deployment));
      },
      onSetUpManager: (targetDeploymentId) =>
        go({ name: "Home", params: { deploymentId: targetDeploymentId, manager: true } }),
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

  const switchPlace = useCallback(
    (to: DockPlace) => {
      // Two taps may arrive before the shell renders the first navigation.
      const action = switchDock(props.navigation.getState(), to);
      if (action !== null) props.navigation.dispatch(action);
    },
    [props.navigation],
  );

  // A pinned tab opens over the chat it was chosen from, as from its grid: Back returns there.
  const openPin = useCallback(
    (tabId: TabId) => {
      if (deploymentId !== null)
        props.navigation.dispatch(
          StackActions.push("WorkspaceBrowser", tabRoute(deploymentId, tabId)),
        );
    },
    [deploymentId, props.navigation],
  );

  const renderDrawer = useCallback(
    (progress: SharedValue<number>) =>
      docked ? null : (
        <PaneClearance clearance={drawerClearance} key={deploymentId}>
          <DrawerPanel
            actions={actions}
            deploymentId={deploymentId}
            destination={destination}
            docked={false}
            progress={progress}
            rail={verticalBar}
            scroll={scrollMemory}
            shelves={shelfMemory}
            selectedThreadId={selectedThreadId}
            viewed={viewed}
            viewedThreadId={viewedThreadId}
            visible={visible}
            width={drawerWidth}
          />
        </PaneClearance>
      ),
    [
      actions,
      deploymentId,
      destination,
      docked,
      drawerClearance,
      drawerWidth,
      scrollMemory,
      selectedThreadId,
      shelfMemory,
      verticalBar,
      viewedThreadId,
      visible,
    ],
  );

  // Memoized independently of `visible` so frame 1 of a drawer swipe never re-renders the stack.
  const stage = useMemo(
    () => (
      /* The children keep their place in this row whatever the window
         does: the column and its gap come and go before them. */
      <View style={styles.row}>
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
            <Pane clearance={shell.sidebarClearance} style={styles.fill} testID="sidebar-column">
              <SidebarPanel
                actions={actions}
                deploymentId={deploymentId}
                destination={destination}
                docked
                key={deploymentId}
                scroll={scrollMemory}
                shelves={shelfMemory}
                selectedThreadId={selectedThreadId}
                viewed={viewed}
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
          <TabZoomLayer enabled={wholeSurface}>
            <PinsLayer screen={front?.key ?? null}>
              <TabDockLayer
                covered={covered}
                current={dock}
                onOpenTab={openPin}
                onSelect={switchPlace}
                placement={deploymentId === null || docked ? null : verticalBar ? "rail" : "bar"}
              >
                {props.children}
              </TabDockLayer>
            </PinsLayer>
          </TabZoomLayer>
        </Pane>
      </View>
    ),
    [
      actions,
      column,
      contentPlace,
      covered,
      deploymentId,
      destination,
      dock,
      docked,
      front?.key,
      geometry,
      openPin,
      props.children,
      scrollMemory,
      selectedThreadId,
      shelfMemory,
      shell.contentClearance,
      shell.sidebarClearance,
      sidebarEdges,
      switchPlace,
      verticalBar,
      viewedThreadId,
      wholeSurface,
    ],
  );

  return (
    <SidebarControlContext.Provider value={control}>
      <SidebarDockedContext.Provider value={docked}>
        <SidebarVisibleContext.Provider value={visible}>
          <SidebarDrawer
            onShownChanged={onDrawerShownChanged}
            ref={drawer}
            renderPanel={renderDrawer}
            // The leading edge, where the column docks and iOS's own swipe starts.
            side={rtl ? "right" : "left"}
            swipeOpen={atRoot && !docked}
            width={drawerWidth}
          >
            {stage}
          </SidebarDrawer>
        </SidebarVisibleContext.Provider>
      </SidebarDockedContext.Provider>
    </SidebarControlContext.Provider>
  );
}

function threadIdOf(params: object | undefined): string | null {
  return isRecord(params) && typeof params["threadId"] === "string" ? params["threadId"] : null;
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
