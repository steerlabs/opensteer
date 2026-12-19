import {
  addAccountChoice,
  type AccountSignInFlow,
  type AccountSignInState,
  type AddAccountChoice,
} from "@opensteer/client/host";
import type { HarnessAccentColor, TabId } from "@opensteer/core";
import type { HarnessSetupMethod, HarnessSourceDescriptor } from "@opensteer/protocol";
import { useFocusEffect } from "@react-navigation/native";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { ActivityIndicator, BackHandler, Linking, Pressable, StyleSheet, View } from "react-native";
import { color, radius, space, touchTarget } from "../theme.js";
import { AddressText } from "../ui/address-text.js";
import { useCopy } from "../ui/copy-mark.js";
import {
  AppText,
  Field,
  monoFontFamily,
  Notice,
  PrimaryButton,
  SecondaryButton,
} from "../ui/primitives.js";
import { sentence } from "../ui/sentence-parts.js";
import { Sheet } from "../ui/sheet.js";
import { SheetBar } from "../ui/sheet-bar.js";
import { SheetScroll } from "../ui/sheet-scroll.js";
import { Symbol } from "../ui/symbol.js";
import { AddAccountFields, useAddAccountForm } from "./add-account-form.js";

const noSources: readonly HarnessSourceDescriptor[] = [];
const noSubscribe = () => () => undefined;
const noState = () => null;

export interface AccountSignInProps {
  /** Asked first, in this same sheet, when adding needs a choice or a field. */
  readonly choosing: {
    readonly onContinue: (choice: AddAccountChoice, accentColor: HarnessAccentColor | null) => void;
    readonly sources: readonly HarnessSourceDescriptor[];
  } | null;
  readonly flow: AccountSignInFlow | null;
  readonly onClose: () => void;
  readonly onCancel?: () => void;
  readonly onDone: (state: Extract<AccountSignInState, { readonly kind: "done" }>) => void;
  /** Leaves this sign-in for the other sources the engine offers. */
  readonly onOtherSources?: (() => void) | null;
  /** Shows a tab of the Home's browser, where a sign-in that returns there is finished. */
  readonly onShowTab?: ((tabId: TabId) => void) | null;
  readonly title: string;
  readonly whereLabel: string;
}

/**
 * Every way into an AI account, drawn from one flow: a code to enter, a page
 * that hands one back, or a key to paste. It only draws what the flow reports,
 * so web and mobile cannot disagree about what happens next. Here it is a sheet
 * of its own, over the page it was started from.
 */
export function AccountSignInSheet(props: AccountSignInProps): ReactNode {
  const { body, footer } = useAccountSignInView(props);
  return (
    <Sheet footer={footer} onClose={props.onClose} open title={props.title}>
      <View style={styles.body}>{body}</View>
    </Sheet>
  );
}

/**
 * The same sign-in as a step of the route sheet it was started from, since nothing is presented
 * over a sheet. Back (the bar's, and Android's) leaves the sign-in, as the sheet's Close does,
 * and returns to the sheet's own content. Only Cancel ends an existing account's attempt.
 * The list is the sheet's direct child, as iOS sizes it to each detent; what the
 * step commits stands under what it asks, and the list keeps a field and that action above the
 * keyboard. To show a tab, close the route sheet first.
 */
export function AccountSignInStep(
  props: AccountSignInProps & {
    /** Closes the route sheet this step is in. */
    readonly onCloseSheet: () => void;
  },
): ReactNode {
  const { onClose } = props;
  const { body, footer } = useAccountSignInView(props);
  // Bound to focus, as the sheet's own steps are, so a hidden sheet never takes the press.
  useFocusEffect(
    useCallback(() => {
      const subscription = BackHandler.addEventListener("hardwareBackPress", () => {
        onClose();
        return true;
      });
      return () => subscription.remove();
    }, [onClose]),
  );
  return (
    <SheetScroll
      bar={
        <SheetBar
          back={{ hint: "Returns to the previous screen", onPress: onClose }}
          onClose={props.onCloseSheet}
          title={props.title}
        />
      }
    >
      {body}
      {footer}
    </SheetScroll>
  );
}

