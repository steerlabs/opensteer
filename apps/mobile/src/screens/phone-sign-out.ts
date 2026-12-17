import { clientDisplayName } from "@opensteer/client/feedback";
import { Alert } from "react-native";
import { thisPhoneNoun } from "../computers/phone-noun.js";
import { phoneSignsOut } from "./device-page-model.js";

export interface PhoneSignOutWords {
  readonly title: string;
  readonly detail: string;
  readonly cancel: string;
  readonly confirm: string;
}

/**
 * The one question before this phone signs out of the account, wherever it is asked. Signing out
 * takes this phone off your devices, unless screen control is set up on it, and deletes nothing:
 * the agents keep running on the computer they run on, named when the phone knows its name.
 */
export function phoneSignOutWords(
  computerName: string | null | undefined,
  noun: "iPhone" | "phone" = thisPhoneNoun,
): PhoneSignOutWords {
  return {
    title: `Sign out of Opensteer on this ${noun}?`,
    detail: `${phoneSignsOut(noun)} Your agents keep running on ${clientDisplayName(computerName)}.`,
    cancel: "Cancel",
    confirm: "Sign out",
  };
}

/**
 * Asks before signing this phone out, in the platform's own alert. Signing out deletes nothing,
 * so its button is not the destructive red.
 */
export function confirmPhoneSignOut(
  computerName: string | null | undefined,
  onSignOut: () => void,
): void {
  const words = phoneSignOutWords(computerName);
  Alert.alert(words.title, words.detail, [
    { style: "cancel", text: words.cancel },
    { onPress: onSignOut, text: words.confirm },
  ]);
}
