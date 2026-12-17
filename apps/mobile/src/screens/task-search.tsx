import { StackActions, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import type { NativeStackNavigationProp } from "@react-navigation/native-stack";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { StyleSheet, View, type NativeSyntheticEvent } from "react-native";
import type { SearchBarCommands, SearchBarTextEventData } from "react-native-screens";
import type { RootParamList } from "../navigation.js";
import { enterTopLevel } from "../top-level.js";
import { color } from "../theme.js";
import { TasksPane } from "../threads/tasks-pane.js";
import { Gated } from "../ui/connection-gate.js";
import { Screen } from "../ui/screen.js";
import { DeploymentGate, useAttachedHost } from "./deployment-gate.js";

export type TaskSearchScreenProps = StaticScreenProps<{ readonly deploymentId: string }>;

/**
 * Search: every one of the reader's tasks on this Deployment, open and done,
 * narrowed as they type.
 *
 * It is somewhere the reader goes to find a task and then leaves, not a place
 * to stay: Home's bar and the sidebar open it over the screen the reader was
 * on (`openSearch`), with the field ready to type into, and its Cancel (the X
 * beside the field on iOS 26), like Back, returns them there. A result is
 * pushed as its task over the list at every window size, so Back from it
 * returns here with the words and the results as they were; on a wide window
 * the docked sidebar is what keeps a list beside the task. The window's shape
 * never opens or closes anything here.
 */
export function TaskSearchScreen(props: TaskSearchScreenProps): ReactNode {
  const { deploymentId } = props.route.params;
  const navigation = useNavigation<NativeStackNavigationProp<RootParamList>>();
  const hostClient = useAttachedHost(deploymentId);
  const [query, setQuery] = useState("");
  const searchBar = useRef<SearchBarCommands>(null);

  const newTask = useCallback(
    (groupId: string) => {
      enterTopLevel(navigation, { name: "Home", params: { deploymentId, groupId } });
    },
    [deploymentId, navigation],
  );
  const openTask = useCallback(
    (threadId: string): void =>
      navigation.dispatch(StackActions.push("Thread", { deploymentId, threadId })),
    [deploymentId, navigation],
  );

  // Done searching: back to the screen Search was opened over. Only while Search is in front,
  // so a field that closes as a found task covers it never takes Search from under that task.
  const leave = useCallback((): void => {
    if (navigation.isFocused() && navigation.canGoBack()) navigation.goBack();
  }, [navigation]);

  /**
   * Search lives in the navigation bar, where the platform keeps it, and stays
   * there while the list scrolls: it is what this screen is for.
   */
  useLayoutEffect(() => {
    navigation.setOptions({
      headerSearchBarOptions: {
        // iOS 26 may fold an "integrated" search field into the bottom
        // toolbar, which on this screen would land beside nothing and leave
        // the bar it belongs to empty. It stays in the navigation bar.
        allowToolbarIntegration: false,
        autoCapitalize: "none",
        barTintColor: color.surfaceElevated,
        // Android's Back leaves Search at once, as it leaves any page, rather than first
        // clearing the words and closing the field over the same list.
        disableBackButtonOverride: true,
        headerIconColor: color.ember,
        hideWhenScrolling: false,
        hintTextColor: color.muted,
        // The field is what this screen is for: putting it away is leaving. Its own clear
        // button empties the words first.
        onCancelButtonPress: leave,
        onChangeText: (event: NativeSyntheticEvent<SearchBarTextEventData>) =>
          setQuery(event.nativeEvent.text),
        onClose: leave,
        placeholder: "Search tasks",
        ref: searchBar,
        textColor: color.text,
        tintColor: color.ember,
      },
    });
  }, [leave, navigation]);

  // Opened from a magnifying glass, so the field is what the reader came
  // for: it takes focus once the screen has arrived, and not again when the
  // reader comes back from a task they found.
  const arrived = useRef(false);
  useEffect(
    () =>
      navigation.addListener("transitionEnd", (event) => {
        if (event.data.closing || arrived.current) return;
        arrived.current = true;
        searchBar.current?.focus();
      }),
    [navigation],
  );

  return (
    <Gated gate={hostClient === null ? <DeploymentGate deploymentId={deploymentId} /> : null}>
      {hostClient === null ? null : (
        <Screen edgeToEdge>
          <View style={styles.list}>
            <TasksPane
              deploymentId={deploymentId}
              hostClient={hostClient}
              onNewTask={newTask}
              onOpenTask={openTask}
              query={query}
            />
          </View>
        </Screen>
      )}
    </Gated>
  );
}

const styles = StyleSheet.create({
  list: { flex: 1 },
});
