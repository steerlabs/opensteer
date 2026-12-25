import { buildMobileThreadDeepLink, DeploymentIdSchema, ThreadIdSchema } from "@opensteer/core";
import * as Clipboard from "expo-clipboard";
import * as Haptics from "expo-haptics";
import { Alert } from "react-native";

/** Puts a task's own link on the clipboard. */
export async function copyThreadLink(deploymentId: string | null, threadId: string): Promise<void> {
  try {
    await Clipboard.setStringAsync(
      buildMobileThreadDeepLink({
        deploymentId: DeploymentIdSchema.parse(deploymentId),
        requestId: null,
        threadId: ThreadIdSchema.parse(threadId),
      }),
    );
  } catch {
    Alert.alert("Link not copied", "This task's link could not be put on the clipboard.");
    return;
  }
  void Haptics.selectionAsync();
}
