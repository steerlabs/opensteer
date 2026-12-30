import { agentWords } from "@opensteer/client/host";

/** How the code field reads, on both platforms. */
export const agentAuthorizationCode = {
  label: agentWords("consent.code.label"),
  placeholder: agentWords("consent.code.placeholder"),
  warning: agentWords("consent.code.warning"),
} as const;
import type { NativeSettingsSection } from "./native-settings-page.types.js";

export const agentAuthorizationLabelLimit = 120;

export type AgentAuthorizationFormProps =
  | { readonly kind: "loading" }
  | {
      /** It can't be reviewed: expired, answered elsewhere, or not read. The flow's Cancel leaves it. */
      readonly kind: "failed";
      readonly title: string;
      readonly detail: string;
      readonly onRetry: (() => void) | null;
    }
  | {
      /**
       * Answered here for a sign-in another browser started: that page finishes it by itself,
       * and this one says so.
       */
      readonly kind: "done";
      readonly approved: boolean;
      readonly title: string;
    }
  | {
      readonly kind: "ready";
      readonly selectionInvalid?: boolean;
      readonly editing?: boolean;
      readonly warning?: string | null;
      readonly title: string;
      /** A verified agent’s mark. Unverified claims get no mark. */
      readonly mark: { readonly providerId: string | null; readonly initial: string } | null;
      /** For an unverified name. Verified origins are listed separately. */
      readonly destination: string | null;
      /**
       * Who is asking, in the Home's words: "Verified" with each origin labelled, or the name it
       * gave itself ("It calls itself …"). A null warning leaves the ordinary reminder.
       */
      readonly who: {
        readonly heading: string;
        readonly origins: readonly string[];
        readonly verified: boolean;
        readonly warning: string | null;
      };
      /** More than one sign-in says it is this agent: go by the code. */
      readonly sameAgent: string | null;
      /**
       * The six digits shown where the sign-in started, typed here: this app never started one,
       * so it always asks. `error` says a code didn't match.
       */
      readonly code: {
        readonly value: string;
        readonly prompt: string;
        readonly error: string | null;
        readonly onChange: (value: string) => void;
      };
      /** What it can use and its safety mode, as Settings rows. */
      readonly sections: readonly NativeSettingsSection[];
      readonly label: string;
      readonly onLabel: (label: string) => void;
      readonly finePrint: string;
      readonly allowAgain: boolean;
      readonly busy: "allow" | "deny" | null;
      readonly error: string | null;
      /** Said beside Allow after the Home refused it because the agent's verification changed. */
      readonly notice: string | null;
      readonly onAllow: () => void;
      readonly onDeny: () => void;
    };
