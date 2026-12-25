import { useCompanyEnded, useCompanyHeld, companyWords } from "@opensteer/client/company";
import type { HostClient } from "@opensteer/client/host";
import { useNavigation } from "@react-navigation/native";
import type { ReactNode } from "react";
import { ComposerNotice } from "../thread/composer-notice.js";
import { useStandingPopUp } from "../ui/pop-up.js";

/** Above a message box while the company holds new work, or asks to be joined again. */
export function CompanyHeldNotice(props: {
  readonly deploymentId: string;
  readonly hostClient: HostClient;
}): ReactNode {
  const held = useCompanyHeld(props.hostClient);
  const navigation = useNavigation();
  if (!held) return null;
  const { action, check, checking, detail, title } = held;
  const { deploymentId } = props;
  const way =
    action === "check"
      ? { label: checking ? companyWords.checking : companyWords.checkNow, onPress: check }
      : action === "join"
        ? {
            label: companyWords.joinAgain,
            onPress: () => navigation.navigate("SettingsCompany", { deploymentId }),
          }
        : null;
  return (
    <ComposerNotice action={way} icon="clock" tone="waiting">
      {detail ? `${title}. ${detail}` : title}
    </ComposerNotice>
  );
}

/** A company joined by choice ended access: said until the person puts it away. */
export function CompanyEndedNotice(props: { readonly hostClient: HostClient }): ReactNode {
  const ended = useCompanyEnded(props.hostClient);
  useStandingPopUp(
    "company-ended",
    ended && { title: ended.name, detail: ended.detail, onClose: ended.putAway },
  );
  return null;
}
