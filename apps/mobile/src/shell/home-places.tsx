import {
  createNavigatorFactory,
  TabRouter,
  useNavigationBuilder,
  type DefaultNavigatorOptions,
  type NavigationAction,
  type NavigationProp,
  type ParamListBase,
  type RouterFactory,
  type TabActionHelpers,
  type TabNavigationState,
  type TabRouterOptions,
  type TypedNavigator,
} from "@react-navigation/native";
import { useLayoutEffect, useState, type ReactNode } from "react";
import { StyleSheet, View } from "react-native";
import Animated, {
  Easing,
  useAnimatedStyle,
  useSharedValue,
  withTiming,
} from "react-native-reanimated";
import { duration } from "../ui/motion.js";

/**
 * Home's own navigator: its two places, a new task and Tabs, which the tab dock switches between
 * (`top-level.ts`).
 *
 * A place is built the first time it is shown and then kept, as a phone's tab bar keeps its
 * tabs: going back to one builds nothing, so the switch is a fade the UI thread runs over screens
 * already there, and each keeps what the person left in it, the draft and where the grid was.
 * Only the place in front takes touches and is read by a screen reader, and only it is focused
 * (`useIsFocused`), so whatever listens, streams or asks while it is in front rests while the
 * other place is.
 *
 * Every place after the first fades in over the ones before it and out again, the first staying
 * whole beneath, so a switch never shows the ground through two half-faded places, and a switch
 * back partway turns the same fade around from where it stands. Reduce Motion makes it a cut.
 *
 * It draws no bar: the stack's own bar over Home shows the place in front (`HomeScreen`).
 */
function HomePlacesNavigator(props: HomePlacesProps): ReactNode {
  const { state, descriptors, NavigationContent } = useNavigationBuilder<
    TabNavigationState<ParamListBase>,
    TabRouterOptions,
    TabActionHelpers<ParamListBase>,
    HomePlaceOptions,
    HomePlaceEvents
  >(placesRouter, props);
  const front = state.routes[state.index]?.key;
  // The places shown so far, kept from then on. The one Home opened at arrives without a fade.
  const [opened] = useState(front);
  const [built, setBuilt] = useState<readonly string[]>(front === undefined ? [] : [front]);
  if (front !== undefined && !built.includes(front)) setBuilt([...built, front]);
  return (
    <NavigationContent>
      <View style={styles.places}>
        {state.routes.map((route, index) =>
          built.includes(route.key) ? (
            <Place
              active={index === state.index}
              arriving={route.key !== opened}
              base={index === 0}
              key={route.key}
            >
              {descriptors[route.key]?.render()}
            </Place>
          ) : null,
        )}
      </View>
    </NavigationContent>
  );
}

function Place(props: {
  readonly active: boolean;
  /** Built as it is first switched to, so it fades in rather than standing there at once. */
  readonly arriving: boolean;
  /** The first place, which stays whole beneath the others. */
  readonly base: boolean;
  readonly children: ReactNode;
}): ReactNode {
  const { active, base } = props;
  const shown = useSharedValue(base || (active && !props.arriving) ? 1 : 0);
  // Start in the same commit as the dock pill, before passive screen work.
  useLayoutEffect(() => {
    if (!base) shown.value = withTiming(active ? 1 : 0, fade);
  }, [active, base, shown]);
  const style = useAnimatedStyle(() => ({ opacity: shown.value }));
  return (
    <Animated.View
      accessibilityElementsHidden={!active}
      importantForAccessibility={active ? "auto" : "no-hide-descendants"}
      pointerEvents={active ? "auto" : "none"}
      style={[styles.place, style]}
    >
      {props.children}
    </Animated.View>
  );
}

/**
 * The tab router: its places in their order, Back from any but the first returning to the first.
 * Its own type names only the actions it handles; the builder hands a router every action, which
 * it answers `null` to when it is not its own, as every router does.
 */
const placesRouter = TabRouter as RouterFactory<
  TabNavigationState<ParamListBase>,
  NavigationAction,
  TabRouterOptions
>;

/** Show the incoming place immediately and slow into the last frame. */
const fade = { duration: duration.enter, easing: Easing.out(Easing.quad) } as const;

const styles = StyleSheet.create({
  place: { ...StyleSheet.absoluteFill },
  places: { flex: 1 },
});

/** A place has no options of its own: the stack's bar over Home is the one bar. */
type HomePlaceOptions = Record<string, never>;

type HomePlaceEvents = Record<string, never>;

type HomePlacesProps = DefaultNavigatorOptions<
  ParamListBase,
  string | undefined,
  TabNavigationState<ParamListBase>,
  HomePlaceOptions,
  HomePlaceEvents,
  NavigationProp<ParamListBase>
>;

interface HomePlacesTypeBag<ParamList extends ParamListBase> {
  readonly ParamList: ParamList;
  readonly NavigatorID: string | undefined;
  readonly State: TabNavigationState<ParamList>;
  readonly ScreenOptions: HomePlaceOptions;
  readonly EventMap: HomePlaceEvents;
  readonly NavigationList: {
    [RouteName in keyof ParamList]: NavigationProp<
      ParamList,
      RouteName,
      string | undefined,
      TabNavigationState<ParamList>,
      HomePlaceOptions,
      HomePlaceEvents
    >;
  };
  readonly Navigator: typeof HomePlacesNavigator;
}

export function createHomePlacesNavigator<const ParamList extends ParamListBase>(): TypedNavigator<
  HomePlacesTypeBag<ParamList>,
  undefined
> {
  return createNavigatorFactory(HomePlacesNavigator)();
}
