import type { NativeStackNavigationOptions } from "@react-navigation/native-stack";

/** Every route presented over the stack rather than pushed onto it, by route name. */
export const screenPresentations = {
  BrowserTabs: "formSheet",
  PlaceAgents: "formSheet",
  OpenApp: "formSheet",
  ThreadSettings: "formSheet",
  ThreadFind: "formSheet",
  NewThread: "formSheet",
  ThreadStep: "formSheet",
  RequestSheet: "formSheet",
  ConversationActivity: "formSheet",
  RunningNow: "formSheet",
  MessageHistory: "formSheet",
  QuietlyMoved: "formSheet",
  ConnectionDetails: "formSheet",
  NotificationsIntro: "formSheet",
  SetupAi: "modal",
  PluginConnect: "modal",
  AgentAuthorization: "modal",
  FileViewer: "fullScreenModal",
  // Adding a Home: one flow, whose steps are its own stack inside it.
  Add: "modal",
} as const satisfies Readonly<Record<string, NativeStackNavigationOptions["presentation"]>>;

const presentations: Readonly<Record<string, NativeStackNavigationOptions["presentation"]>> =
  screenPresentations;

type StackState = {
  readonly index: number;
  readonly routes: readonly { readonly key: string; readonly name: string }[];
};

const modalKinds = new Set<NativeStackNavigationOptions["presentation"]>([
  "modal",
  "transparentModal",
  "containedModal",
  "containedTransparentModal",
  "fullScreenModal",
  "formSheet",
  "pageSheet",
]);

/**
 * Whether the screen of the route `key` is still drawn: everything over it is a
 * sheet it shows beneath. A screen with no presentation of its own over a modal
 * is presented as a modal too, as the native stack does. iOS presents a modal as
 * a card over the screen it came from; Android's covers it.
 */
export function routeShown(state: StackState, key: string, os: string): boolean {
  let inModal = false;
  const effective = state.routes.map((route) => {
    const own = presentations[route.name];
    if (modalKinds.has(own) || (inModal && own === undefined)) {
      inModal = true;
      return own ?? "modal";
    }
    return own;
  });
  for (let index = state.index; index >= 0; index--) {
    const route = state.routes[index];
    if (route === undefined) continue;
    if (route.key === key) return true;
    const presentation = effective[index];
    const seeThrough =
      presentation === "formSheet" ||
      presentation === "transparentModal" ||
      presentation === "containedTransparentModal" ||
      ((presentation === "modal" || presentation === "pageSheet") && os === "ios");
    if (!seeThrough) return false;
  }
  return false;
}

/** How many screens are over the route `key` on its stack, or null when it is not on it. */
export function routesAbove(state: StackState, key: string): number | null {
  const index = state.routes.findIndex((route) => route.key === key);
  return index < 0 ? null : Math.max(0, state.index - index);
}

/**
 * Where the presented flow over the stack begins, or -1 when there is none.
 * A card pushed after a sheet or modal is inside that presentation, as
 * native-stack presents it, so everything from the first one up is one flow.
 */
export function presentedFrom(state: {
  readonly index: number;
  readonly routes: readonly { readonly name: string }[];
}): number {
  return state.routes.findIndex(
    (route, index) => index <= state.index && modalKinds.has(presentations[route.name]),
  );
}

/** Sheets and modals leave the screen beneath them in charge of the surrounding layout. */
export function layoutRoute<T extends { readonly name: string }>(state: {
  readonly index: number;
  readonly routes: readonly T[];
}): T | undefined {
  const from = presentedFrom(state);
  return state.routes[from === -1 ? state.index : from - 1];
}

/**
 * Whether the route `key` is the first step of its stack. In a flow that is its own stack, that
 * step carries the flow's one way out, whichever step the flow opened at; a step pushed after it
 * has the platform's own Back.
 */
export function isFirstStep(
  state: { readonly routes: readonly { readonly key: string }[] },
  key: string,
): boolean {
  return state.routes[0]?.key === key;
}
