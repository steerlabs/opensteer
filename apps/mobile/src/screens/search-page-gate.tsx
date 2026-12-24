import { useNavigation } from "@react-navigation/native";
import { useLayoutEffect, type ReactNode } from "react";
import { Platform } from "react-native";
import { DeploymentGate } from "./deployment-gate.js";

/**
 * The gate in the place of a page with its own search. On iOS that page brings its whole bar and
 * the stack's is hidden (`navigation.tsx`), so while the gate stands the stack's is there instead,
 * with the title and the way back.
 */
export function SearchPageGate(props: { readonly deploymentId: string }): ReactNode {
  const navigation = useNavigation();
  useLayoutEffect(() => {
    if (Platform.OS !== "ios") return undefined;
    navigation.setOptions({ headerShown: true });
    return () => navigation.setOptions({ headerShown: false });
  }, [navigation]);
  return <DeploymentGate deploymentId={props.deploymentId} />;
}
