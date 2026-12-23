import { displayHost, pickablePlaces, placeItemKey } from "@opensteer/client/composer-shelf";
import type { HostClient, PlaceItem } from "@opensteer/client/host";
import { usePlaceList } from "@opensteer/client/react";
import { useMemo, useState, type ReactNode } from "react";
import { Modal, Pressable, ScrollView, StyleSheet, TextInput, View } from "react-native";
import { SafeAreaProvider, SafeAreaView } from "react-native-safe-area-context";
import { color, controlFontScaleLimit, radius, space, touchTarget, type } from "../../theme.js";
import { HostLine } from "../../ui/address-text.js";
import { AppText } from "../../ui/primitives.js";
import { Symbol } from "../../ui/symbol.js";
import { PlaceMark } from "./place-mark.js";
import { placeLabel } from "./place-menu.js";
import type { DraftPlaces } from "./use-composer-shelf.js";

/**
 * "Tabs & Apps…": every place a message can carry, open on the person's
 * computers and phones, to include several at once. Each shows its own mark
 * and where it is; what the message already includes starts checked. Done
 * puts the choice on the draft — the new picks join it, the unchecked leave
 * it — and Cancel changes nothing.
 */
export function PlaceSheet(props: {
  readonly onClose: () => void;
  readonly places: DraftPlaces;
}): ReactNode {
  const { places } = props;
  const all = usePlaceList(places.hostClient);
  const listed = useMemo(() => pickablePlaces(all, ""), [all]);
  const [query, setQuery] = useState("");
  const [picked, setPicked] = useState<ReadonlySet<string>>(
    () =>
      new Set(
        listed.flatMap((place) => {
          const key = placeItemKey(place);
          return key !== null && places.includes(place) ? [key] : [];
        }),
      ),
  );
  const shown = useMemo(() => pickablePlaces(listed, query), [listed, query]);
  const sections = useMemo(
    () =>
      [
        { title: "Browser", rows: shown.filter((place) => place.kind === "page") },
        { title: "Apps", rows: shown.filter((place) => place.kind === "window") },
        { title: "Phones", rows: shown.filter((place) => place.kind === "phone") },
      ].filter((section) => section.rows.length > 0),
    [shown],
  );
  const toggle = (key: string) =>
    setPicked((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  const done = () => {
    const adding: PlaceItem[] = [];
    for (const place of listed) {
      const key = placeItemKey(place);
      if (key === null) continue;
      const included = places.includes(place);
      if (picked.has(key) && !included) adding.push(place);
      else if (!picked.has(key) && included) places.remove(key);
    }
    if (adding.length > 0) places.add(adding);
    props.onClose();
  };
  return (
    <Modal
      animationType="slide"
      onRequestClose={props.onClose}
      presentationStyle="pageSheet"
      visible
    >
      <SafeAreaProvider>
        <View style={styles.modal}>
          <SafeAreaView edges={["top", "right", "bottom", "left"]} style={styles.frame}>
            <View style={styles.head}>
              <Pressable
                accessibilityLabel="Cancel"
                accessibilityRole="button"
                hitSlop={space[8]}
                onPress={props.onClose}
                style={styles.headSide}
              >
                <AppText maxFontSizeMultiplier={controlFontScaleLimit} role="body" tone="ember">
                  Cancel
                </AppText>
              </Pressable>
              <AppText
                maxFontSizeMultiplier={controlFontScaleLimit}
                numberOfLines={1}
                role="title"
                style={styles.title}
              >
                Tabs & Apps
              </AppText>
              <Pressable
                accessibilityLabel="Done"
                accessibilityRole="button"
                hitSlop={space[8]}
                onPress={done}
                style={[styles.headSide, styles.headEnd]}
              >
                <AppText maxFontSizeMultiplier={controlFontScaleLimit} role="action" tone="ember">
                  Done
                </AppText>
              </Pressable>
            </View>
            <View style={styles.search}>
              <Symbol name="magnifyingglass" size={15} tint={color.muted} />
              <TextInput
                accessibilityLabel="Search tabs and apps"
                autoCapitalize="none"
                autoCorrect={false}
                clearButtonMode="while-editing"
                keyboardAppearance="dark"
                maxFontSizeMultiplier={controlFontScaleLimit}
                onChangeText={setQuery}
                placeholder="Search"
                placeholderTextColor={color.mutedDim}
                returnKeyType="search"
                selectionColor={color.ember}
                style={styles.searchField}
                value={query}
              />
            </View>
            <ScrollView
              contentContainerStyle={styles.list}
              keyboardDismissMode="on-drag"
              keyboardShouldPersistTaps="handled"
            >
              {sections.length === 0 ? (
                <AppText role="secondary" style={styles.empty} tone="muted">
                  {query.trim()
                    ? `Nothing open matches “${query.trim()}”.`
                    : "Nothing is open on your computers or phones."}
                </AppText>
              ) : (
                sections.map((section) => (
                  <View key={section.title}>
                    <AppText
                      maxFontSizeMultiplier={controlFontScaleLimit}
                      role="caption"
                      style={styles.section}
                      tone="muted"
                    >
                      {section.title.toUpperCase()}
                    </AppText>
                    {section.rows.map((place) => {
                      const key = placeItemKey(place);
                      if (key === null) return null;
                      return (
                        <PlaceRow
                          hostClient={places.hostClient}
                          key={place.key}
                          onPress={() => toggle(key)}
                          picked={picked.has(key)}
                          place={place}
                        />
                      );
                    })}
                  </View>
                ))
              )}
            </ScrollView>
          </SafeAreaView>
        </View>
      </SafeAreaProvider>
    </Modal>
  );
}

function PlaceRow(props: {
  readonly hostClient: HostClient | null;
  readonly onPress: () => void;
  readonly picked: boolean;
  readonly place: PlaceItem;
}): ReactNode {
  const { place } = props;
  // A page is named by its site, drawn as an address; an app or phone by its computer.
  const site = place.kind === "page" && place.site ? displayHost(place.site) : null;
  const where = site ?? place.device.name;
  return (
    <Pressable
      accessibilityLabel={where ? `${place.title}, ${where}` : place.title}
      accessibilityRole="checkbox"
      accessibilityState={{ checked: props.picked }}
      onPress={props.onPress}
      style={({ pressed }) => [styles.row, pressed && styles.pressed]}
    >
      <View style={styles.mark}>
        <PlaceMark
          hostClient={props.hostClient}
          icon={place.icon}
          size={place.kind === "window" ? 32 : 20}
        />
      </View>
      <View style={styles.words}>
        <AppText maxFontSizeMultiplier={controlFontScaleLimit} numberOfLines={1} role="body">
          {placeLabel(place)}
        </AppText>
        {site !== null ? (
          <HostLine
            host={site}
            maxFontSizeMultiplier={controlFontScaleLimit}
            oneLine
            role="caption"
            tone="muted"
          />
        ) : where ? (
          <AppText
            maxFontSizeMultiplier={controlFontScaleLimit}
            numberOfLines={1}
            role="caption"
            tone="muted"
          >
            {where}
          </AppText>
        ) : null}
      </View>
      <View style={[styles.check, props.picked && styles.checked]}>
        {props.picked ? (
          <Symbol name="checkmark" size={12} tint={color.inkOnEmber} weight="bold" />
        ) : null}
      </View>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  check: {
    alignItems: "center",
    borderColor: color.lineControl,
    borderRadius: 11,
    borderWidth: 1.5,
    height: 22,
    justifyContent: "center",
    width: 22,
  },
  checked: { backgroundColor: color.ember, borderColor: color.ember },
  empty: { paddingHorizontal: space[16], paddingTop: space[24], textAlign: "center" },
  frame: { flex: 1 },
  head: {
    alignItems: "center",
    flexDirection: "row",
    minHeight: touchTarget + space[8],
    paddingHorizontal: space[16],
  },
  headEnd: { alignItems: "flex-end" },
  headSide: { justifyContent: "center", minHeight: touchTarget, minWidth: 64 },
  list: { paddingBottom: space[24] },
  mark: { alignItems: "center", height: 32, justifyContent: "center", width: 32 },
  modal: { backgroundColor: color.surfaceElevated, flex: 1 },
  pressed: { backgroundColor: color.surfacePressed },
  row: {
    alignItems: "center",
    flexDirection: "row",
    gap: space[12],
    minHeight: 52,
    paddingHorizontal: space[16],
    paddingVertical: space[6],
  },
  search: {
    alignItems: "center",
    backgroundColor: "rgba(255, 255, 255, 0.07)",
    borderRadius: radius.sm,
    flexDirection: "row",
    gap: space[8],
    marginBottom: space[8],
    marginHorizontal: space[16],
    minHeight: 36,
    paddingHorizontal: space[10],
  },
  searchField: { ...type.body, color: color.text, flex: 1, paddingVertical: space[6] },
  section: {
    letterSpacing: 0.4,
    paddingBottom: space[4],
    paddingHorizontal: space[16],
    paddingTop: space[12],
  },
  title: { flex: 1, textAlign: "center" },
  words: { flex: 1, minWidth: 0 },
});