/** What the flow asks for now, and the one action under it, for whichever frame holds them. */
function useAccountSignInView(props: AccountSignInProps): {
  readonly body: ReactNode;
  readonly footer: ReactNode;
} {
  const { choosing, flow, onClose, onDone, whereLabel } = props;
  const state = useSyncExternalStore(flow?.subscribe ?? noSubscribe, flow?.getState ?? noState);
  const form = useAddAccountForm(choosing?.sources ?? noSources);
  const signingIn = state?.kind === "signing-in" ? state : null;
  const method = signingIn?.methods.find(({ methodId }) => methodId === signingIn.methodId) ?? null;
  const view = signingIn?.session?.view ?? null;
  const pending = view?.kind === "pending" ? view : null;
  const code = pending && pending.inputPrompt === undefined ? pending.userCode : null;

  const [opened, setOpened] = useState(false);
  const [linkTaken, setLinkTaken] = useState(false);
  const [here, setHere] = useState(false);
  const [unopenedUrl, setUnopenedUrl] = useState<string | null>(null);
  const [value, setValue] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [secretShown, setSecretShown] = useState(false);
  const [copyFailed, setCopyFailed] = useState(false);
  const [linkFailed, setLinkFailed] = useState(false);
  const { copied, copy } = useCopy({ onFailure: () => setCopyFailed(true) });
  const linkCopy = useCopy({ onFailure: () => setLinkFailed(true) });

  const methodId = signingIn?.methodId ?? null;
  useEffect(() => {
    setOpened(false);
    setLinkTaken(false);
    setLinkFailed(false);
    setHere(false);
    setSecretShown(false);
    setUnopenedUrl(null);
    setValue("");
  }, [methodId]);
  useEffect(() => {
    setCopyFailed(false);
  }, [code]);

  const settled = useRef(false);
  useEffect(() => {
    if (settled.current || state === null) return;
    if (state.kind === "done") {
      settled.current = true;
      onDone(state);
    } else if (state.kind === "cancelled") {
      settled.current = true;
      onClose();
    }
  }, [onClose, onDone, state]);

  const open = (url: string): Promise<void> =>
    Linking.openURL(url).then(
      () => {
        setOpened(true);
        setUnopenedUrl(null);
      },
      () => setUnopenedUrl(url),
    );
  const copyCode = (text: string): Promise<void> => {
    setCopyFailed(false);
    return copy(text);
  };
  const submit = (): void => {
    if (!flow || !pending || value.length === 0 || submitting) return;
    setSubmitting(true);
    void flow
      .submit(value)
      .then(() => setValue(""))
      .finally(() => setSubmitting(false));
  };

  const retry = flow ? <PrimaryButton label="Try again" onPress={() => flow.retry()} /> : null;
  /** For a browser this phone can't open: another profile, or another device. */
  const copyLink = (url: string) => (
    <>
      <SecondaryButton
        label={linkCopy.copied ? "Link copied" : "Copy sign-in link"}
        onPress={() => {
          setLinkFailed(false);
          // Opened where this phone can't see it, so the page's answer is pasted here.
          setLinkTaken(true);
          setHere(true);
          void linkCopy.copy(url);
        }}
      />
      {linkFailed ? (
        <View accessibilityLiveRegion="assertive" accessibilityRole="alert" style={styles.link}>
          <AppText role="secondary" tone="danger">
            Couldn’t copy. Select the link and copy it yourself.
          </AppText>
          <AddressText role="secondary" style={styles.linkText} value={url} />
        </View>
      ) : null}
    </>
  );
  const failure = signingIn?.error ?? (view?.kind === "failed" ? view.detail : null);
  const failed =
    failure === null ? null : <Notice detail={failure} title="Sign-in didn’t finish" />;
  const couldNotOpen =
    unopenedUrl === null ? null : (
      <Notice
        detail={sentence`Open ${unopenedUrl} in your browser.`}
        title="Your browser didn’t open"
      />
    );

  let body: ReactNode;
  let footer: ReactNode = null;

  if (choosing !== null) {
    const { source } = form;
    body = <AddAccountFields form={form} whereLabel={whereLabel} />;
    footer = (
      <PrimaryButton
        disabled={!form.complete}
        label={source?.kind === "compatible-endpoint" ? "Connect" : "Continue"}
        onPress={() => {
          if (source && form.complete)
            choosing.onContinue(addAccountChoice(source, form.values), form.accent);
        }}
      />
    );
  } else if (state?.kind === "finishing") {
    body = <Status>Signed in. Finishing up…</Status>;
  } else if (state?.kind === "duplicate" && flow) {
    body = (
      <Said>{`${state.accountLabel} is already added. Your browser may have used that account.`}</Said>
    );
    footer = (
      <View style={styles.footer}>
        <SecondaryButton label="Keep both" onPress={() => flow.keepDuplicate()} />
        <PrimaryButton label="Remove this one" onPress={() => void flow.removeDuplicate()} />
      </View>
    );
  } else if (state?.kind === "failed") {
    body = <Notice detail={state.message} title="Sign-in didn’t finish" />;
    footer = retry;
  } else if (failure !== null && !pending) {
    body = failed;
    footer = retry;
  } else if (view?.kind === "disconnected") {
    body = (
      <>
        <Said>{`${whereLabel} is offline. Sign-in continues when it’s back.`}</Said>
      </>
    );
  } else if (method?.kind === "secret-input") {
    body = (
      <>
        {failed}
        <Field
          hint={`Stored only on ${whereLabel}.`}
          input={{
            autoCapitalize: "none",
            autoComplete: "off",
            autoCorrect: false,
            autoFocus: true,
            editable: !submitting,
            onChangeText: setValue,
            onSubmitEditing: submit,
            ...(method.inputPlaceholder ? { placeholder: method.inputPlaceholder } : {}),
            returnKeyType: "done",
            secureTextEntry: !secretShown,
            spellCheck: false,
            value,
          }}
          label={pending?.inputPrompt ?? method.inputLabel}
          trailing={
            <Pressable
              accessibilityLabel={secretShown ? "Hide what you typed" : "Show what you typed"}
              accessibilityRole="button"
              onPress={() => setSecretShown((shown) => !shown)}
              style={({ pressed }) => [styles.reveal, pressed && styles.pressed]}
            >
              <AppText role="secondaryMedium" tone="ember">
                {secretShown ? "Hide" : "Show"}
              </AppText>
            </Pressable>
          }
        />
      </>
    );
    footer = (
      <PrimaryButton
        busy={submitting}
        disabled={!pending || value.length === 0}
        label="Save"
        onPress={submit}
      />
    );
  } else if (pending && code !== null) {
    const url = pending.verificationUrl;
    body = (
      <>
        <AppText>Enter this code on the page that opens.</AppText>
        <Pressable
          accessibilityHint="Copies the code"
          accessibilityLabel={copied ? "Copied" : `One-time code ${code}`}
          accessibilityRole="button"
          onPress={() => void copyCode(code)}
          style={({ pressed }) => [styles.code, pressed && styles.pressed]}
        >
          {/* Selectable text takes the tap for itself, so only once copying has failed. */}
          <AppText role="title" selectable={copyFailed} style={styles.codeText}>
            {code}
          </AppText>
          <AppText role="secondaryMedium" tone="ember">
            {copied ? "Copied" : "Copy"}
          </AppText>
        </Pressable>
        {copyFailed ? (
          <View accessibilityLiveRegion="assertive" accessibilityRole="alert">
            <AppText role="secondary" tone="danger">
              Couldn’t copy. Select the code and copy it yourself.
            </AppText>
          </View>
        ) : null}
        {pending.codeReplaced ? <Said>You have a new code. Use this one.</Said> : null}
        {failed}
        {couldNotOpen}
        {opened && failure === null ? (
          <Status>Waiting for you to finish in your browser…</Status>
        ) : null}
        {url === undefined || failure !== null ? null : copyLink(url)}
      </>
    );
    footer =
      failure !== null ? (
        retry
      ) : url === undefined ? null : opened ? (
        <SecondaryButton label="Open browser again" onPress={() => void open(url)} />
      ) : (
        <PrimaryButton
          label="Copy code and open browser"
          onPress={() => void copyCode(code).then(() => open(url))}
        />
      );
  } else if (pending && signingIn?.homeBrowser && props.onShowTab && flow && !here) {
    const homeBrowser = signingIn.homeBrowser;
    const showTab = props.onShowTab;
    body = (
      <>
        <AppText>
          {`This sign-in finishes on ${whereLabel}. It opens there as a browser tab you use from here, and the tab closes when you’re done.`}
        </AppText>
        {failed}
        {/* One way in from the phone: that computer's browser. The phone is offered only
            once that browser could not open the page, to paste back where it lands. */}
        {homeBrowser.error === null ? null : (
          <>
            <Notice detail={homeBrowser.error} title="That browser didn’t open" />
            <SecondaryButton label="Open on this device" onPress={() => setHere(true)} />
          </>
        )}
        {copyLink(homeBrowser.url)}
      </>
    );
    footer = (
      <PrimaryButton
        busy={homeBrowser.opening}
        label={`Open in ${whereLabel}’s browser`}
        onPress={() => {
          if (homeBrowser.tabId !== null) showTab(homeBrowser.tabId);
          else
            void flow.openHomeBrowser().then((tabId) => {
              if (tabId !== null) showTab(tabId);
            });
        }}
      />
    );
  } else if (pending) {
    const url = pending.verificationUrl;
    const asking = opened || linkTaken || unopenedUrl !== null || url === undefined;
    body = (
      <>
        <AppText>
          {asking
            ? "Sign in on that page, then paste what it gives you."
            : "Sign in on the page that opens."}
        </AppText>
        {failed}
        {couldNotOpen}
        {asking ? (
          <Field
            input={{
              autoCapitalize: "none",
              autoCorrect: false,
              editable: !submitting,
              onChangeText: setValue,
              onSubmitEditing: submit,
              returnKeyType: "done",
              spellCheck: false,
              value,
            }}
            label={pending.inputPrompt ?? "Code"}
          />
        ) : null}
        {url === undefined || failure !== null ? null : copyLink(url)}
      </>
    );
    footer =
      failure !== null ? (
        retry
      ) : asking ? (
        <View style={styles.footer}>
          {url === undefined ? null : (
            <SecondaryButton
              label={opened ? "Open again" : "Open sign-in"}
              onPress={() => void open(url)}
            />
          )}
          <PrimaryButton
            busy={submitting}
            disabled={value.length === 0}
            label="Submit"
            onPress={submit}
          />
        </View>
      ) : (
        <PrimaryButton label="Open sign-in" onPress={() => void open(url)} />
      );
  } else {
    body = (
      <>
        <Status>Getting ready…</Status>
      </>
    );
  }

  if (flow && signingIn) {
    body = (
      <>
        {signingIn.methods.length > 1 ? (
          <Methods
            chosen={signingIn.methodId}
            methods={signingIn.methods}
            onChoose={flow.chooseMethod}
          />
        ) : null}
        {body}
        {props.onOtherSources ? (
          <SecondaryButton label="Another provider" onPress={props.onOtherSources} />
        ) : null}
        {props.onCancel ? (
          <SecondaryButton label="Cancel sign-in" onPress={props.onCancel} />
        ) : null}
      </>
    );
  }
  return { body, footer };
}

