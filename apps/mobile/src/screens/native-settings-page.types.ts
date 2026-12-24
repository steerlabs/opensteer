import type { ReactElement } from "react";
import type { RowMark } from "../ui/integration-icon.js";
import type { SentencePart } from "../ui/sentence-parts.js";
import type { SymbolName } from "../ui/symbol.js";

/** Meaning colours only: green working, red broken, amber asking, grey off. */
export type NativeSettingsTone = "neutral" | "good" | "attention" | "bad";

export interface NativeSettingsStep {
  readonly label: string;
  readonly state: "done" | "current" | "pending" | "failed";
}

export interface NativeSettingsAction {
  readonly label: string;
  readonly destructive?: boolean;
  readonly onPress: () => void;
}

export type NativeSettingsRow = {
  /** The row is inside the opened one above it: it starts under that one's name, past its mark. */
  readonly inside?: boolean;
} & (
  | {
      readonly kind: "content";
      readonly key: string;
      readonly label: string;
      readonly content: ReactElement;
    }
  | {
      readonly key: string;
      readonly kind: "chips";
      readonly disabled?: boolean;
      readonly label: string;
      readonly value: string;
      readonly choices: readonly { readonly value: string; readonly label: string }[];
      readonly onChange: (value: string) => void;
      /** Open as a menu from a row naming the choice, so the label stays beside it. */
      readonly menu?: boolean;
      /**
       * The row is about a thing, with the choice a menu beside its name. Tapping it opens the
       * thing's page, or its other choices in place; nothing where there is no more to it.
       */
      readonly thing?: {
        readonly mark: RowMark;
        readonly detail: string | null;
        /** The choice is the usual answer, drawn quieter so the others stand out. */
        readonly quiet: boolean;
        readonly onOpen?: () => void;
        /** Its other choices open in place, under the row. */
        readonly expanded?: boolean;
      };
    }
  | {
      /** One of several choices that each need a line of their own, such as a mode. */
      readonly key: string;
      readonly kind: "choice";
      readonly label: string;
      readonly detail?: string;
      readonly selected: boolean;
      /** Its name read aloud, where the label alone doesn't say what it is a choice of. */
      readonly spoken?: string;
      /** Several may be chosen at once: a checkbox where the platform draws one. */
      readonly multiple?: boolean;
      readonly disabled?: boolean;
      readonly onPress: () => void;
    }
  | {
      readonly key: string;
      readonly kind: "text";
      readonly label: string;
      /**
       * The label as words and addresses, where it is a sentence holding addresses among its
       * words (`sentenceWith`): each address drawn as one, the sentence read as `label`.
       */
      readonly labelParts?: readonly SentencePart[];
      readonly detail?: string;
      /**
       * Which of its words is an email address, a host or a URL (`isAddress`): the row draws it as
       * one, whole and wrapping only at its joints, and reads it aloud and copies it as it is.
       */
      readonly addressIn?: "label" | "detail";
      /** Words about the rows beside them, never a row to tap: a small heading, or a note. */
      readonly role?: "heading" | "note";
      /** A person's round initial, leading an identity row. */
      readonly initial?: string;
      /** A React Native view leading an identity row, such as a person's avatar picture. */
      readonly lead?: ReactElement;
    }
  | {
      readonly key: string;
      readonly kind: "status";
      readonly tone: NativeSettingsTone;
      readonly label: string;
      /** Something to read or copy under the status, such as an address. */
      readonly detail?: string;
      /**
       * Which of its words is an email address, a host or a URL (`isAddress`): the row draws it as
       * one, whole and wrapping only at its joints, and reads it aloud and copies it as it is.
       */
      readonly addressIn?: "label" | "detail";
      readonly steps?: readonly NativeSettingsStep[];
    }
  | {
      /** The one main action on a screen, drawn as a filled button. */
      readonly key: string;
      readonly kind: "primary";
      readonly label: string;
      readonly disabled?: boolean;
      /** Let a form keep its action visible while the list scrolls above the keyboard. */
      readonly pinned?: boolean;
      readonly onPress: () => void;
    }
  | {
      readonly key: string;
      readonly kind: "button";
      readonly label: string;
      readonly detail?: string;
      /**
       * Which of its words is an email address, a host or a URL (`isAddress`): the row draws it as
       * one, whole and wrapping only at its joints, and reads it aloud and copies it as it is.
       */
      readonly addressIn?: "label" | "detail";
      /** Its detail is an ID, never changed by a break: one line, cut off where it is too long. */
      readonly oneLine?: boolean;
      /** A word at the row's end, how the thing stands: "Off". */
      readonly value?: string;
      /** What a tap does, at the row's end as its button: "Turn on". `spoken` says of what. */
      readonly acts?: string;
      /** The whole row read aloud, where its words alone don't say what it does. */
      readonly spoken?: string;
      /** The row opens a page about this thing rather than acting at once. */
      readonly opens?: boolean;
      /** Inline disclosure, with its state announced by both platforms. */
      readonly expanded?: boolean;
      /** The integration or plugin whose mark leads the row. */
      readonly mark?: RowMark;
      /** A system or product icon leading the row. */
      readonly symbol?: SymbolName;
      /** A React Native view that leads the row, such as an agent's mark. */
      readonly lead?: ReactElement;
      readonly disabled?: boolean;
      readonly destructive?: boolean;
      /** Amber detail for a thing that needs the person, such as a Device that is asleep. */
      readonly tone?: "attention";
      readonly onPress: () => void;
      readonly actions?: readonly NativeSettingsAction[];
    }
  | {
      readonly key: string;
      readonly kind: "toggle";
      readonly label: string;
      /** Its name read aloud, where the label alone doesn't say what it switches. */
      readonly spoken?: string;
      readonly detail?: string;
      readonly disabled?: boolean;
      /** The thing it switches: its mark leads the row. */
      readonly mark?: RowMark;
      /** Its other choices, which a tap beside the switch opens in place, under the row. */
      readonly more?: { readonly expanded: boolean; readonly onOpen: () => void };
      /** Null while the value was never loaded: a track with no knob, never "off". */
      readonly value: boolean | null;
      readonly onChange: (value: boolean) => void;
    }
  | {
      /** A row whose content never arrived, drawn still in its real shape. */
      readonly key: string;
      readonly kind: "placeholder";
      /** Read aloud for the still bars. */
      readonly label: string;
    }
  | {
      readonly key: string;
      readonly kind: "input";
      readonly label: string;
      readonly secure?: boolean;
      /** An address, an ID or a code: never corrected, spell-checked or capitalized. */
      readonly verbatim?: boolean;
      readonly value: string;
      readonly onChange: (value: string) => void;
      /** Return on the keyboard, where the platform reports it. */
      readonly onSubmit?: () => void;
    }
);
/** A section's last line: a note, or the answer to an action in it, with one link such as Check. */
export interface NativeSettingsFooter {
  readonly text: string;
  readonly tone?: "danger" | undefined;
  readonly link?: { readonly label: string; readonly onPress: () => void } | null | undefined;
}
export interface NativeSettingsSection {
  readonly key: string;
  readonly title: string;
  readonly rows: readonly NativeSettingsRow[];
  readonly collapsed?: boolean;
  /** One sentence under the group; `danger` when it says what went wrong. */
  readonly footer?: NativeSettingsFooter;
}
export interface NativeSettingsPageProps {
  readonly sheet?: {
    readonly title: string;
    readonly onClose: () => void;
    /** It goes, with what it holds still in it, and calls this once it is away. */
    readonly onGone?: (() => void) | undefined;
  };
  readonly sections: readonly NativeSettingsSection[];
  readonly search?: {
    readonly value: string;
    readonly onChange: (value: string) => void;
    /** What the field asks for. */
    readonly prompt: string;
    /** The page's title, where the field brings its own bar (iOS). */
    readonly title: string;
    /**
     * The page Back returns to, which that bar's back control names (iOS). Android keeps the
     * stack's own bar and its back.
     */
    readonly returnsTo: string;
  };
}
