import {
  NavigationContext,
  NavigationRouteContext,
  useNavigation,
  type NavigationProp,
  type ParamListBase,
  type RouteProp,
} from "@react-navigation/native";
import {
  createNativeStackNavigator,
  type NativeStackNavigationOptions,
} from "@react-navigation/native-stack";
import {
  createContext,
  useCallback,
  useContext,
  useRef,
  type ComponentType,
  type ReactNode,
} from "react";
import { color } from "../theme.js";
import { SheetChromeContext } from "./sheet-chrome-context.js";

/**
 * A route sheet's chrome on iOS: the sheet's own navigation bar, which UIKit draws and places.
 *
 * A form sheet from the root stack has no bar of its own, so the sheet holds a one-screen native
 * stack whose bar is the sheet's. Its title and its controls are UIKit's bar items: on an iPhone
 * they are the sheet's standard bar, and on iPhone Duo's smaller screen, where the system gives
 * every presentation its own vertical bar, UIKit stands Close and Back in that bar beside the
 * sheet — as it stands the Menu beside a screen — instead of the sheet drawing a second bar of its
 * own beside an empty one.
 *
 * The sheet's content is still the route's: inside the chrome it reads the root stack's
 * navigation and route, so closing, focus and removal mean what they did without it. Only
 * `SheetBar` talks to the chrome.
 */
const Chrome = createNativeStackNavigator();

const chromeOptions: NativeStackNavigationOptions = {
  contentStyle: { backgroundColor: color.surfaceElevated },
  headerBackVisible: false,
  headerShadowVisible: false,
  headerStyle: { backgroundColor: color.surfaceElevated },
  headerTintColor: color.text,
  headerTitleStyle: { color: color.text, fontSize: 17, fontWeight: "600" },
};

/** What the chrome's one screen draws: the route's content, under the route's own navigation. */
interface Route {
  readonly children: ReactNode;
  readonly navigation: NavigationProp<ParamListBase> | undefined;
  readonly route: RouteProp<ParamListBase> | undefined;
}
// Handed through context rather than captured by the screen, so the content, the navigation and
// the route are the route's current ones on every render of the sheet.
const RouteContext = createContext<Route | null>(null);

export function SheetChrome(props: { readonly children: ReactNode }): ReactNode {
  // The route's own, read before the chrome's stack provides its one screen's in their place.
  const navigation = useContext(NavigationContext);
  const route = useContext(NavigationRouteContext);
  return (
    <RouteContext value={{ children: props.children, navigation, route }}>
      <Chrome.Navigator screenOptions={chromeOptions}>
        <Chrome.Screen component={ChromeScreen} name="SheetChrome" />
      </Chrome.Navigator>
    </RouteContext>
  );
}

function ChromeScreen(): ReactNode {
  const outer = useContext(RouteContext)!;
  const chrome = useNavigation();
  // One setter for the sheet's life: the bar sets its options from an effect keyed on it, and a
  // new one each render would set them again on every render.
  const latest = useRef(chrome);
  latest.current = chrome;
  const setOptions = useCallback(
    (options: Partial<NativeStackNavigationOptions>) => latest.current.setOptions(options),
    [],
  );
  return (
    <SheetChromeContext value={setOptions}>
      <NavigationContext value={outer.navigation}>
        <NavigationRouteContext value={outer.route}>{outer.children}</NavigationRouteContext>
      </NavigationContext>
    </SheetChromeContext>
  );
}

/** A route sheet's screen inside its chrome. */
export function withSheetChrome<P extends object>(Screen: ComponentType<P>): ComponentType<P> {
  function Chromed(props: P): ReactNode {
    return (
      <SheetChrome>
        <Screen {...props} />
      </SheetChrome>
    );
  }
  Chromed.displayName = `withSheetChrome(${Screen.displayName ?? Screen.name})`;
  return Chromed;
}