/**
 * Stands in for the sign-in sheet while the person finishes in a tab of the
 * Home's browser, on the screen they will come back to. It keeps the sign-in
 * going, finishes it when it succeeds, and hands back to the sheet for anything
 * the person must read or decide.
 */
export function AccountSignInAside(props: {
  readonly flow: AccountSignInFlow;
  readonly onCancel: () => void;
  readonly onDone: (state: Extract<AccountSignInState, { readonly kind: "done" }>) => void;
  readonly onReturn: () => void;
  readonly title: string;
}): ReactNode {
  const { flow, onDone, onReturn } = props;
  const state = useSyncExternalStore(flow.subscribe, flow.getState);
  const settled = useRef(false);
  useEffect(() => {
    if (settled.current) return;
    if (state.kind === "done") {
      settled.current = true;
      onDone(state);
    } else if (
      state.kind === "failed" ||
      state.kind === "duplicate" ||
      (state.kind === "signing-in" && (state.error !== null || state.homeBrowser === null))
    ) {
      settled.current = true;
      onReturn();
    }
  }, [onDone, onReturn, state]);
  return (
    <View accessibilityLiveRegion="polite" style={styles.aside}>
      <AppText role="secondary" tone="soft">
        {state.kind === "finishing"
          ? "Signed in. Finishing up…"
          : `${props.title}: finish signing in in the browser tab.`}
      </AppText>
      <View style={styles.asideActions}>
        <SecondaryButton compact label="Cancel" onPress={props.onCancel} />
        <PrimaryButton compact label="Back to sign-in" onPress={onReturn} />
      </View>
    </View>
  );
}

