import { useCompanyEnded, useCompanyHeld, companyWords } from "@opensteer/client/company";
import { companyPath } from "@opensteer/protocol";
import { useNavigate } from "react-router";
import { useShell } from "../app-shell.js";
import { ComposerNotice } from "../composer-notices.js";
import { useStandingPopUp } from "../pop-up.js";

/**
 * Above a message box while the company holds new work, or asks to be joined again. What is sent
 * waits and goes on by itself.
 */
export function CompanyHeldNotice() {
  const navigate = useNavigate();
  const held = useCompanyHeld(useShell().hostClient);
  if (!held) return null;
  const { action, check, checking, detail, title } = held;
  return (
    <ComposerNotice
      about="computer"
      action={
        action === "check"
          ? {
              disabled: checking,
              label: checking ? companyWords.checking : companyWords.checkNow,
              run: check,
            }
          : action === "join"
            ? { label: companyWords.joinAgain, run: () => void navigate(companyPath) }
            : null
      }
      detail={detail}
      icon={action === "join" ? "alert-circle" : "clock"}
      title={title}
      tone="waiting"
    />
  );
}

/** A company joined by choice ended access: said until the person puts it away. */
export function CompanyEndedNotice() {
  const ended = useCompanyEnded(useShell().hostClient);
  useStandingPopUp(
    "company-ended",
    ended && { title: ended.name, detail: ended.detail, onClose: ended.putAway },
  );
  return null;
}
