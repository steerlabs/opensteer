// @vitest-environment happy-dom
import { createRequire } from "node:module";
import { act, useEffect, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import {
  NavigationContainer,
  CommonActions,
  StackActions,
  StackRouter,
  TabRouter,
  createNavigationContainerRef,
  createNavigatorFactory,
  useNavigationBuilder,
  type NavigationAction,
  type ParamListBase,
} from "@react-navigation/native";
import { SideMemory, sideMemory } from "./side-memory.js";
import { homePlaceState } from "./navigation-places.js";
import { homePlace, isTopLevel, switchDock, type StackView } from "./top-level.js";

// Keep the real navigator, router and prevent-remove event handling; only omit native views.
vi.mock("@react-navigation/native", async () => {
  const require = createRequire(import.meta.url);
  const core = await import(
    require.resolve("@react-navigation/core", {
      paths: [require.resolve("@react-navigation/native")],
    })
  );
  return { ...core, NavigationContainer: core.BaseNavigationContainer };
});

function TestNavigator({ children }: { readonly children: ReactNode }) {
  const { state, descriptors, NavigationContent } = useNavigationBuilder(
    StackRouter as Parameters<typeof useNavigationBuilder>[0],
    {
      children,
    },
  );
  return (
    <NavigationContent>
      {state.routes.map((route) => descriptors[route.key]!.render())}
    </NavigationContent>
  );
}
const Stack = createNavigatorFactory(TestNavigator)();
function Screen() {
  return null;
}

/** Home's places as `shell/home-places.tsx` keeps them: on the tab router, every place drawn. */
function PlacesNavigator({ children }: { readonly children: ReactNode }) {
  const { state, descriptors, NavigationContent } = useNavigationBuilder(
    TabRouter as Parameters<typeof useNavigationBuilder>[0],
    { children },
  );
  return (
    <NavigationContent>
      {state.routes.map((route) => descriptors[route.key]!.render())}
    </NavigationContent>
  );
}
const Places = createNavigatorFactory(PlacesNavigator)();
const placeMounts = { NewTask: 0, Tabs: 0 };
function Place(props: { readonly name: "NewTask" | "Tabs" }) {
  useEffect(() => {
    placeMounts[props.name] += 1;
  }, [props.name]);
  return null;
}
function HomeWithPlaces() {
  return (
    <Places.Navigator>
      <Places.Screen name="NewTask">{() => <Place name="NewTask" />}</Places.Screen>
      <Places.Screen name="Tabs">{() => <Place name="Tabs" />}</Places.Screen>
    </Places.Navigator>
  );
}

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

it("hydrates a cold browser stack with Tabs selected and Back returning to that same grid", async () => {
  const navigation = createNavigationContainerRef<ParamListBase>();
  const root = createRoot(document.createElement("div"));
  const params = { deploymentId: "d" };
  const home = { name: "Home", params, state: homePlaceState("Tabs") };
  const page = { name: "WorkspaceBrowser", params: { ...params, tabId: "t" } };
  try {
    await act(async () =>
      root.render(
        <NavigationContainer ref={navigation} initialState={{ index: 1, routes: [home, page] }}>
          <Stack.Navigator>
            <Stack.Screen name="Home" component={HomeWithPlaces} />
            <Stack.Screen name="WorkspaceBrowser" component={Screen} />
          </Stack.Navigator>
        </NavigationContainer>,
      ),
    );
    expect(navigation.getCurrentRoute()?.name).toBe("WorkspaceBrowser");
    const key = navigation.getRootState()?.routes[0]?.key;
    await act(async () => navigation.goBack());
    expect(navigation.getCurrentRoute()?.name).toBe("Tabs");
    expect(navigation.getRootState()?.routes[0]?.key).toBe(key);
    await act(async () => navigation.goBack());
    expect(navigation.getCurrentRoute()?.name).toBe("NewTask");
  } finally {
    await act(async () => root.unmount());
  }
});

it("keeps Home, a task and its browser as the chain Back returns along, without a tab still opening", async () => {
  const navigation = createNavigationContainerRef<ParamListBase>();
  const root = createRoot(document.createElement("div"));
  const home = { name: "Home", params: { deploymentId: "d" } };
  const task = { name: "Thread", params: { deploymentId: "d", threadId: "task" } };
  const page = {
    name: "WorkspaceBrowser",
    params: { deploymentId: "d", threadId: "task", sessionId: "s", tabId: "tab" },
  };
  const presented = { name: "AgentAuthorization", params: { deploymentId: "d", requestId: "r" } };
  const dispatch = async (
    action: NavigationAction | ReturnType<typeof CommonActions.reset> | null,
  ) => {
    if (action !== null)
      await act(async () => navigation.dispatch({ ...action, payload: action.payload ?? {} }));
  };
  const state = () => {
    const value = navigation.getRootState();
    if (value === undefined) throw new Error("The navigator is not ready");
    return value;
  };
  const enter = (target: { name: string; params: object }) =>
    dispatch(sideMemory.enter(state(), target));
  const routes = () => state().routes.map((route) => ({ name: route.name, params: route.params }));
  try {
    sideMemory.clear();
    await act(async () =>
      root.render(
        <NavigationContainer
          ref={navigation}
          initialState={{ index: 0, routes: [home] }}
          onReady={() => sideMemory.record(state())}
          onStateChange={(next) => next && sideMemory.record(next)}
        >
          <Stack.Navigator>
            {[home, task, page, presented].map(({ name }) => (
              <Stack.Screen key={name} name={name} component={Screen} />
            ))}
          </Stack.Navigator>
        </NavigationContainer>,
      ),
    );
    await enter(task);
    expect(routes()).toEqual([home, task]);
    const tasks = state().routes;
    // A tab still opening is not an address to come back to.
    await dispatch(StackActions.push(page.name, { ...page.params, pendingBrowserTab: "opening" }));
    const browser = state().routes.at(-1)!;
    // Presenting over the chain rebuilds it from what is remembered.
    await enter(presented);
    expect(routes()).toEqual([home, task, page, presented]);
    expect(state().routes.slice(0, 2)).toEqual(tasks);
    expect(state().routes[2]?.key).toBe(browser.key);
    await dispatch(CommonActions.goBack());
    expect(routes()).toEqual([home, task, page]);
    expect(state().routes.at(-1)?.params).toEqual(page.params);
    await dispatch(CommonActions.goBack());
    expect(state().routes).toEqual(tasks);
    await dispatch(CommonActions.goBack());
    expect(state().routes.map((route) => route.name)).toEqual(["Home"]);
  } finally {
    await act(async () => root.unmount());
    sideMemory.clear();
  }
});

it("switches Home's places with the same Home and the same places, and stands roots over the new task", async () => {
  const navigation = createNavigationContainerRef<ParamListBase>();
  const root = createRoot(document.createElement("div"));
  const home = { name: "Home", params: { deploymentId: "d" } };
  const tabs = { name: "Tabs", params: { deploymentId: "d" } };
  const newTask = { name: "Home", params: { deploymentId: "d" } };
  const task = { name: "Thread", params: { deploymentId: "d", threadId: "task" } };
  const page = { name: "WorkspaceBrowser", params: { deploymentId: "d", tabId: "tab" } };
  const state = (): StackView & { routes: StackView["routes"] } => {
    const value = navigation.getRootState();
    if (value === undefined) throw new Error("The navigator is not ready");
    return value as never;
  };
  const go = (action: NavigationAction | ReturnType<typeof CommonActions.reset>) =>
    act(async () => navigation.dispatch({ ...action, payload: action.payload ?? {} }));
  const enter = async (target: { name: string; params: object }) => {
    const action = sideMemory.enter(state(), target);
    if (action !== null) await go(action);
  };
  /** Home's key, its places' keys, and which is in front. */
  const shape = () => {
    const [first] = state().routes;
    return {
      home: first?.key,
      place: first === undefined ? null : homePlace(first),
      places: first?.state?.routes.map((route) => (route as { key?: string }).key),
    };
  };
  const names = () => state().routes.map((route) => route.name);
  try {
    sideMemory.clear();
    placeMounts.NewTask = 0;
    placeMounts.Tabs = 0;
    await act(async () =>
      root.render(
        <NavigationContainer
          ref={navigation}
          initialState={{ index: 0, routes: [home] }}
          onReady={() => sideMemory.record(state())}
          onStateChange={(next) => next && sideMemory.record(next as never)}
        >
          <Stack.Navigator>
            <Stack.Screen name="Home" component={HomeWithPlaces} />
            {[task, page, { name: "ThreadTabs" }].map(({ name }) => (
              <Stack.Screen key={name} name={name} component={Screen} />
            ))}
          </Stack.Navigator>
        </NavigationContainer>,
      ),
    );
    const opened = shape();
    expect(opened.place).toBe("NewTask");
    expect(opened.places).toHaveLength(2);

    // The dock's Tabs: the same Home, its same places, Tabs in front.
    await enter(tabs);
    expect(names()).toEqual(["Home"]);
    expect(shape()).toEqual({ ...opened, place: "Tabs" });
    // And back, and again: nothing is built twice.
    await enter(newTask);
    expect(shape()).toEqual(opened);
    await enter(tabs);
    expect(shape()).toEqual({ ...opened, place: "Tabs" });
    expect(placeMounts).toEqual({ NewTask: 1, Tabs: 1 });

    // A task opened from a card is drilled into from Tabs, with Back to the grid.
    await go(StackActions.push(task.name, task.params));
    expect(names()).toEqual(["Home", "Thread"]);
    expect(isTopLevel(state(), state().routes[1]!.key)).toBe(false);
    await go(CommonActions.goBack());
    expect(shape()).toEqual({ ...opened, place: "Tabs" });

    // A task chosen from the sidebar is a root over the new task, Tabs giving way beneath.
    await enter(task);
    expect(names()).toEqual(["Home", "Thread"]);
    expect(shape()).toEqual(opened);
    expect(isTopLevel(state(), state().routes[1]!.key)).toBe(true);

    // Both the bubble and native Back preserve the actual task and Home routes.
    const taskRoutes = state().routes;
    for (const back of ["bubble", "native"]) {
      await go(switchDock(state(), "ThreadTabs")!);
      expect(names()).toEqual(["Home", "Thread", "ThreadTabs"]);
      expect(isTopLevel(state(), state().routes[2]!.key)).toBe(true);
      expect(state().routes[2]?.params).toEqual({ deploymentId: "d", originThreadId: "task" });
      await go(back === "bubble" ? switchDock(state(), "Thread")! : CommonActions.goBack());
      expect(state().routes).toEqual(taskRoutes);
      expect(shape()).toEqual(opened);
    }

    // A tab opened from outside the grid lands over Tabs, so Back finds the grid.
    await enter(page);
    expect(names()).toEqual(["Home", "WorkspaceBrowser"]);
    expect(shape()).toEqual({ ...opened, place: "Tabs" });
    await go(CommonActions.goBack());
    expect(names()).toEqual(["Home"]);
    expect(shape()).toEqual({ ...opened, place: "Tabs" });
    expect(placeMounts).toEqual({ NewTask: 1, Tabs: 1 });

    // Left for the new task, the page is where the dock's Tabs side still is.
    const tabId = "tab_00000000-0000-4000-8000-000000000001";
    const left = { ...page, params: { deploymentId: "d", tabId, threadId: "task" } };
    const shown = () => state().routes.at(-1);
    const leave = async () => {
      await go(StackActions.push(left.name, left.params));
      await enter(newTask);
      expect(names()).toEqual(["Home"]);
      expect(shape()).toEqual(opened);
    };
    await leave();
    await go(switchDock(state(), "Tabs")!);
    expect(names()).toEqual(["Home", "WorkspaceBrowser"]);
    expect(shape().place).toBe("Tabs");
    // It comes back by itself, no longer the conversation's it was opened from.
    expect(shown()?.params).toMatchObject({ deploymentId: "d", tabId });
    expect(shown()?.params).not.toHaveProperty("threadId");
    // From the page to the grid, Tabs is the grid again.
    await go(CommonActions.goBack());
    await enter(newTask);
    await go(switchDock(state(), "Tabs")!);
    expect(names()).toEqual(["Home"]);
    expect(shape().place).toBe("Tabs");

    // A page closed meanwhile, or another person's, is never come back to.
    for (const forget of [() => sideMemory.closePage(() => true), () => sideMemory.account("b")]) {
      sideMemory.account("a");
      await leave();
      forget();
      await go(switchDock(state(), "Tabs")!);
      expect(names()).toEqual(["Home"]);
      expect(shape().place).toBe("Tabs");
    }
  } finally {
    await act(async () => root.unmount());
    sideMemory.clear();
  }
});

it("keeps the page left from a sheet, though Home says Tabs once more before the new task", () => {
  const memory = new SideMemory();
  const tabId = "tab_00000000-0000-4000-8000-000000000001";
  const at = (place: "NewTask" | "Tabs", ...over: StackView["routes"]): StackView => ({
    index: over.length,
    routes: [
      { key: "home", name: "Home", params: { deploymentId: "d" }, state: homePlaceState(place) },
      ...over,
    ],
  });
  const page = { key: "page", name: "WorkspaceBrowser", params: { deploymentId: "d", tabId } };
  memory.record(at("Tabs", page));
  memory.enter(at("Tabs", page), { name: "Home", params: { deploymentId: "d" } });
  // What the phone records as the sheet closes and Home changes place in one step.
  memory.record(at("Tabs"));
  memory.record(at("NewTask"));
  expect(memory.page?.params).toMatchObject({ tabId });
  // Once the new task has shown, the grid is the grid.
  memory.record(at("Tabs"));
  expect(memory.page).toBeNull();
});

it("sets up the manager on the mounted Home, and any other way to a new task leaves it", () => {
  const memory = new SideMemory();
  const home = (params: object): StackView => ({
    index: 0,
    routes: [{ key: "home", name: "Home", params: { deploymentId: "dep_1", ...params } }],
  });
  const paramsOf = (action: NavigationAction | null) =>
    (action?.payload as { routes: { params: object }[] } | undefined)?.routes[0]?.params;
  const target = (params: object) => ({
    name: "Home",
    params: { deploymentId: "dep_1", ...params },
  });

  expect(memory.enter(home({}), target({}))).toBeNull();
  expect(paramsOf(memory.enter(home({}), target({ manager: true })))).toEqual({
    deploymentId: "dep_1",
    manager: true,
  });
  expect(memory.enter(home({ manager: true }), target({ manager: true }))).toBeNull();
  expect(paramsOf(memory.enter(home({ manager: true }), target({})))).toEqual({
    deploymentId: "dep_1",
  });
  expect(paramsOf(memory.enter(home({ manager: true }), target({ groupId: "tkg_1" })))).toEqual({
    deploymentId: "dep_1",
    groupId: "tkg_1",
  });
});