/** Every way this account can sign in, the one in use checked and saying what it is for. */
function Methods(props: {
  readonly chosen: string;
  readonly methods: readonly HarnessSetupMethod[];
  readonly onChoose: (methodId: string) => void;
}): ReactNode {
  return (
    <View accessibilityLabel="Sign in with" accessibilityRole="radiogroup" style={styles.methods}>
      {props.methods.map((method, index) => {
        const checked = method.methodId === props.chosen;
        return (
          <Pressable
            accessibilityRole="radio"
            accessibilityState={{ checked }}
            key={method.methodId}
            onPress={() => {
              if (!checked) props.onChoose(method.methodId);
            }}
            style={({ pressed }) => [
              styles.method,
              index > 0 && styles.methodDivided,
              pressed && styles.pressed,
            ]}
          >
            <View style={styles.methodText}>
              <AppText role={checked ? "bodyMedium" : "body"} tone={checked ? "default" : "soft"}>
                {method.label}
              </AppText>
              {checked && method.detail ? (
                <AppText role="secondary" tone="muted">
                  {method.detail}
                </AppText>
              ) : null}
            </View>
            {checked ? <Symbol name="checkmark" size={15} tint={color.ember} /> : null}
          </Pressable>
        );
      })}
    </View>
  );
}

function Said(props: { readonly children: string }): ReactNode {
  return (
    <View accessibilityLiveRegion="polite">
      <AppText>{props.children}</AppText>
    </View>
  );
}

