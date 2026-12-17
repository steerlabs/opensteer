import { useNavigation } from "@react-navigation/native";
import type { ReactNode } from "react";
import { cantWakeLabel } from "../computers/asleep-words.js";
import { QuietButton } from "./primitives.js";

/**
 * "Can't wake it?" under "{computer} is asleep": opens a short sheet of what to try
 * (`AsleepTips`). Quiet, so Try again stays the screen's one way on.
 */
export function CantWake(props: { readonly name: string | null }): ReactNode {
  const navigation = useNavigation();
  return (
    <QuietButton
      label={cantWakeLabel}
      onPress={() => navigation.navigate("AsleepTips", { name: props.name })}
      tone="soft"
    />
  );
}
