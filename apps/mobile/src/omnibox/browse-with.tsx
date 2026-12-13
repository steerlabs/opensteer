import {
  sameIdentity,
  type BrowserIdentityChoice,
  type StartPageProfileChoice,
} from "@opensteer/client/host";
import type { ReactNode } from "react";
import { StyleSheet, View } from "react-native";
import { color, controlFontScaleLimit, material, radius, space, touchTarget } from "../theme.js";
import { NativeMenu } from "../thread/composer-menu.js";
import { AppText } from "../ui/primitives.js";
import { Symbol } from "../ui/symbol.js";

/**
 * The profile a site opens with, quietly on the line over the field: Browse with, its mark and
 * name. A tap opens the profiles to choose from, Guest last; the choice is kept for the next new
 * tab or omnibox open.
 */
export function BrowseWith(props: {
  readonly onPick: (identity: BrowserIdentityChoice) => void;
  readonly profiles: readonly StartPageProfileChoice[];
  readonly selected: StartPageProfileChoice;
  readonly testID?: string;
}): ReactNode {
  const { presentation } = props.selected;
  return (
    <NativeMenu
      accessibilityHint="Chooses the profile new tabs browse with"
      accessibilityLabel={`Browse with ${presentation.name}`}
      options={props.profiles.map((profile) => ({
        disabled: !profile.available,
        id: profile.identity.kind === "guest" ? "guest" : profile.identity.profileId,
        label:
          profile.device === null
            ? profile.presentation.name
            : `${profile.presentation.name} · ${profile.device.name}`,
        onPress: () => props.onPick(profile.identity),
        selected: sameIdentity(profile.identity, props.selected.identity),
      }))}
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