function Status(props: { readonly children: string }): ReactNode {
  return (
    <View accessibilityLiveRegion="polite" style={styles.status}>
      <ActivityIndicator color={color.muted} />
      <AppText role="secondary" style={styles.statusText} tone="soft">
        {props.children}
      </AppText>
    </View>
  );
}

const styles = StyleSheet.create({
  aside: {
    backgroundColor: color.surfaceCode,
    borderColor: color.lineStrong,
    borderRadius: radius.sm,
    borderWidth: StyleSheet.hairlineWidth,
    gap: space[8],
    marginHorizontal: space[20],
    marginVertical: space[12],
    padding: space[12],
  },
  asideActions: { flexDirection: "row", gap: space[8], justifyContent: "flex-end" },
  body: { gap: space[16], paddingHorizontal: space[20], paddingTop: space[12] },
  code: {
    alignItems: "center",
    backgroundColor: color.surfaceCode,
    borderColor: color.lineStrong,
    borderRadius: radius.sm,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    gap: space[12],
    minHeight: touchTarget + space[12],
    paddingHorizontal: space[16],
    paddingVertical: space[10],
  },
  codeText: { flex: 1, fontFamily: monoFontFamily },
  footer: { gap: space[8] },
  link: { gap: space[6] },
  linkText: { fontFamily: monoFontFamily },
  method: {
    alignItems: "center",
    flexDirection: "row",
    gap: space[12],
    minHeight: touchTarget,
    paddingHorizontal: space[16],
    paddingVertical: space[10],
  },
  methodDivided: { borderTopColor: color.line, borderTopWidth: StyleSheet.hairlineWidth },
  methods: {
    borderColor: color.line,
    borderRadius: radius.sm,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: "hidden",
  },
  methodText: { flex: 1, gap: space[2] },
  pressed: { backgroundColor: color.surfacePressed },
  reveal: {
    alignItems: "center",
    borderRadius: radius.xs,
    justifyContent: "center",
    minHeight: touchTarget,
    minWidth: touchTarget,
    paddingHorizontal: space[10],
  },
  status: { alignItems: "center", flexDirection: "row", gap: space[10] },
  statusText: { flexShrink: 1 },
});
