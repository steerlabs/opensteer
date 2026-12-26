import { Box, RNHostView, Text, TextButton } from "@expo/ui/jetpack-compose";
import { semantics } from "@expo/ui/jetpack-compose/modifiers";
import { deviceWords } from "@opensteer/client/computers";
import { managerWords } from "@opensteer/client/host";
import type { ReactNode } from "react";
import { Linking } from "react-native";
import { color } from "../theme.js";
import {
  ActionButton,
  ActionRow,
  ChoiceRow,
  ErrorText,
  LinkRow,
  NoteRow,
  Section,
  ToggleRow,
  ValueRow,
  Footer,
} from "./settings-form-primitives.android.js";
import type { SettingsFormProps } from "./settings-form.types.js";
import {
  privacyPolicyUrl,
  quietTaskChoices,
  quietTasksFooter,
  quietTasksTitle,
  searchSuggestionsFooter,
} from "./settings-model.js";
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
  const ui = props.interface ?? null;
  return (
    <>
      <Section title={deviceWords("devices.section.main")}>
        <LinkRow detail={props.deployment.status} title={props.deployment.title} />
      </Section>
      {update === null ? null : (
        <Section title={update.view.title}>
          <LinkRow detail={update.view.statusLine} title={update.view.headline} />
          {update.view.versionLine === null ? null : (
            <ValueRow title={update.view.versionLine} value={update.view.channel ?? ""} />
          )}
          {update.view.result === null ? null : update.view.result.tone === "attention" ? (
            <ErrorText detail={update.view.result.text} />
          ) : (
            <NoteRow text={update.view.result.text} />
          )}
          {[update.view.action, update.view.channelAction].map((action) =>
            action === null ? null : (
              <ActionRow
                key={action.label}
                label={action.label}
                onPress={() => update.onAction(action)}
              />
            ),
          )}
        </Section>
      )}
      {notifications === null ? null : (
        <Section footer={notifications.footer} title="Notifications">
          {notifications.detail === null ? null : <NoteRow text={notifications.detail} />}
          {preferences === null ? null : (
            <ToggleRow
              disabled={notifications.disabled}
              onChange={(enabled) => props.onPreferenceChange("approvals", enabled)}
              title="Approvals and questions"
              value={preferences.approvalsEnabled}
            />
          )}
          {preferences === null ? null : (
            <ToggleRow
              disabled={notifications.disabled}
              onChange={(enabled) => props.onPreferenceChange("run-outcomes", enabled)}
              title="Replies and updates"
              value={preferences.runOutcomesEnabled}
            />
          )}
          <ActionButton action={notifications.action} onPress={props.onNotificationAction} />
          <ErrorText detail={props.notificationError} />
        </Section>
      )}
      {quietTasks === null ? null : (
        <Section footer={quietTasksFooter} title="Tasks">
          <ChoiceRow
            choices={quietTaskChoices.map((choice) => ({
              value: String(choice.days),
              label: choice.label,
            }))}
            onChange={(value) => {
              const choice = quietTaskChoices.find((item) => String(item.days) === value);
              if (choice !== undefined) quietTasks.onChange(choice.days);
            }}
            title={quietTasksTitle}
            value={String(quietTasks.days)}
          />
          {quietTasks.line === null ? null : (
            <Footer
              link={quietTasks.line.link ?? null}
              text={quietTasks.line.text}
              tone={quietTasks.line.tone}
            />
          )}
        </Section>
      )}
      {manager === null ? null : manager.kind === "suggest" ? (
        <Section footer={managerWords.suggestDetail}>
          <ToggleRow onChange={manager.onChange} title={managerWords.suggest} value={manager.on} />
        </Section>
      ) : (
        <Section>
          {manager.chats.map((chat) => (
            <LinkRow
              detail={chat.detail}
              key={chat.id}
              lead={
                <Box modifiers={[]}>
                  <RNHostView matchContents>{chat.avatar}</RNHostView>
                </Box>
              }
              title={chat.name}
              trailing={
                <TextButton
                  modifiers={[
                    semantics({ contentDescription: `${managerWords.turnOff} ${chat.name}` }),
                  ]}
                  onClick={chat.onTurnOff}
                >
                  <Text color={color.ember}>{managerWords.turnOff}</Text>
                </TextButton>
              }
            />
          ))}
          {manager.line === null ? null : (
            <Footer
              link={manager.line.link ?? null}
              text={manager.line.text}
              tone={manager.line.tone}
            />
          )}
        </Section>
      )}
      {search === null ? null : (
        <Section footer={searchSuggestionsFooter} title="Browser">
          <ToggleRow onChange={search.onChange} title="Search suggestions" value={search.enabled} />
        </Section>
      )}
      {ui === null ? null : (
        <Section title="Interface">
          <ValueRow title="Interface" value={ui.title} />
          <NoteRow text={ui.detail} />
          {ui.actions.map((action) => (
            <ActionRow
              key={action.label}
              disabled={action.disabled}
              label={action.label}
              onPress={action.onPress}
            />
          ))}
          {ui.line === null ? null : (
            <Footer link={ui.line.link ?? null} text={ui.line.text} tone={ui.line.tone} />
          )}
        </Section>
      )}
      <Section title="About">
        {props.cloudVersion ? (
          <>
            <LinkRow title={`This app · ${props.version}`} />
            <LinkRow {...props.cloudVersion} />
          </>
        ) : (
          <ValueRow title="Version" value={props.version} />
        )}
        <LinkRow
          detail="How Opensteer handles your data"
          onPress={() => void Linking.openURL(privacyPolicyUrl)}
          title="Privacy Policy"
        />
        <ErrorText detail={props.storageError} />
      </Section>
    </>
  );
}
