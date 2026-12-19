import {
  exitOptions,
  browserProfileDeleteConsequence,
  browserProfileDeletionRows,
  browserProfileSettingsRows,
  mutationIdempotencyKey,
  profileHomeChoice,
  type BrowserProfileSettingsRow,
  type HostClient,
  type HostSnapshot,
} from "@opensteer/client/host";
import { useBrowserExit, useHostSelector, useUnreadableResources } from "@opensteer/client/react";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { useRef, useState, type ReactNode } from "react";
import {
  Alert,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  View,
  useWindowDimensions,
  type ScrollViewInstance,
} from "react-native";
import { useHereDeviceId } from "../computers/here-device.js";
import { HomeMenu } from "./profile-home-menu.js";
import { color, material, space, touchTarget } from "../theme.js";
import { Symbol } from "../ui/symbol.js";
import { computerSymbols } from "./settings-model.js";
import { ActionLine } from "../ui/action-line.js";
import { notDone, useScreenAction } from "../ui/client-feedback.js";
import { PlaceholderRows } from "../ui/placeholder.js";
import { AppText, Field, Notice, RowGroup, SecondaryButton } from "../ui/primitives.js";
import { Screen, useListContentInsets } from "../ui/screen.js";
import { DeploymentGate, useAttachedHost } from "./deployment-gate.js";

export type BrowserProfilesDestination = { readonly deploymentId: string };

export function BrowserProfilesScreen({
  route,
}: StaticScreenProps<BrowserProfilesDestination>): ReactNode {
  const { deploymentId } = route.params;
  const hostClient = useAttachedHost(deploymentId);
  if (hostClient === null) return <DeploymentGate deploymentId={deploymentId} />;
  return (
    <SignedInBrowserProfiles
      key={deploymentId}
      hostClient={hostClient}
      deploymentId={deploymentId}
    />
  );
}

const profileKinds = ["browser-profile", "browser-home", "browser-placement"] as const;

/** Keyed by who is signed in, so a changed account never sees the last one's browser profiles. */
function SignedInBrowserProfiles(props: {
  readonly hostClient: HostClient;
  readonly deploymentId: string;
}): ReactNode {
  const userId = useHostSelector(props.hostClient, selectUserId);
  const profilesRead = useUnreadableResources(props.hostClient, profileKinds);
  // Profiles that could not be read, with none held: said so, with Try again, never listed empty.
  if (profilesRead.unreadable && !profilesRead.held)
    return (
      <Screen>
        <Notice
          action={{ label: "Try again", onPress: profilesRead.retry }}
          detail="Your computer sent a profile list this phone couldn't read."
          title="Couldn't load your browser profiles."
        />
      </Screen>
    );
  if (userId === null) {
    return (
      <Screen>
        <PlaceholderRows />
      </Screen>
    );
  }
  return <BrowserProfilesSettings key={userId} {...props} />;
}

