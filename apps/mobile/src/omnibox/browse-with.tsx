import {
  commonProfileDevice,
  profileAwayWords,
  sameIdentity,
  type BrowserIdentityChoice,
  type StartPageProfileChoice,
} from "@opensteer/client/host";
import type { ReactNode } from "react";
import { Platform, StyleSheet, View } from "react-native";
import { color, controlFontScaleLimit, space, touchTarget } from "../theme.js";
import { NativeMenu, type NativeMenuOption } from "../thread/composer-menu.js";
import { ProfileDisc } from "../ui/profile-disc.js";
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
  readonly onNew: () => void;
  readonly noRoom: string | null;
  readonly onPick: (identity: BrowserIdentityChoice) => void;
  readonly profiles: readonly StartPageProfileChoice[];
  readonly selected: StartPageProfileChoice;
}): ReactNode {
  const { presentation } = props.selected;
  const { create, creating } = props.localProfile;
  const common = commonProfileDevice(props.profiles);
  const profiles: readonly NativeMenuOption[] = props.profiles.map((profile) => ({
    ...optionalDetail(profileAwayWords(profile)),
    ...(profile.presentation.kind === "profile" ? { mark: profile.presentation } : {}),
    disabled: !profile.available,
    id: profile.identity.kind === "guest" ? "guest" : profile.identity.profileId,
    label:
      common || profile.device === null
        ? profile.presentation.name
        : `${profile.presentation.name} · ${profile.device.name}`,
    onPress: () => props.onPick(profile.identity),
    selected: sameIdentity(profile.identity, props.selected.identity),
  }));
  return (
    <NativeMenu
      accessibilityHint="Chooses the profile new tabs browse with"
      accessibilityLabel={`Browse with ${presentation.name}`}
      inOrder
      options={[
        profiles,
        [
          {
            id: "new-profile",
            label: "New profile",
            onPress: props.onNew,
            disabled: creating || !!props.noRoom,
            ...optionalDetail(props.noRoom),
          },
          ...(create
            ? [{ disabled: creating, id: "create-local", label: createLabel, onPress: create }]
            : []),
        ],
      ]}
      title={common ? `Browse with · ${common.name}` : "Browse with"}
    >
      <View style={styles.with} testID="search-browse-with">
        {presentation.kind === "profile" ? (
          <ProfileDisc mark={presentation} size={16} />
        ) : (
          <Symbol name="person.crop.circle" size={16} tint={color.muted} />
        )}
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

const styles = StyleSheet.create({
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
