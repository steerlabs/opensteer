import {
  Button,
  HStack,
  LabeledContent,
  Picker,
  RNHostView,
  Section,
  Spacer,
  Text,
  Toggle,
  VStack,
} from "@expo/ui/swift-ui";
import {
  accessibilityLabel,
  buttonStyle,
  disabled,
  font,
  foregroundStyle,
  pickerStyle,
  tag,
} from "@expo/ui/swift-ui/modifiers";
import { deviceWords } from "@opensteer/client/computers";
import { managerWords } from "@opensteer/client/host";
import type { ReactNode } from "react";
import { Linking } from "react-native";
import { useStackedLayout } from "../ui/stacked-layout.js";
import {
  ActionButton,
  ErrorText,
  Footer,
  IdentityMark,
  Lines,
  LinkRow,
  LineFooter,
} from "./settings-form-primitives.ios.js";
import type { SettingsFormProps } from "./settings-form.types.js";
import {
  privacyPolicyUrl,
  quietTaskChoices,
  quietTasksFooter,
  quietTasksTitle,
  searchSuggestionsFooter,
} from "./settings-model.js";
const secondary = foregroundStyle({ type: "hierarchical", style: "secondary" });
const footnote = font({ textStyle: "footnote" });
export function GeneralSettingsForm(
  props: Pick<
    SettingsFormProps,
    | "page"
    | "deployment"
    | "desktopUpdate"
    | "notifications"
    | "notificationError"
    | "onNotificationAction"
    | "onPreferenceChange"
    | "storageError"
    | "quietTasks"
    | "searchSuggestions"
    | "manager"
    | "interface"
    | "version"
    | "cloudVersion"
  >,
): ReactNode {
  const notifications = props.notifications;
  const preferences = notifications?.preferences ?? null;
  const update = props.desktopUpdate;
  const quietTasks = props.quietTasks ?? null;
  const search = props.searchSuggestions ?? null;
  const manager = props.manager ?? null;
  const stacked = useStackedLayout();
  const ui = props.interface ?? null;
  return (
    <>
      <Section title={deviceWords("devices.section.main")}>
        <HStack alignment="center" spacing={12}>
          <IdentityMark mark={props.deployment.mark} />
          <Lines detail={props.deployment.status} title={props.deployment.title} />
        </HStack>
      </Section>
      {update === null ? null : (
        <Section title={update.view.title}>
          <Lines detail={update.view.statusLine} title={update.view.headline} />
          {update.view.versionLine === null ? null : (
            <LabeledContent label={update.view.versionLine}>
              <Text modifiers={[secondary]}>{update.view.channel ?? ""}</Text>
            </LabeledContent>
          )}
          {update.view.result === null ? null : update.view.result.tone === "attention" ? (
            <ErrorText detail={update.view.result.text} />
          ) : (
            <Text modifiers={[secondary, footnote]}>{update.view.result.text}</Text>
          )}
          {[update.view.action, update.view.channelAction].map((action) =>
            action === null ? null : (
              <Button
                key={action.label}
                label={action.label}
                onPress={() => update.onAction(action)}
              />
            ),
          )}
        </Section>
      )}
      {notifications === null ? null : (
        <Section footer={<Footer text={notifications.footer} />} title="Notifications">
          {notifications.detail === null ? null : (
            <Text modifiers={[secondary, footnote]}>{notifications.detail}</Text>
          )}
          {preferences === null ? null : (
            <Toggle
              isOn={preferences.approvalsEnabled}
              label="Approvals and questions"
              modifiers={[disabled(notifications.disabled)]}
              onIsOnChange={(enabled) => props.onPreferenceChange("approvals", enabled)}
            />
          )}
          {preferences === null ? null : (
            <Toggle
              isOn={preferences.runOutcomesEnabled}
              label="Replies and updates"
              modifiers={[disabled(notifications.disabled)]}
              onIsOnChange={(enabled) => props.onPreferenceChange("run-outcomes", enabled)}
            />
          )}
          <ActionButton action={notifications.action} onPress={props.onNotificationAction} />
          <ErrorText detail={props.notificationError} />
        </Section>
      )}
      {quietTasks === null ? null : (
        <Section footer={<Footer text={quietTasksFooter} />} title="Tasks">
          <Picker
            label={quietTasksTitle}
            modifiers={[pickerStyle("menu")]}
            onSelectionChange={(days) => {
              const choice = quietTaskChoices.find((item) => item.days === days);
              if (choice !== undefined) quietTasks.onChange(choice.days);
            }}
            selection={quietTasks.days}
          >
            {quietTaskChoices.map((choice) => (
              <Text key={choice.days} modifiers={[tag(choice.days)]}>
                {choice.label}
              </Text>
            ))}
          </Picker>
          {quietTasks.line === null ? null : <LineFooter footer={quietTasks.line} />}
        </Section>
      )}
      {manager === null ? null : manager.kind === "suggest" ? (
        <Section footer={<Footer text={managerWords.suggestDetail} />}>
          <Toggle isOn={manager.on} label={managerWords.suggest} onIsOnChange={manager.onChange} />
        </Section>
      ) : (
        <Section>
          {manager.chats.map((chat) => {
            const avatar = <RNHostView matchContents>{chat.avatar}</RNHostView>;
            const lines = <Lines detail={chat.detail} title={chat.name} />;
            const turnOff = (
              <Button
                label={managerWords.turnOff}
                modifiers={[
                  buttonStyle("bordered"),
                  accessibilityLabel(`${managerWords.turnOff} ${chat.name}`),
                ]}
                onPress={chat.onTurnOff}
              />
            );
            // Under the name at the largest sizes, so neither is broken inside a word.
            return stacked ? (
              <VStack alignment="leading" key={chat.id} spacing={8}>
                {avatar}
                {lines}
                {turnOff}
              </VStack>
            ) : (
              <HStack alignment="center" key={chat.id} spacing={12}>
                {avatar}
                {lines}
                <Spacer />
                {turnOff}
              </HStack>
            );
          })}
          {manager.line === null ? null : <LineFooter footer={manager.line} />}
        </Section>
      )}
      {search === null ? null : (
        <Section footer={<Footer text={searchSuggestionsFooter} />} title="Browser">
          <Toggle isOn={search.enabled} label="Search suggestions" onIsOnChange={search.onChange} />
        </Section>
      )}
      {ui === null ? null : (
        <Section title="Interface">
          <LabeledContent label="Interface">
            <Text modifiers={[secondary]}>{ui.title}</Text>
          </LabeledContent>
          <Text modifiers={[secondary, footnote]}>{ui.detail}</Text>
          {ui.actions.map((action) => (
            <Button
              key={action.label}
              label={action.label}
              modifiers={[disabled(action.disabled)]}
              onPress={action.onPress}
            />
          ))}
          {ui.line === null ? null : <LineFooter footer={ui.line} />}
        </Section>
      )}
      {
        <Section title="About">
          {props.cloudVersion ? (
            <>
              <Lines title={`This app · ${props.version}`} detail={null} />
              <Lines {...props.cloudVersion} />
            </>
          ) : (
            <LabeledContent label="Version">
              <Text modifiers={[secondary]}>{props.version}</Text>
            </LabeledContent>
          )}
          <LinkRow
            detail="How Opensteer handles your data"
            onPress={() => void Linking.openURL(privacyPolicyUrl)}
            symbol="hand.raised"
            title="Privacy Policy"
          />
          <ErrorText detail={props.storageError} />
        </Section>
      }
    </>
  );
}
