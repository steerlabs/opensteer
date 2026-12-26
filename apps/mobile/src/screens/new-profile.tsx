import {
  browserProfileMark,
  type HostClient,
  type PlaceBrowserIdentity,
  type ProfileHomeChoice,
} from "@opensteer/client/host";
import {
  useBrowserUpdateConfirmation,
  type useNewProfileSignIns,
  type useBrowserSignInCopy,
} from "@opensteer/client/react";
import { useState } from "react";
import { StyleSheet, View } from "react-native";
import { color, space, touchTarget } from "../theme.js";
import { NativeMenu } from "../thread/composer-menu.js";
import { Symbol } from "../ui/symbol.js";
import { ChoiceMenu } from "../ui/choice-menu.js";
import { ActionLine } from "../ui/action-line.js";
import { notDone, useScreenAction } from "../ui/client-feedback.js";
import { AppText, Field, SecondaryButton } from "../ui/primitives.js";
import { ProfileDisc } from "../ui/profile-disc.js";

export function NewProfileForm({
  hostClient,
  homes,
  noRoom,
  signIns,
  onDone,
}: {
  readonly hostClient: HostClient;
  readonly homes: ProfileHomeChoice | null;
  readonly noRoom: string | null;
  readonly signIns: ReturnType<typeof useNewProfileSignIns>;
  readonly onDone: (id?: string) => void;
}) {
  const [draft, setDraft] = useState("");
  const [chosenHome, setHome] = useState<string | null>(null);
  // The person's pick stands while it is still on offer; the default follows the list.
  const home =
    homes?.options.find(({ id }) => id === chosenHome) ??
    homes?.options.find(({ id }) => id === homes.initial);
  const source = signIns.forHome(home?.id ?? null);
  const createSpec = {
    label: "create the profile",
    done: "created",
    happened: "the profile was created",
  } as const;
  const creation = useScreenAction<string, void>(hostClient, "browser-profile-create", {
    ...createSpec,
    execute: async (name, signal) => {
      const id = await signIns.create(name, home?.id ?? null, signal);
      if (id) onDone(id);
    },
    // Profiles are part of the Host's own state, reread on every reconnection.
    reconcile: async (name) =>
      hostClient.getSnapshot().browserProfiles.some((profile) => profile.name === name)
        ? { kind: "confirmed", value: undefined }
        : notDone(createSpec.done),
    retry: () => create(),
  });
  const busy = creation.running;
  const create = () => {
    const name = draft.trim();
    if (busy || name === "" || noRoom !== null || source.unavailable) return;
    void creation.run(name);
  };
  return (
    <>
      <Field
        label="Name"
        hint="Has its own tabs and sign-ins."
        trailing={<ProfileDisc mark={browserProfileMark(null, draft)} size={24} />}
        input={{
          autoFocus: true,
          editable: !busy,
          maxLength: 120,
          value: draft,
          onChangeText: (name) => {
            creation.dismiss();
            setDraft(name);
          },
          onSubmitEditing: create,
          returnKeyType: "done",
        }}
      />
      {homes?.options.length === 1 ? (
        <AppText role="secondary">Create on {homes.options[0]!.name}</AppText>
      ) : homes && home ? (
        <View style={styles.source}>
          <AppText role="secondary">Create on</AppText>
          <ChoiceMenu
            accessibilityLabel={`Create on ${home.name}`}
            choices={homes.options.map(({ id, name }) => ({ id, title: name }))}
            disabled={busy}
            label={home.name}
            onChoose={(id) => {
              setHome(id);
              signIns.choose(signIns.from, id);
            }}
          />
        </View>
      ) : null}
      {signIns.choices.length > 1 || source.unavailable ? (
        <View style={styles.source}>
          <SignInSource
            label="With sign-ins from"
            choices={signIns.choices}
            value={signIns.from}
            disabled={busy}
            onChoose={source.onChoose}
          />
          {source.hint ? (
            <AppText role="caption" tone="muted">
              {source.hint}
            </AppText>
          ) : null}
        </View>
      ) : null}
      {noRoom === null ? null : (
        <AppText role="caption" tone="muted">
          {noRoom}
        </AppText>
      )}
      <View style={styles.actions}>
        <SecondaryButton label="Cancel" disabled={busy} onPress={() => onDone()} />
        <SecondaryButton
          label="Create"
          busy={busy}
          disabled={draft.trim() === "" || noRoom !== null || source.unavailable}
          onPress={create}
        />
      </View>
      {creation.line === null ? null : (
        <ActionLine line={creation.line} onDismiss={creation.dismiss} />
      )}
    </>
  );
}
export function SignInSource({
  choices,
  disabled,
  label,
  value,
  onChoose,
}: {
  readonly choices: readonly {
    readonly id: string;
    readonly label: string;
    readonly identity?: PlaceBrowserIdentity;
    readonly chrome?: boolean;
  }[];
  readonly disabled: boolean;
  readonly label: string;
  readonly value: string;
  readonly onChoose: (id: string) => void;
}) {
  const selected = choices.find((choice) => choice.id === value);
  const title = selected?.label ?? (value ? "Unavailable" : "Choose…");
  return (
    <NativeMenu
      inOrder
      accessibilityLabel={`${label} ${title}`}
      title={label}
      options={choices.map((choice) => ({
        id: choice.id,
        label: choice.label,
        selected: value === choice.id,
        disabled,
        ...(choice.chrome ? { icon: "globe" as const } : {}),
        ...(choice.identity?.kind === "profile" ? { mark: choice.identity } : {}),
        onPress: () => onChoose(choice.id),
      }))}
    >
      <View style={styles.select}>
        <AppText role="secondary" tone="muted">
          {label}
        </AppText>
        {selected?.chrome && <Symbol name="globe" size={18} tint={color.muted} />}
        {selected?.identity?.kind === "profile" && (
          <ProfileDisc mark={selected.identity} size={18} />
        )}
        <AppText role="secondary" style={styles.selected} numberOfLines={1}>
          {title}
        </AppText>
        <Symbol name="chevron.down" size={11} tint={color.muted} />
      </View>
    </NativeMenu>
  );
}

export function CopyResult({
  result,
}: {
  readonly result: NonNullable<ReturnType<typeof useBrowserSignInCopy>["result"]>;
}) {
  const update = useBrowserUpdateConfirmation(result);
  if (update) {
    return (
      <>
        <AppText role="secondary">{update.message}</AppText>
        <View style={styles.actions}>
          {update.cancel && <SecondaryButton compact label="Cancel" onPress={update.cancel} />}
          <SecondaryButton
            compact
            label={update.label}
            disabled={update.pending}
            onPress={update.press}
          />
        </View>
      </>
    );
  }
  return (
    <>
      <AppText role="secondary">{result.error ?? result.outcome?.summary}</AppText>
      {result.outcome?.note && (
        <AppText role="caption" tone="muted">
          {result.outcome.note}
        </AppText>
      )}
    </>
  );
}

const styles = StyleSheet.create({
  select: {
    flexDirection: "row",
    alignItems: "center",
    gap: space[6],
    minHeight: touchTarget,
    flexWrap: "wrap",
  },
  selected: { flexShrink: 1 },
  source: { gap: space[6] },
  actions: { flexDirection: "row", flexWrap: "wrap", gap: space[8] },
});
