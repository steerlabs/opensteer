import {
  sameIdentity,
  type BrowserIdentityChoice,
  type StartPageProfileChoice,
} from "@opensteer/client/host";
import type { ReactNode } from "react";
import { Platform, Pressable, StyleSheet, View } from "react-native";
import { color, controlFontScaleLimit, material, radius, space, touchTarget } from "../theme.js";
import { NativeMenu, type NativeMenuOption } from "../thread/composer-menu.js";
import { AppText } from "../ui/primitives.js";
import { Symbol } from "../ui/symbol.js";
import type { LocalProfile } from "./use-local-profile.js";

const createLabel = `Create a profile on this ${
  Platform.OS === "ios" && Platform.isPad ? "iPad" : "phone"
}`;

/**
 * The profile a site opens with, quietly on the line over the field: Browse with, its mark and
 * name. A tap opens the profiles to choose from, Guest last; the choice is kept for the next new
 * tab or omnibox open.
 */
export function BrowseWith(props: {
  /** Offers this phone a profile of its own, under the ones it can already browse with. */
  readonly localProfile: LocalProfile;
  readonly onPick: (identity: BrowserIdentityChoice) => void;
  readonly profiles: readonly StartPageProfileChoice[];
  readonly selected: StartPageProfileChoice;
  readonly testID?: string;
}): ReactNode {
  const { presentation } = props.selected;
  const { create, creating } = props.localProfile;
  const profiles: readonly NativeMenuOption[] = props.profiles.map((profile) => ({
    disabled: !profile.available,
    id: profile.identity.kind === "guest" ? "guest" : profile.identity.profileId,
    label:
      profile.device === null
        ? profile.presentation.name
        : `${profile.presentation.name} · ${profile.device.name}`,
    onPress: () => props.onPick(profile.identity),
    selected: sameIdentity(profile.identity, props.selected.identity),
  }));
  return (
    <NativeMenu
      accessibilityHint="Chooses the profile new tabs browse with"
      accessibilityLabel={`Browse with ${presentation.name}`}
      options={
        create === null
          ? profiles
          : [
              profiles,
              [{ disabled: creating, id: "create-local", label: createLabel, onPress: create }],
            ]
      }
      style={styles.withMenu}
      title="Browse with"
    >
      <View style={styles.with} testID={props.testID ?? "new-tab-browse-with"}>
        <AppText
          maxFontSizeMultiplier={controlFontScaleLimit}
          numberOfLines={1}
          role="caption"
          tone="muted"
        >
          Browse with
        </AppText>
        <View style={styles.profile}>
          <ProfileDisc profile={props.selected} />
          <AppText
            maxFontSizeMultiplier={controlFontScaleLimit}
            numberOfLines={1}
            role="caption"
            style={styles.withName}
            tone="soft"
          >
            {presentation.name}
          </AppText>
          <Symbol name="chevron.down" size={10} tint={color.muted} weight="semibold" />
        </View>
      </View>
    </NativeMenu>
  );
}

/** The same offer in plain words beside Browse with: one tap, and new tabs use what it makes. */
export function CreateLocalProfile(props: { readonly localProfile: LocalProfile }): ReactNode {
  const { create, creating } = props.localProfile;
  if (create === null) return null;
  return (
    <Pressable
      accessibilityLabel={createLabel}
      accessibilityRole="button"
      accessibilityState={{ busy: creating, disabled: creating }}
      disabled={creating}
      onPress={create}
      style={({ pressed }) => [styles.create, pressed && styles.createPressed]}
      testID="new-tab-create-profile"
    >
      <AppText
        maxFontSizeMultiplier={controlFontScaleLimit}
        role="caption"
        tone={creating ? "muted" : "soft"}
      >
        {creating ? "Creating…" : createLabel}
      </AppText>
    </Pressable>
  );
}

export function ProfileDisc(props: { readonly profile: StartPageProfileChoice }): ReactNode {
  const { presentation } = props.profile;
  return presentation.kind === "profile" ? (
    <View style={[styles.disc, material.mark, { backgroundColor: presentation.tint }]}>
      <AppText maxFontSizeMultiplier={1} role="caption" style={styles.discText}>
        {presentation.initial}
      </AppText>
    </View>
  ) : (
    <View style={[styles.disc, styles.guestDisc]}>
      <Symbol name="person.crop.circle" size={13} tint={color.textSoft} />
    </View>
  );
}

const styles = StyleSheet.create({
  create: { justifyContent: "center", minHeight: touchTarget },
  createPressed: { opacity: 0.6 },
  disc: { alignItems: "center", borderRadius: 9, height: 18, justifyContent: "center", width: 18 },
  discText: { color: color.inkOnEmber, fontSize: 10, fontWeight: "700", lineHeight: 13 },
  guestDisc: { backgroundColor: color.surfaceRaised },
  profile: {
    ...material.quiet,
    alignItems: "center",
    borderRadius: radius.full,
    flexDirection: "row",
    flexShrink: 1,
    gap: space[6],
    minHeight: 32,
    paddingLeft: space[6],
    paddingRight: space[10],
  },
  with: { alignItems: "center", flexDirection: "row", gap: space[6], minHeight: touchTarget },
  withMenu: { alignSelf: "flex-start", maxWidth: "100%" },
  withName: { flexShrink: 1, fontWeight: "600" },
});
