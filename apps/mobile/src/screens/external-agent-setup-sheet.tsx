import * as Clipboard from "expo-clipboard";
import { agentUseWords as words } from "@opensteer/client/access";
import {
  accessTokenSetup,
  agentSentence,
  agentWords,
  chatgptSetup,
  connectAddress,
  connectAgent,
  connectBlocked,
  connectTiles,
  moreAgents,
  phoneSentence,
  setupCard,
  setupPrompt,
  tryItPrompt,
  type ExternalAgentsReach,
  type SentencePart,
  type SetupCard,
} from "@opensteer/client/host";
import { useAddressSetup, type AddressSetup } from "@opensteer/client/react";
import { useEffect, useState, type ReactNode } from "react";
import {
  ActivityIndicator,
  AppState,
  Linking,
  Pressable,
  Share,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { color, material, radius, space } from "../theme.js";
import { AppText, CodeBlock, PrimaryButton, SecondaryButton } from "../ui/primitives.js";
import { Sheet } from "../ui/sheet.js";
import { Symbol } from "../ui/symbol.js";
import { ExternalAgentMark } from "./external-agent-mark.js";
import type { ConnectPicked } from "./settings-external-agents-controller.js";

/** The phone leaves out Command: a terminal command is rarely run from a phone. */
export type ConnectSheetTab = "agent" | "prompt" | "url" | "token";
const tabs: readonly ConnectSheetTab[] = ["agent", "prompt", "url", "token"];

/**
 * Connect an agent, on the phone: the same tabs, tiles, setup cards and token as the web's
 * dialog, from the same client data. Starting a connection tells the Home this agent's sign-in is
 * expected (`onExpect`); that sign-in then opens its consent screen (the page does that). What
 * else changes while it is open: a sign-in nobody chose, to review; an app that reached
 * Opensteer without signing in, with a token to offer; and the new connection.
 */
export function ConnectAgentSheet(props: {
  readonly open: boolean;
  readonly reach: ExternalAgentsReach;
  readonly tab: ConnectSheetTab;
  readonly onTab: (tab: ConnectSheetTab) => void;
  readonly picked: ConnectPicked;
  readonly onPick: (picked: ConnectPicked) => void;
  /** The address the chosen agent (or a generic client) uses; null while there is none. */
  readonly address: string | null;
  /** The connection this sheet was waiting for, once it exists. */
  readonly connected: { readonly label: string } | null;
  /** The company takes no agents from outside: said in place of how to connect one. */
  readonly refused: string | null;
  /** Something was copied or opened: the sheet waits for the agent to ask. */
  readonly waiting: boolean;
  /** A sign-in that arrived while it was open without being expected, to review. */
  readonly arrived: { readonly name: SentencePart; readonly onReview: () => void } | null;
  /** An app reached Opensteer and didn't sign in; its name when Opensteer knows it. */
  readonly quiet: { readonly name: string | null } | null;
  readonly onAI: () => void;
  /** Runs when the person starts connecting, before leaving for the agent. */
  readonly onExpect: (agentId: string | null) => void;
  readonly onUseToken: (name: string | null) => void;
  /**
   * The token made here, shown once. The page holds it, so no tab, sign-in or refresh replaces
   * it: only Done or closing the sheet does.
   */
  readonly made: { readonly token: string; readonly url: string } | null;
  /** The name of the newly created token connection once it makes its first MCP call. */
  readonly madeConnected?: string | null;
  readonly onClose: () => void;
  /**
   * Opens Account, where Sign in is: null while Opensteer's own computer is signed in and
   * connecting by itself, when there is nothing to press.
   */
  readonly onSignIn: (() => void) | null;
}): ReactNode {
  const { reach } = props;
  const [advanced, showAdvanced] = useState(false);
  const showTabs = advanced || props.tab !== "agent";
  const paste = useAddressSetup(
    props.open && props.tab === "agent" ? props.picked : null,
    props.address,
    Clipboard.setStringAsync,
  );
  const { returned } = paste;
  useEffect(() => {
    if (!props.open) return;
    const listener = AppState.addEventListener("change", (state) => {
      if (state === "active") returned();
    });
    return () => listener.remove();
  }, [props.open, returned]);
  return (
    <Sheet onClose={props.onClose} open={props.open} title={agentWords("agents.connect.title")}>
      {!props.open ? null : (
        <View style={styles.body}>
          {props.made !== null ? (
            <>
              <TokenReveal
                connected={props.madeConnected ?? null}
                token={props.made.token}
                url={props.made.url}
              />
              <PrimaryButton label={agentWords("agents.connect.done")} onPress={props.onClose} />
            </>
          ) : props.connected !== null ? (
            <Connected label={props.connected.label} />
          ) : props.refused !== null ? (
            <AppText role="body">{props.refused}</AppText>
          ) : reach.kind === "off" && reach.thisComputer === null ? (
            <SignIn onSignIn={props.onSignIn} />
          ) : (
            <>
              {reach.kind === "connecting" ? (
                <View accessibilityLiveRegion="polite" style={styles.status}>
                  <ActivityIndicator color={color.muted} size="small" />
                  <AppText role="secondary" style={styles.grow} tone="muted">
                    {agentWords("remoteAccess.strip.healing")}
                  </AppText>
                </View>
              ) : reach.kind === "off" ? (
                <View accessibilityLiveRegion="polite" style={styles.status}>
                  <Symbol name="globe" size={14} tint={color.muted} />
                  <AppText role="secondary" style={styles.grow} tone="muted">
                    {agentWords("agents.connect.offLocal")}
                  </AppText>
                  {props.onSignIn ? (
                    <SecondaryButton
                      compact
                      label={agentWords("remoteAccess.strip.signIn")}
                      onPress={props.onSignIn}
                    />
                  ) : (
                    <ActivityIndicator color={color.muted} size="small" />
                  )}
                </View>
              ) : null}
              {!showTabs && !props.picked ? (
                <View style={styles.stack}>
                  {(["claude", "chatgpt"] as const).map((id) => {
                    const agent = connectAgent(id)!;
                    const address = connectAddress(agent, reach);
                    const action = address ? setupCard(id, address).action : null;
                    if (!action) return null;
                    return (
                      <Pressable
                        key={id}
                        accessibilityRole="button"
                        accessibilityLabel={
                          action.kind === "link" ? "Open Claude’s site" : agent.name
                        }
                        onPress={() => {
                          if (action.kind !== "link") return props.onPick(id);
                          props.onExpect(id);
                          void Linking.openURL(action.href).catch(() => undefined);
                        }}
                        style={({ pressed }) => [styles.provider, pressed && styles.tilePressed]}
                      >
                        <ExternalAgentMark agentId={id} providerId={null} size={32} />
                        <AppText role="bodyMedium" style={styles.grow}>
                          {agent.name}
                        </AppText>
                        <Symbol
                          name={action.kind === "link" ? "arrow.up.right" : "chevron.right"}
                          size={16}
                          tint={color.muted}
                        />
                      </Pressable>
                    );
                  })}
                  {props.address && !(reach.kind === "ready" && reach.reach === "internet") ? (
                    <CodeBlock
                      label={words.otherAgent}
                      text={props.address}
                      onCopy={() => props.onExpect(null)}
                    />
                  ) : null}
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={words.another}
                    style={styles.provider}
                    onPress={() => showAdvanced(true)}
                  >
                    <View style={styles.grow}>
                      <AppText role="bodyMedium">{words.another}</AppText>
                      <AppText role="secondary" tone="soft">
                        {words.anotherDetail}
                      </AppText>
                    </View>
                    <Symbol name="chevron.right" size={16} tint={color.muted} />
                  </Pressable>
                </View>
              ) : (
                <>
                  {showTabs ? (
                    <>
                      <BackRow
                        label={agentWords("agents.connect.back")}
                        onPress={() => {
                          props.onPick(null);
                          props.onTab("agent");
                          showAdvanced(false);
                        }}
                      />
                      <View accessibilityRole="tablist" style={styles.tabs}>
                        {tabs.map((id) => (
                          <Pressable
                            accessibilityLabel={
                              id === "token"
                                ? agentWords("agents.connect.tab.tokenLabel")
                                : undefined
                            }
                            accessibilityRole="tab"
                            accessibilityState={{ selected: props.tab === id }}
                            key={id}
                            onPress={() => props.onTab(id)}
                            style={[styles.tab, props.tab === id && styles.tabChosen]}
                          >
                            <AppText
                              role="secondaryMedium"
                              tone={props.tab === id ? "default" : "muted"}
                            >
                              {agentWords(`agents.connect.tab.${id}`)}
                            </AppText>
                          </Pressable>
                        ))}
                      </View>
                    </>
                  ) : null}
                  {props.tab === "agent" ? (
                    <AgentTab
                      paste={paste}
                      pending={!!props.arrived || !!props.quiet}
                      address={props.address}
                      onAI={props.onAI}
                      onExpect={props.onExpect}
                      onPick={props.onPick}
                      onSignIn={props.onSignIn}
                      onUseToken={() => props.onUseToken(null)}
                      picked={props.picked}
                      reach={reach}
                    />
                  ) : props.tab === "prompt" ? (
                    <Panel lead={agentWords("agents.connect.prompt.lead")}>
                      {props.address ? (
                        <CodeBlock
                          label={agentWords("agents.connect.copyPrompt")}
                          onCopy={() => props.onExpect(null)}
                          text={setupPrompt(props.address)}
                        />
                      ) : (
                        <Placeholder />
                      )}
                    </Panel>
                  ) : (
                    <Panel lead={agentWords("agents.connect.url.lead")}>
                      {props.address ? (
                        <CodeBlock
                          label={agentWords("agents.connect.address")}
                          onCopy={() => props.onExpect(null)}
                          text={props.address}
                        />
                      ) : (
                        <Placeholder />
                      )}
                    </Panel>
                  )}
                </>
              )}
              <Status
                arrived={props.arrived}
                onUseToken={() => props.onUseToken(props.quiet?.name ?? null)}
                product={
                  props.tab === "agent" && props.picked && props.picked !== "more"
                    ? (connectAgent(props.picked)?.name ?? null)
                    : null
                }
                quiet={props.quiet}
                waiting={props.waiting && !paste.retry && !paste.showOpen && !paste.copying}
              />
            </>
          )}
        </View>
      )}
    </Sheet>
  );
}

function AgentTab(props: {
  readonly paste: AddressSetup;
  readonly pending: boolean;
  readonly onAI: () => void;
  readonly address: string | null;
  readonly picked: ConnectPicked;
  readonly reach: ExternalAgentsReach;
  readonly onPick: (picked: ConnectPicked) => void;
  readonly onExpect: (agentId: string | null) => void;
  readonly onSignIn: (() => void) | null;
  readonly onUseToken: () => void;
}): ReactNode {
  const { picked, reach } = props;
  if (picked === null || picked === "more")
    return (
      <View style={styles.stack}>
        {picked === "more" ? (
          <BackRow label={agentWords("agents.connect.back")} onPress={() => props.onPick(null)} />
        ) : null}
        <View style={styles.tiles}>
          {(picked === "more" ? moreAgents : connectTiles).map((agent) => (
            <View key={agent.id} style={styles.tileCell}>
              <Pressable
                accessibilityLabel={agent.name}
                accessibilityRole="button"
                accessibilityState={{ disabled: reach.kind === "loading" }}
                disabled={reach.kind === "loading"}
                onPress={() => props.onPick(agent.id as ConnectPicked)}
                style={({ pressed }) => [styles.tile, pressed && styles.tilePressed]}
              >
                <ExternalAgentMark agentId={agent.id} providerId={null} size={40} />
                <AppText numberOfLines={1} role="caption" tone="soft">
                  {agent.name}
                </AppText>
                {connectBlocked(agent, reach) ? (
                  <View style={styles.lock}>
                    <Symbol name="lock" size={12} tint={color.muted} />
                  </View>
                ) : null}
              </Pressable>
            </View>
          ))}
        </View>
      </View>
    );
  const agent = connectAgent(picked)!;
  const blocked = connectBlocked(agent, reach);
  const card = props.address ? setupCard(picked, props.address) : null;
  const expect = () => props.onExpect(card?.expectsSignIn ? agent.id : null);
  const chatgpt = picked === "chatgpt";
  const { paste } = props;
  const status = paste.status(agent.name);
  const open = card?.action.kind === "address" ? card.action.open : null;
  return (
    <View style={styles.stack}>
      <BackRow
        label={agentWords("agents.connect.back")}
        onPress={() => props.onPick(moreAgents.some(({ id }) => id === picked) ? "more" : null)}
      />
      <View style={styles.cardHead}>
        <ExternalAgentMark agentId={agent.id} providerId={null} size={40} />
        <AppText role="title">{agent.name}</AppText>
      </View>
      {blocked !== null ? (
        <View style={styles.stack}>
          <AppText role="secondary" tone="soft">
            {agentWords("agents.connect.lockedOff", { product: agent.name })}
          </AppText>
          <View style={styles.start}>
            {props.onSignIn ? (
              <SecondaryButton
                compact
                label={agentWords("remoteAccess.strip.signIn")}
                onPress={props.onSignIn}
              />
            ) : (
              <AppText role="secondary" tone="muted">
                {agentWords("remoteAccess.strip.turningOn")}
              </AppText>
            )}
          </View>
        </View>
      ) : card === null ? (
        <Placeholder />
      ) : (
        <>
          {chatgpt && <AppText role="body">{chatgptSetup.plans}</AppText>}
          {card.action.kind === "address" ? (
            <View style={styles.stack}>
              <AppText role="caption" tone="muted">
                {agentWords("agents.connect.address")}
              </AppText>
              <AppText role="secondary" selectable>
                {card.action.value}
              </AppText>
            </View>
          ) : (
            <Step number={1}>
              <SetupAction action={card.action} name={agent.name} onExpect={expect} />
            </Step>
          )}
          {card.action.kind === "address" && !props.pending && (
            <View accessibilityLiveRegion="polite" style={styles.stack}>
              {status ? <AppText role="bodyMedium">{status}</AppText> : null}
              {paste.showOpen && open ? (
                <PrimaryButton
                  label={open.label}
                  onPress={() => {
                    paste.open(expect);
                    void Linking.openURL(open.href).catch(paste.returned);
                  }}
                />
              ) : !paste.away ? (
                <PrimaryButton
                  label={paste.label}
                  disabled={paste.copying}
                  onPress={() => {
                    if (card.action.kind === "address") void paste.copy(card.action, expect);
                  }}
                />
              ) : null}
            </View>
          )}
          {chatgpt && <AppText role="body">{chatgptSetup.afterCopy}</AppText>}
          {card.steps.map((step, index) => (
            <Step key={step} number={index + (card.action.kind === "address" ? 1 : 2)}>
              <AppText role="body">{step}</AppText>
            </Step>
          ))}
          {chatgpt && <AppText role="body">{chatgptSetup.warning}</AppText>}
          {card.note ? (
            <Note card={card} onAI={chatgpt ? props.onAI : null} onUseToken={props.onUseToken} />
          ) : null}
        </>
      )}
    </View>
  );
}

function SetupAction(props: {
  readonly action: Exclude<SetupCard["action"], { kind: "address" }>;
  readonly name: string;
  readonly onExpect: () => void;
}): ReactNode {
  const { action } = props;
  if (action.kind === "link")
    return (
      <View style={styles.start}>
        <PrimaryButton
          compact
          label={action.label}
          onPress={() => {
            props.onExpect();
            void Linking.openURL(action.href).catch(() => undefined);
          }}
        />
      </View>
    );
  if (action.kind === "command")
    return (
      <CodeBlock
        label={agentWords("agents.connect.command")}
        onCopy={props.onExpect}
        text={action.value}
      />
    );
  // An app's own link is copied, never opened from here: it belongs to the computer's app.
  return (
    <View style={styles.stack}>
      <CodeBlock
        label={agentWords("agents.connect.installLink", { product: props.name })}
        onCopy={props.onExpect}
        text={action.value}
      />
      <AppText role="caption" tone="muted">
        {agentWords("agents.connect.installHint", { product: props.name })}
      </AppText>
    </View>
  );
}

/** A rarer case, folded away until asked for. */
function Note(props: {
  readonly card: SetupCard;
  readonly onAI: (() => void) | null;
  readonly onUseToken: () => void;
}): ReactNode {
  const [open, setOpen] = useState(false);
  const note = props.card.note!;
  return (
    <View style={styles.note}>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        hitSlop={space[8]}
        onPress={() => setOpen(!open)}
        style={styles.noteHead}
      >
        <Symbol name={open ? "chevron.down" : "chevron.right"} size={12} tint={color.muted} />
        <AppText role="secondary" tone="muted">
          {note.summary}
        </AppText>
      </Pressable>
      {open ? (
        <View style={styles.stack}>
          {props.onAI && (
            <AppText role="secondary" tone="soft">
              {chatgptSetup.otherPlans}
              <Text accessibilityRole="link" onPress={props.onAI} style={{ color: color.ember }}>
                Codex
              </Text>
              {chatgptSetup.account}
            </AppText>
          )}
          <AppText role="secondary" tone="soft">
            {note.body}
          </AppText>
          {props.card.tokenFallback ? (
            <View style={styles.start}>
              <SecondaryButton
                compact
                label={agentWords("agents.connect.useTokenInstead")}
                onPress={props.onUseToken}
              />
            </View>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

function Status(props: {
  readonly arrived: { readonly name: SentencePart; readonly onReview: () => void } | null;
  readonly quiet: { readonly name: string | null } | null;
  readonly waiting: boolean;
  readonly product: string | null;
  readonly onUseToken: () => void;
}): ReactNode {
  if (props.arrived)
    return (
      <View accessibilityLiveRegion="polite" style={styles.status}>
        <AppText role="secondary" style={styles.grow}>
          {phoneSentence(agentSentence("agents.connect.arrived", { agent: props.arrived.name }), {
            quoteNames: true,
          })}
        </AppText>
        <SecondaryButton
          compact
          label={agentWords("agents.connect.review")}
          onPress={props.arrived.onReview}
        />
      </View>
    );
  if (props.quiet)
    return (
      <View accessibilityLiveRegion="polite" style={styles.status}>
        <AppText role="secondary" style={styles.grow}>
          {props.quiet.name
            ? agentWords("agents.connect.quiet", { product: props.quiet.name })
            : agentWords("agents.connect.quietUnknown")}
        </AppText>
        <SecondaryButton
          compact
          label={agentWords("agents.connect.useToken")}
          onPress={props.onUseToken}
        />
      </View>
    );
  if (!props.waiting) return null;
  return (
    <View accessibilityLiveRegion="polite" style={styles.status}>
      <ActivityIndicator color={color.muted} size="small" />
      <AppText role="secondary" style={styles.grow} tone="muted">
        {props.product
          ? agentWords("agents.connect.waiting", { product: props.product })
          : agentWords("agents.connect.waitingAny")}
      </AppText>
    </View>
  );
}

function Connected(props: { readonly label: string }): ReactNode {
  return (
    <View accessibilityLiveRegion="polite" style={styles.done}>
      <Symbol name="checkmark.circle.fill" size={40} tint={color.green} />
      <AppText role="title" style={styles.center}>
        {phoneSentence(agentSentence("agents.connect.connected", { agent: { name: props.label } }))}
      </AppText>
      <View style={styles.fill}>
        <CodeBlock label={agentWords("agents.connect.tryIt")} text={tryItPrompt} />
      </View>
    </View>
  );
}

/** Opensteer isn't reachable from elsewhere: Sign in (on Account), or connecting by itself. */
function SignIn(props: { readonly onSignIn: (() => void) | null }): ReactNode {
  return (
    <View style={styles.done}>
      <View style={styles.glyph}>
        <Symbol name="globe" size={22} tint={color.text} />
      </View>
      <AppText role="title" style={styles.center}>
        {agentWords("remoteAccess.panel.title")}
      </AppText>
      <AppText role="secondary" style={styles.center} tone="muted">
        {agentWords("remoteAccess.panel.detail")}
      </AppText>
      {props.onSignIn ? (
        <PrimaryButton
          compact
          label={agentWords("remoteAccess.strip.signIn")}
          onPress={props.onSignIn}
        />
      ) : (
        <AppText role="secondary" style={styles.center} tone="muted">
          {agentWords("remoteAccess.strip.turningOn")}
        </AppText>
      )}
    </View>
  );
}

type TokenFormat = "json" | "prompt" | "command" | "raw";

/**
 * The token, once: as a config entry, a chat prompt, an installer command, or the bare token, to
 * copy or share. Shows a calm connected status once the token makes its first MCP call without
 * hiding the one-time token before Done.
 */
function TokenReveal(props: {
  readonly connected: string | null;
  readonly token: string;
  readonly url: string;
}): ReactNode {
  const [format, setFormat] = useState<TokenFormat>("json");
  const setup = accessTokenSetup(props.url, props.token);
  const text =
    format === "json"
      ? setup.json
      : format === "prompt"
        ? setup.prompt
        : format === "command"
          ? setup.command
          : setup.raw;
  return (
    <View style={[styles.stack, styles.reveal]}>
      <View style={styles.noteHead}>
        <Symbol name="key" size={14} tint={color.amber} />
        <AppText role="secondaryMedium">{agentWords("agents.token.once")}</AppText>
      </View>
      <View accessibilityRole="radiogroup" style={styles.tabs}>
        {(["json", "prompt", "command", "raw"] as const).map((id) => (
          <Pressable
            accessibilityRole="radio"
            accessibilityState={{ checked: format === id }}
            key={id}
            onPress={() => setFormat(id)}
            style={[styles.tab, format === id && styles.tabChosen]}
          >
            <AppText role="secondaryMedium" tone={format === id ? "default" : "muted"}>
              {agentWords(`agents.token.${id}`)}
            </AppText>
          </Pressable>
        ))}
      </View>
      <CodeBlock label={agentWords(`agents.token.${format}`)} text={text} />
      <View style={styles.start}>
        <SecondaryButton
          compact
          label={agentWords("agents.token.share")}
          onPress={() => void Share.share({ message: text }).catch(() => undefined)}
        />
      </View>
      {props.connected !== null ? (
        <View accessibilityLiveRegion="polite" style={[styles.status, styles.statusDone]}>
          <Symbol name="checkmark.circle.fill" size={16} tint={color.green} />
          <AppText role="secondary" style={styles.grow}>
            {phoneSentence(
              agentSentence("agents.connect.connected", { agent: { name: props.connected } }),
            )}
          </AppText>
        </View>
      ) : (
        <AppText role="secondary" tone="muted">
          {agentWords("agents.token.restartHint")}
        </AppText>
      )}
    </View>
  );
}

function Step(props: { readonly number: number; readonly children: ReactNode }): ReactNode {
  return (
    <View style={styles.step}>
      <View accessibilityElementsHidden importantForAccessibility="no" style={styles.number}>
        <AppText role="secondaryMedium" tone="soft">
          {String(props.number)}
        </AppText>
      </View>
      <View style={styles.grow}>{props.children}</View>
    </View>
  );
}

function Panel(props: { readonly lead: string; readonly children: ReactNode }): ReactNode {
  return (
    <View style={styles.stack}>
      <AppText role="secondary" tone="soft">
        {props.lead}
      </AppText>
      {props.children}
    </View>
  );
}

function BackRow(props: { readonly label: string; readonly onPress: () => void }): ReactNode {
  return (
    <Pressable
      accessibilityRole="button"
      hitSlop={space[8]}
      onPress={props.onPress}
      style={styles.noteHead}
    >
      <Symbol name="chevron.left" size={12} tint={color.ember} />
      <AppText role="secondaryMedium" tone="ember">
        {props.label}
      </AppText>
    </Pressable>
  );
}

/** Where a value goes once there is a live one to give. */
function Placeholder(): ReactNode {
  return <View style={styles.placeholder} />;
}

const styles = StyleSheet.create({
  provider: {
    ...material.plate,
    flexDirection: "row",
    gap: space[10],
    alignItems: "center",
    paddingHorizontal: space[14],
    paddingVertical: space[10],
    borderRadius: radius.md,
  },
  body: { gap: space[20], paddingHorizontal: space[20], paddingTop: space[12] },
  cardHead: { alignItems: "center", flexDirection: "row", gap: space[12] },
  center: { textAlign: "center" },
  done: { alignItems: "center", gap: space[14], paddingTop: space[8] },
  fill: { alignSelf: "stretch" },
  glyph: {
    ...material.plate,
    alignItems: "center",
    borderRadius: radius.md,
    height: 48,
    justifyContent: "center",
    width: 48,
  },
  grow: { flex: 1 },
  lock: { position: "absolute", right: space[6], top: space[6] },
  note: { gap: space[8] },
  noteHead: { alignItems: "center", alignSelf: "flex-start", flexDirection: "row", gap: space[6] },
  number: {
    alignItems: "center",
    borderColor: color.lineStrong,
    borderRadius: radius.full,
    borderWidth: StyleSheet.hairlineWidth,
    height: 24,
    justifyContent: "center",
    width: 24,
  },
  placeholder: {
    ...material.quiet,
    borderRadius: radius.sm,
    height: 72,
  },
  reveal: {
    ...material.plate,
    borderRadius: radius.md,
    padding: space[14],
  },
  stack: { gap: space[10] },
  start: { alignItems: "flex-start" },
  status: {
    ...material.quiet,
    alignItems: "center",
    borderRadius: radius.sm,
    flexDirection: "row",
    gap: space[10],
    paddingHorizontal: space[14],
    paddingVertical: space[12],
  },
  statusDone: {
    backgroundColor: color.greenWash,
    borderColor: color.greenLine,
  },
  step: { flexDirection: "row", gap: space[12] },
  tab: {
    alignItems: "center",
    borderColor: "transparent",
    borderRadius: radius.xs,
    borderWidth: StyleSheet.hairlineWidth,
    flex: 1,
    paddingHorizontal: space[8],
    paddingVertical: space[8],
  },
  tabChosen: material.selected,
  tabs: {
    ...material.quiet,
    borderRadius: radius.sm,
    flexDirection: "row",
    gap: space[2],
    padding: space[2],
  },
  tile: {
    ...material.plate,
    alignItems: "center",
    borderRadius: radius.md,
    gap: space[8],
    paddingBottom: space[10],
    paddingHorizontal: space[6],
    paddingTop: space[14],
  },
  tileCell: { padding: space[4], width: "33.333%" },
  tilePressed: material.selected,
  tiles: { flexDirection: "row", flexWrap: "wrap", marginHorizontal: -space[4] },
});
