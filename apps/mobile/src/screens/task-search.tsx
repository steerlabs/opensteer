import { StackActions, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import type { NativeStackNavigationProp } from "@react-navigation/native-stack";
import { useCallback, useState, type ReactNode } from "react";
import { Keyboard, Pressable, StyleSheet, View } from "react-native";
import type { RootParamList } from "../navigation.js";
import { enterTopLevel } from "../top-level.js";
import { radius, space, touchTarget } from "../theme.js";
import { TasksPane } from "../threads/tasks-pane.js";
import { Gated } from "../ui/connection-gate.js";
import { GlassSurface } from "../ui/glass.js";
import { TopBandRow } from "../ui/pane.js";
import { Screen, useReadingColumn } from "../ui/screen.js";
import { SearchField } from "../ui/search-field.js";
import { Symbol } from "../ui/symbol.js";
import { DeploymentGate, useAttachedHost } from "./deployment-gate.js";

export type TaskSearchScreenProps = StaticScreenProps<{ readonly deploymentId: string }>;

/**
 * The field belongs to the same screen as its results. A native navigation-bar search controller
 * collapses its header and clears the results before the stack can pop. Here Close and Back leave
 * the whole screen together. Opening a result keeps the mounted field and query for the return.
 */
export function TaskSearchScreen(props: TaskSearchScreenProps): ReactNode {
  const { deploymentId } = props.route.params;
  const navigation = useNavigation<NativeStackNavigationProp<RootParamList>>();
  const hostClient = useAttachedHost(deploymentId);
  const column = useReadingColumn();
  const [query, setQuery] = useState("");

  const newTask = useCallback(
    (groupId: string) => {
      Keyboard.dismiss();
      enterTopLevel(navigation, { name: "Home", params: { deploymentId, groupId } });
    },
    [deploymentId, navigation],
  );
  const openTask = useCallback(
    (threadId: string, messageId?: string): void => {
      // Otherwise iOS restores the first responder over the results when we come back.
      Keyboard.dismiss();
      navigation.dispatch(
        StackActions.push("Thread", {
          deploymentId,
          threadId,
          ...(messageId ? { messageId } : {}),
        }),
      );
    },
    [deploymentId, navigation],
  );

  const leave = (): void => {
    if (!navigation.isFocused() || !navigation.canGoBack()) return;
    Keyboard.dismiss();
    navigation.goBack();
  };

  return (
    <Screen edgeToEdge>
      <TopBandRow gap={{ above: space[6], below: space[8] }}>
        <View style={[column, styles.bar]}>
          <SearchField
            autoFocus
            label="Search tasks"
            onChange={setQuery}
            placeholder="Search tasks"
            style={styles.field}
            value={query}
          />
          <Pressable
            accessibilityLabel="Close search"
            accessibilityRole="button"
            onPress={leave}
            style={({ pressed }) => pressed && styles.pressed}
          >
            <GlassSurface interactive shape="capsule" style={styles.close}>
              <Symbol name="xmark" size={18} weight="medium" />
            </GlassSurface>
          </Pressable>
        </View>
      </TopBandRow>
      <Gated
        gate={
          hostClient === null ? <DeploymentGate deploymentId={deploymentId} paddingTop={0} /> : null
        }
      >
        {hostClient === null ? null : (
          <TasksPane
            deploymentId={deploymentId}
            hostClient={hostClient}
            onNewTask={newTask}
            onOpenTask={openTask}
            query={query}
          />
        )}
      </Gated>
    </Screen>
  );
}

const styles = StyleSheet.create({
  bar: { flexDirection: "row", alignItems: "center", gap: space[10], paddingHorizontal: space[16] },
  field: { flex: 1, borderRadius: radius.full },
  close: {
    alignItems: "center",
    justifyContent: "center",
    height: touchTarget,
    width: touchTarget,
  },
  pressed: { opacity: 0.65 },
});
