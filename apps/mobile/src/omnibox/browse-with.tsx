import {
  profileAwayWords,
  sameIdentity,
  type BrowserIdentityChoice,
  type StartPageProfileChoice,
} from "@opensteer/client/host";
import type { ReactNode } from "react";
import { Platform, StyleSheet, View } from "react-native";
import { color, controlFontScaleLimit, material, space, touchTarget } from "../theme.js";
import { NativeMenu, type NativeMenuOption } from "../thread/composer-menu.js";
import { AppText } from "../ui/primitives.js";
import { Symbol } from "../ui/symbol.js";
import type { LocalProfile } from "./use-local-profile.js";

const createLabel = `Create a profile on this ${
  Platform.OS === "ios" && Platform.isPad ? "iPad" : "phone"
}`;

const optionalDetail = (detail: string | null) => (detail === null ? {} : { detail });

/**
 * The profile a site opens with, quietly at the end of search's first heading: its mark and name.
 * A tap opens the profiles to choose from, Guest last; the choice is kept for the next new tab.
 */
export function BrowseWith(props: {
  /** Offers this phone a profile of its own, under the ones it can already browse with. */
  readonly localProfile: LocalProfile;
  readonly onPick: (identity: BrowserIdentityChoice) => void;
  readonly profiles: readonly StartPageProfileChoice[];
  readonly selected: StartPageProfileChoice;
}): ReactNode {
  const { presentation } = props.selected;
  const { create, creating } = props.localProfile;
  const profiles: readonly NativeMenuOption[] = props.profiles.map((profile) => ({
    ...optionalDetail(profileAwayWords(profile)),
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
      title="Browse with"
    >
      <View style={styles.with} testID="search-browse-with">
        <ProfileDisc profile={props.selected} />
        <AppText
          maxFontSizeMultiplier={controlFontScaleLimit}
          numberOfLines={1}
          role="captionMedium"
          style={styles.name}
          tone="muted"
        >
          {creating ? "Creating…" : presentation.name}
        </AppText>
        <Symbol name="chevron.down" size={9} tint={color.muted} weight="semibold" />
      </View>
    </NativeMenu>
  );
}

function ProfileDisc(props: { readonly profile: StartPageProfileChoice }): ReactNode {
  const { presentation } = props.profile;
  return presentation.kind === "profile" ? (
    <View style={[styles.disc, material.mark, { backgroundColor: presentation.tint }]}>
      <AppText maxFontSizeMultiplier={1} role="caption" style={styles.discText}>
        {presentation.initial}
      </AppText>
    </View>
  ) : (
    <Symbol name="person.crop.circle" size={16} tint={color.muted} />
  );
}

const styles = StyleSheet.create({
  disc: { alignItems: "center", borderRadius: 8, height: 16, justifyContent: "center", width: 16 },
  discText: { color: color.inkOnEmber, fontSize: 9, fontWeight: "700", lineHeight: 12 },
  name: { flexShrink: 1, maxWidth: 140 },
  // A whole finger's height that takes no more of the heading's line than its words.
  with: {
    alignItems: "center",
    flexDirection: "row",
    gap: space[6],
    marginVertical: (20 - touchTarget) / 2,
    minHeight: touchTarget,
  },
});
