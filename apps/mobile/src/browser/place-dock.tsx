import { memo, useEffect, useRef, type ReactNode } from "react";
import { AccessibilityInfo } from "react-native";
import type { NativeMenuOption } from "../thread/composer-menu.js";
import type { BrowserExit } from "../top-level.js";
import {
  standingSentence,
  standingWords,
  type PlaceStanding,
  type RankedPlaceAgents,
} from "./place-agents.js";
import { usePlaceDock, type PlaceChat } from "./place-bar.js";
import { ToolbarButton, ToolbarGroup } from "./toolbar.js";

/** Where the chat button goes: back to what opened the place, to who is in it, or to a new task. */
type ChatTap = "agents" | "ask" | "conversation" | "done";

const anyone = (here: RankedPlaceAgents) => here.agents.length > 0 || here.unnamedActing;

function chatTap(exit: BrowserExit, here: RankedPlaceAgents): ChatTap {
  if (exit !== "new-task") return exit;
  return anyone(here) ? "agents" : "ask";
}

/** Who is in the place, as the button's name says it, or null for nobody. */
function whoIsHere(here: RankedPlaceAgents): string | null {
  const [lead, ...others] = here.agents;
  if (lead === undefined) return here.unnamedActing ? "Agent working here" : null;
  const more = others.length > 0 ? `, and ${others.length} more` : "";
  return `${lead.title}, ${standingWords(lead.standing)}${more}`;
}

const standingWord: Readonly<Record<PlaceStanding, string>> = {
  acting: "Working",
  holding: "Agent",
  "needs-you": "Asking",
};

/**
 * The one way from a place to chat, beside Tabs in the tab dock's own spot: back to the
 * conversation the place was opened from, else to who is in it, else a new task about it. An agent
 * here shows as a dot on the bubble. The place's menu offers whatever the tap does not
 * (`useChatChoices`).
 */
const ChatButton = memo(function ChatButton(props: {
  readonly chat: PlaceChat;
  readonly here: RankedPlaceAgents;
  /** A wide bar has room to say what the tap does, or what the agent is doing. */
  readonly wide: boolean;
}): ReactNode {
  const { chat, here, wide } = props;
  const lead = here.agents[0] ?? null;
  const sentence = lead === null ? null : standingSentence(lead);
  const said = lead === null || sentence === null ? null : `${lead.key}:${lead.standing}`;
  const announced = useRef<string | null>(null);
  useEffect(() => {
    if (sentence !== null && announced.current !== said)
      void AccessibilityInfo.announceForAccessibility(sentence);
    announced.current = said;
  }, [said, sentence]);

  const tap = chatTap(chat.exit, here);
  if (tap === "done")
    return (
      <ToolbarButton
        accessibilityHint="Leaves this tab open"
        label="Done"
        onPress={chat.onLeave}
        symbol="checkmark"
        testID="place-chat"
        word={wide ? "Done" : null}
      />
    );
  const who = whoIsHere(here);
  const standing = lead?.standing ?? (here.unnamedActing ? "acting" : null);
  const face = {
    agents: {
      hint: "Shows who is in this tab, or starts a new task about it",
      label: `${who ?? ""}. In this tab`,
      onPress: chat.onShowAgents,
      word: "Agent",
    },
    ask: {
      hint: "Starts a new task about this tab",
      label: "Ask",
      onPress: chat.onAsk,
      word: "Ask",
    },
    conversation: {
      hint: "Leaves this tab open",
      label: who === null ? "Current task" : `Current task. ${who}`,
      onPress: chat.onLeave,
      word: "Chat",
    },
  }[tap];
  return (
    <ToolbarButton
      accessibilityHint={face.hint}
      label={face.label}
      onPress={face.onPress}
      standing={standing}
      symbol="bubble.left"
      testID="place-chat"
      word={wide ? (standing === null ? face.word : standingWord[standing]) : null}
    />
  );
});

/**
 * What every place's bar ends with, in the tab dock's spot and its order: chat, then Tabs. Neither
 * ever gives way to a narrow bar. Upright on iPhone Duo's rail; on a wide bar each stands alone,
 * chat with a word beside it.
 */
export function ToolbarDock(props: {
  readonly axis: "horizontal" | "vertical";
  readonly here: RankedPlaceAgents;
  readonly wide: boolean;
}): ReactNode {
  const { chat, tabs } = usePlaceDock();
  if (chat === null) return tabs;
  const button = <ChatButton chat={chat} here={props.here} wide={props.wide} />;
  return props.wide ? (
    <>
      {button}
      {tabs}
    </>
  ) : (
    <ToolbarGroup accessibilityLabel="Chat and tabs" axis={props.axis}>
      {button}
      {tabs}
    </ToolbarGroup>
  );
}

/** What the chat button's tap does not do, for the place's menu: ask about it, or who is here. */
export function useChatChoices(here: RankedPlaceAgents, askLabel: string): NativeMenuOption[] {
  const { chat } = usePlaceDock();
  if (chat === null) return [];
  const tap = chatTap(chat.exit, here);
  return [
    ...(anyone(here) && tap !== "agents"
      ? [
          {
            icon: "person" as const,
            id: "agents",
            label: "In this tab",
            onPress: chat.onShowAgents,
          },
        ]
      : []),
    ...(tap === "ask"
      ? []
      : [{ icon: "bubble.left" as const, id: "ask", label: askLabel, onPress: chat.onAsk }]),
  ];
}