function BrowserProfilesSettings({
  hostClient,
  deploymentId,
}: {
  readonly hostClient: HostClient;
  readonly deploymentId: string;
}): ReactNode {
  const navigation = useNavigation();
  const snapshot = useHostSelector(hostClient, selectSnapshot);
  const profilesRead = useUnreadableResources(hostClient, profileKinds);
  const hereId = useHereDeviceId(deploymentId);
  const rows = browserProfileSettingsRows(snapshot, hereId);
  const homes = profileHomeChoice(snapshot, hereId);
  const deletions = browserProfileDeletionRows(snapshot);
  const view = useBrowserExit(hostClient);
  const exit = view ? exitOptions(view, snapshot.machines) : null;
  const insets = useListContentInsets(space[32]);
  const [draft, setDraft] = useState<string | null>(null);
  const scroll = useRef<ScrollViewInstance>(null);
  const [chosenHome, setHome] = useState<string | null>(null);
  // The person's pick stands while it is still on offer; the default follows the list.
  const home = homes
    ? (homes.options.find(({ id }) => id === chosenHome)?.id ?? homes.initial)
    : null;
  const createSpec = {
    label: "create the profile",
    done: "created",
    happened: "the profile was created",
  } as const;
  const creation = useScreenAction<string, void>(hostClient, "browser-profile-create", {
    ...createSpec,
    execute: async (name) => {
      await hostClient.dispatch({
        type: "browser.profile.create",
        idempotencyKey: mutationIdempotencyKey("browser-profile"),
        input: { name, ...(home ? { homeRunnerId: home } : {}) },
      });
      setDraft(null);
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
    const name = draft?.trim() ?? "";
    if (busy || name === "") return;
    void creation.run(name);
  };
  return (
    <Screen edgeToEdge>
      {/* Android ignores the scroll view's keyboard insets; it gives up the keyboard's height. */}
      <KeyboardAvoidingView
        behavior="height"
        enabled={Platform.OS === "android"}
        style={styles.fill}
      >
        <ScrollView
          automaticallyAdjustKeyboardInsets
          contentContainerStyle={[styles.content, insets]}
          contentInsetAdjustmentBehavior="automatic"
          keyboardShouldPersistTaps="handled"
          // The new profile's field and its buttons end the page: keep them above the keyboard.
          onLayout={() => {
            if (draft !== null) scroll.current?.scrollToEnd();
          }}
          ref={scroll}
        >
          {/* A held list stays with its controls; above it, that it could not be refreshed. */}
          {profilesRead.unreadable ? (
            <Notice
              action={{ label: "Try again", onPress: profilesRead.retry }}
              detail="Your computer sent a profile list this phone couldn't read. These are the profiles it last read."
              title="Couldn't refresh your browser profiles."
            />
          ) : null}
          {exit ? (
            <RowGroup>
              <AppText>Cloud Browser exit</AppText>
              <AppText role="secondary">{exit.description}</AppText>
              {exit.editable ? (
                exit.options
                  .filter((o) => !o.selected || exit.reapply)
                  .map((o) => (
                    <SecondaryButton
                      key={o.key}
                      label={"Use " + o.name}
                      onPress={() =>
                        Alert.alert(
                          "Change browser exit?",
                          "All tabs and agents will use " +
                            o.name +
                            "." +
                            (exit.warning ? " " + exit.warning : ""),
                          [
                            { text: "Cancel", style: "cancel" },
                            {
                              text: exit.warning ? "Restart and change" : "Change",
                              onPress: () =>
                                void exit
                                  .change(hostClient, o.setting)
                                  .catch(() => Alert.alert("Couldn’t change the browser exit")),
                            },
                          ],
                        )
                      }
                    />
                  ))
              ) : (
                <AppText role="secondary">
                  {view?.switching
                    ? "Waiting for the previous browser to stop."
                    : "Stop the browser before changing the connection."}
                </AppText>
              )}
            </RowGroup>
          ) : null}
          {rows.length === 0 && deletions.length === 0 ? (
            <AppText role="secondary" tone="muted">
              No profiles yet.
            </AppText>
          ) : (
            <RowGroup>
              {rows.map((row) => (
                <ProfileRow
                  key={row.profile.id}
                  row={row}
                  snapshot={snapshot}
                  hostClient={hostClient}
                  onHistory={() =>
                    navigation.navigate("BrowserHistory", {
                      deploymentId,
                      profileId: row.profile.id,
                    })
                  }
                />
              ))}
            </RowGroup>
          )}
          {deletions.map((deletion) => (
            <Notice
              key={deletion.profileId}
              title="Deleted profile"
              detail={deletion.status}
              tone="neutral"
            />
          ))}
          {draft === null ? (
            <SecondaryButton
              label="New profile"
              onPress={() => {
                setDraft("");
                creation.dismiss();
              }}
            />
          ) : (
            <>
              <Field
                label="Name"
                input={{
                  autoFocus: true,
                  maxLength: 120,
                  value: draft,
                  onChangeText: setDraft,
                  onSubmitEditing: create,
                  returnKeyType: "done",
                }}
                {...(homes && home
                  ? {
                      trailing: (
                        <HomeMenu disabled={busy} home={home} homes={homes} onChoose={setHome} />
                      ),
                    }
                  : {})}
              />
              <View style={styles.actions}>
                <SecondaryButton
                  label="Create profile"
                  busy={busy}
                  disabled={draft.trim() === ""}
                  onPress={create}
                />
                <SecondaryButton label="Cancel" disabled={busy} onPress={() => setDraft(null)} />
              </View>
            </>
          )}
          {creation.line === null ? null : (
            <ActionLine line={creation.line} onDismiss={creation.dismiss} />
          )}
          <AppText role="caption" tone="muted">
            Opensteer can use every profile.
          </AppText>
        </ScrollView>
      </KeyboardAvoidingView>
    </Screen>
  );
}

/**
 * Where a profile lives, said only when that is not this phone. At the
 * accessibility text sizes it stands under the name, as a system list's value
 * does, rather than squeeze it.
 */
function ProfileHome({
  row,
  stacked,
}: {
  readonly row: BrowserProfileSettingsRow;
  readonly stacked: boolean;
}): ReactNode {
  if (row.device)
    return (
      <View style={[styles.home, stacked && styles.homeStacked]}>
        <Symbol name={computerSymbols[row.device.glyph]} size={13} tint={color.muted} />
        <AppText numberOfLines={1} role="caption" style={styles.homeName} tone="muted">
          {row.device.name}
        </AppText>
        {row.device.online ? null : (
          <AppText numberOfLines={1} role="caption" tone="muted">
            · Offline
          </AppText>
        )}
      </View>
    );
  if (row.unopened)
    return (
      <AppText numberOfLines={1} role="caption" style={!stacked && styles.home} tone="muted">
        Not opened yet
      </AppText>
    );
  return null;
}

function ProfileRow({
  row,
  snapshot,
  hostClient,
  onHistory,
}: {
  readonly row: BrowserProfileSettingsRow;
  readonly snapshot: HostSnapshot;
  readonly hostClient: HostClient;
  readonly onHistory: () => void;
}): ReactNode {
  const [expanded, setExpanded] = useState(false);
  const stacked = useWindowDimensions().fontScale > accessibilityTextScale;
  const [draft, setDraft] = useState<string | null>(null);
  const profileId = row.profile.id;
  const current = () =>
    hostClient.getSnapshot().browserProfiles.find((profile) => profile.id === profileId);
  const renameSpec = {
    label: `rename ${row.profile.name}`,
    done: "renamed",
    happened: `${row.profile.name} was renamed`,
  } as const;
  const renaming = useScreenAction<string, void>(
    hostClient,
    `browser-profile-rename:${profileId}`,
    {
      ...renameSpec,
      execute: async (name) => {
        await hostClient.dispatch({
          type: "browser.profile.rename",
          profileId,
          name,
          idempotencyKey: mutationIdempotencyKey(`browser-profile-rename:${profileId}`),
        });
        setDraft(null);
      },
      reconcile: async (name) =>
        current()?.name === name
          ? { kind: "confirmed", value: undefined }
          : notDone(renameSpec.done),
      retry: () => rename(),
    },
  );
  const deleteSpec = {
    label: `delete ${row.profile.name}`,
    done: "deleted",
    happened: `${row.profile.name} was deleted`,
  } as const;
  const deleting = useScreenAction<void, void>(hostClient, `browser-profile-delete:${profileId}`, {
    ...deleteSpec,
    execute: async () => {
      await hostClient.dispatch({
        type: "browser.profile.delete",
        profileId,
        idempotencyKey: mutationIdempotencyKey(`browser-profile-delete:${profileId}`),
      });
    },
    reconcile: async () =>
      current() === undefined ? { kind: "confirmed", value: undefined } : notDone(deleteSpec.done),
    retry: () => void deleting.run(),
  });
  const busy = renaming.running || deleting.running;
  const line = renaming.line ?? deleting.line;
  const rename = () => {
    const name = draft?.trim() ?? "";
    if (!snapshot.browserProfileManageAvailable || name === "" || busy) return;
    void renaming.run(name);
  };
  const remove = () =>
    Alert.alert(`Delete “${row.profile.name}”?`, browserProfileDeleteConsequence(row), [
      { text: "Cancel", style: "cancel" },
      {
        text: "Delete profile",
        style: "destructive",
        onPress: () => {
          if (!snapshot.browserProfileManageAvailable || busy) return;
          void deleting.run();
        },
      },
    ]);
  return (
    <View style={styles.row}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={[
          row.profile.name,
          row.device
            ? `on ${row.device.name}${row.device.online ? "" : ", offline"}`
            : row.unopened
              ? "not opened yet"
              : null,
        ]
          .filter(Boolean)
          .join(", ")}
        accessibilityState={{ expanded }}
        onPress={() => setExpanded(!expanded)}
        style={styles.rowHead}
      >
        {row.identity.kind === "profile" ? (
          <View style={[styles.identity, material.mark, { backgroundColor: row.identity.tint }]}>
            <AppText maxFontSizeMultiplier={1} role="bodyMedium">
              {row.identity.initial}
            </AppText>
          </View>
        ) : null}
        <View style={styles.rowText}>
          <AppText role="bodyMedium">{row.profile.name}</AppText>
          <AppText role="caption" tone="muted">
            {row.device
              ? `On ${row.device.name}${row.device.online ? "" : " · offline"}`
              : row.unopened
                ? "Not opened yet"
                : "Your agent's profile"}
          </AppText>
          {stacked ? <ProfileHome row={row} stacked /> : null}
        </View>
        {stacked ? null : <ProfileHome row={row} stacked={false} />}
      </Pressable>
      {!expanded ? null : (
        <>
          <View style={styles.actions}>
            <SecondaryButton
              label="Browsing history"
              accessibilityLabel={`Browsing history for ${row.profile.name}`}
              compact
              onPress={onHistory}
            />
            {snapshot.browserProfileManageAvailable ? (
              <>
                <SecondaryButton
                  label="Rename"
                  accessibilityLabel={`Rename ${row.profile.name}`}
                  compact
                  disabled={busy}
                  onPress={() => {
                    setDraft(row.profile.name);
                    renaming.dismiss();
                  }}
                />
                <SecondaryButton
                  label="Delete"
                  accessibilityLabel={`Delete ${row.profile.name}`}
                  compact
                  disabled={busy}
                  tone="danger"
                  onPress={remove}
                />
              </>
            ) : null}
          </View>
          {draft === null || !snapshot.browserProfileManageAvailable ? null : (
            <>
              <Field
                label="Name"
                input={{
                  autoFocus: true,
                  maxLength: 120,
                  value: draft,
                  onChangeText: setDraft,
                  onSubmitEditing: rename,
                  returnKeyType: "done",
                }}
              />
              <View style={styles.actions}>
                <SecondaryButton
                  label="Save"
                  busy={renaming.running}
                  compact
                  disabled={draft.trim() === ""}
                  onPress={rename}
                />
                <SecondaryButton
                  label="Cancel"
                  compact
                  disabled={busy}
                  onPress={() => setDraft(null)}
                />
              </View>
            </>
          )}
        </>
      )}
      {line === null ? null : (
        <ActionLine line={line} onDismiss={renaming.line ? renaming.dismiss : deleting.dismiss} />
      )}
    </View>
  );
}

/** Past the largest standard size, iOS's accessibility sizes begin. */
const accessibilityTextScale = 1.35;
const selectSnapshot = (snapshot: HostSnapshot) => snapshot;
const selectUserId = (snapshot: HostSnapshot) =>
  snapshot.session === "authenticated" ? (snapshot.user?.id ?? null) : null;
const styles = StyleSheet.create({
  actions: { flexDirection: "row", flexWrap: "wrap", gap: space[8] },
  content: { gap: space[24], paddingTop: space[12] },
  fill: { flex: 1 },
  row: { gap: space[10], paddingHorizontal: space[16], paddingVertical: space[12] },
  rowHead: { alignItems: "center", flexDirection: "row", gap: space[10], minHeight: touchTarget },
  rowText: { flex: 1, gap: space[2] },
  disabled: { opacity: 0.5 },
  home: {
    alignItems: "center",
    flexDirection: "row",
    flexShrink: 1,
    gap: space[4],
    maxWidth: "55%",
  },
  homeStacked: { maxWidth: "100%" },
  homeName: { color: color.muted, flexShrink: 1 },
  identity: {
    width: 28,
    height: 28,
    borderRadius: 14,
    alignItems: "center",
    justifyContent: "center",
  },
});
