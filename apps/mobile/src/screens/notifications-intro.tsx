import type { HostClient, HostSnapshot } from "@opensteer/client/host";
import { useIsFocused, useNavigation } from "@react-navigation/native";
import type { NativeStackNavigationProp } from "@react-navigation/native-stack";
import { useEffect, useLayoutEffect, type ReactNode } from "react";
import { Image, Platform, ScrollView, StyleSheet, View } from "react-native";
import type { RootParamList } from "../navigation.js";
import { color, displayFontScaleLimit, radius, space } from "../theme.js";
import { useHostValue } from "../ui/mobile-client-context.js";
import { useMobileNotifications, usePushRegistration } from "../ui/notifications-context.js";
import { useFitSheetHeight } from "../ui/fit-sheet.js";
import { useContentInsets } from "../ui/pane.js";
import { AppText, DisplayTitle, PrimaryButton } from "../ui/primitives.js";
import { useGutter } from "../ui/screen.js";
import { SheetBar } from "../ui/sheet-bar.js";

const selectConnected = (snapshot: HostSnapshot): boolean => snapshot.connection === "connected";

/** Whether an agent has answered here, in any task this phone has read. */
const selectAnswered = (snapshot: HostSnapshot): boolean =>
  snapshot.threads.some(
    ({ latestRunCompletedAt, status }) => latestRunCompletedAt !== null && status !== "failed",
  );

/**
 * Offers the notifications intro over Home the first time this phone is
 * connected there after an agent's answer and can still be asked. Home is the one
 * place every way of reaching a computer lands, so it is asked from here and
 * nowhere else.
 */
export function useNotificationsIntro(hostClient: HostClient | null): void {
  const navigation = useNavigation();
  const focused = useIsFocused();
  const { intro } = useMobileNotifications();
  const { status } = usePushRegistration();
  const connected = useHostValue(hostClient, selectConnected, false);
  const answered = useHostValue(hostClient, selectAnswered, false);
  useEffect(() => {
    if (intro === null) return;
    let current = true;
    void intro.due({ answered, connected, onHome: focused }).then((due) => {
      if (!due || !current || !navigation.isFocused()) return;
      navigation.navigate("NotificationsIntro");
    });
    return () => {
      current = false;
    };
  }, [answered, connected, focused, intro, navigation, status]);
}

/**
 * Why to allow notifications, before the system asks. Its one button leads on (iOS to its own
 * prompt; Android asks only after Enable); not now is the bar's Close, or the sheet's dismissal.
 *
 * The sheet sizes to its bar and what it holds, but never past `useFitSheetHeight`: at the
 * largest text sizes its words, the iOS caption among them, scroll between the bar and the
 * button, which stays in view below them, sized as controls are. Its title grows as far as
 * `displayFontScaleLimit`, where its widest word still fits the narrowest phone, so it never
 * breaks inside a word.
 */
export function NotificationsIntroScreen(): ReactNode {
  const navigation =
    useNavigation<NativeStackNavigationProp<RootParamList, "NotificationsIntro">>();
  const { intro, registration } = useMobileNotifications();
  // A navigation request can be superseded before the native sheet ever appears.
  useLayoutEffect(() => {
    if (!intro) return;
    return navigation.addListener("transitionEnd", ({ data }) => {
      if (!data.closing) void intro.presented();
    });
  }, [intro, navigation]);
  const insets = useContentInsets();
  const gutter = useGutter();
  const tallest = useFitSheetHeight();
  const ios = Platform.OS === "ios";
  const enable = (): void => {
    // The system's prompt is its own window, so the sheet can leave as it opens.
    void registration.requestPermission().catch(() => undefined);
    navigation.goBack();
  };
  return (
    <View style={[styles.sheet, { maxHeight: tallest, paddingBottom: insets.bottom + space[16] }]}>
      <SheetBar onClose={() => navigation.goBack()} title="Notifications" />
      <View
        style={[
          styles.body,
          { paddingLeft: gutter + insets.left, paddingRight: gutter + insets.right },
        ]}
      >
        <ScrollView contentContainerStyle={styles.words} style={styles.scroll}>
          <View style={styles.copy}>
            <DisplayTitle style={styles.centred}>Know when you’re needed</DisplayTitle>
            <AppText role="body" style={styles.centred} tone="soft">
              Get notified when an agent finishes or asks you something.
            </AppText>
          </View>
          <NotificationPreview />
          {ios ? (
            <AppText role="caption" style={styles.centred} tone="muted">
              Next, iOS asks to allow notifications.
            </AppText>
          ) : null}
        </ScrollView>
        <PrimaryButton
          label={ios ? "Continue" : "Enable notifications"}
          onPress={enable}
          prominent
        />
      </View>
    </View>
  );
}

/**
 * What one arriving looks like: the app's icon at banner size, a task and its ask. It is a picture
 * of a banner, read as one image by its label, so its words grow only as far as the title's: a
 * person who needs them larger hears them whole.
 */
function NotificationPreview(): ReactNode {
  return (
    <View
      accessibilityLabel="Example notification: Update the pricing page. Waiting for your answer."
      accessibilityRole="image"
      style={styles.preview}
    >
      <Image source={require("../../assets/icon.png") as number} style={styles.previewIcon} />
      <View style={styles.previewCopy}>
        <View style={styles.previewHead}>
          <AppText
            maxFontSizeMultiplier={displayFontScaleLimit}
            numberOfLines={1}
            role="secondaryMedium"
            style={styles.previewTitle}
          >
            Update the pricing page
          </AppText>
          <AppText maxFontSizeMultiplier={displayFontScaleLimit} role="caption" tone="muted">
            now
          </AppText>
        </View>
        <AppText
          maxFontSizeMultiplier={displayFontScaleLimit}
          numberOfLines={2}
          role="secondary"
          tone="soft"
        >
          Waiting for your answer: publish the new prices today?
        </AppText>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  // Shrinks with the words, so the button stays in a sheet held short of the screen's top.
  body: { flexShrink: 1, gap: space[24], paddingTop: space[16] },
  centred: { textAlign: "center" },
  copy: { gap: space[8] },
  scroll: { flexGrow: 0, flexShrink: 1 },
  preview: {
    alignItems: "center",
    backgroundColor: color.surfaceRaised,
    borderRadius: radius.lg,
    flexDirection: "row",
    gap: space[10],
    padding: space[12],
  },
  previewCopy: { flex: 1, gap: space[2], minWidth: 0 },
  previewHead: { alignItems: "baseline", flexDirection: "row", gap: space[8] },
  previewIcon: { borderRadius: 8, height: 34, width: 34 },
  previewTitle: { flex: 1 },
  sheet: { backgroundColor: color.surfaceElevated },
  words: { gap: space[24] },
});
