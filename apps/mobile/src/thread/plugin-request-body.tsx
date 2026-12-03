import type { HostClient } from "@opensteer/client/host";
import { AddressText } from "../ui/address-text.js";
import {
  pluginAuthorText,
  pluginConsentLines,
  pluginInputApprovalField,
  pluginInputContent,
  pluginRequestResponses,
  pluginRequestView,
  type PluginInputField,
} from "@opensteer/client/plugins";
import type { Request } from "@opensteer/core";
import { markdownSourceTree, type Nodes } from "@opensteer/shared/markdownParser";
import { useNavigation } from "@react-navigation/native";
import { Fragment, memo, useState, type ReactNode } from "react";
import { StyleSheet, Text, TextInput, View } from "react-native";
import { color, controlFontScaleLimit, radius, space, touchTarget, type } from "../theme.js";
import { ActionLine } from "../ui/action-line.js";
import { AppText, monoFontFamily, SwitchRow } from "../ui/primitives.js";
import { AnswerPill, AnswerRow } from "./answer-pill.js";
import type { RequestResponder } from "./use-request-response.js";

/** Render only text and formatting from an MCP server's message. */
export const PluginElicitationMessage = memo(function PluginElicitationMessage({
  text,
}: {
  readonly text: string;
}): ReactNode {
  return (
    <AppText role="secondary" selectable tone="soft">
      {renderElicitationNodes(markdownSourceTree(text).children, "\n\n")}
    </AppText>
  );
});

function renderElicitationNodes(nodes: readonly Nodes[], separator = ""): ReactNode {
  return nodes
    .filter((node) => node.type !== "html" && node.type !== "image" && node.type !== "definition")
    .map((node, index) => (
      <Fragment key={index}>
        {index === 0 ? null : separator}
        {renderElicitationNode(node)}
      </Fragment>
    ));
}

function renderElicitationNode(node: Nodes): ReactNode {
  switch (node.type) {
    case "text":
    case "code":
      return node.value;
    case "break":
      return "\n";
    case "strong":
      return <Text style={styles.strong}>{renderElicitationNodes(node.children)}</Text>;
    case "emphasis":
      return <Text style={styles.emphasis}>{renderElicitationNodes(node.children)}</Text>;
    case "inlineCode":
      return <Text style={styles.monoText}>{node.value}</Text>;
    case "list":
      return node.children.map((item, index) => (
        <Fragment key={index}>
          {index === 0 ? null : "\n"}
          {node.ordered ? `${(node.start ?? 1) + index}. ` : "• "}
          {renderElicitationNodes(item.children, "\n")}
        </Fragment>
      ));
    case "paragraph":
    case "heading":
    case "link":
    case "linkReference":
      return renderElicitationNodes(node.children);
    case "blockquote":
      return renderElicitationNodes(node.children, "\n");
    default:
      return null;
  }
}

/**
 * `plugin.account`, `plugin.approval` and `plugin.input` in the Request sheet,
 * the same decisions as on a computer. An account is answered by linking one;
 * an approval shows the exact arguments the call runs with; a form's values go
 * to the plugin, never to the agent, and closing the sheet drops them.
 */
export function PluginRequestBody(props: {
  readonly canRespond: boolean;
  readonly hostClient: HostClient;
  readonly reason: string | null;
  readonly request: Request;
  readonly responder: RequestResponder;
}): ReactNode {
  const navigation = useNavigation();
  const { request, responder } = props;
  const { session } = responder;
  const [answers, setAnswers] = useState<Record<string, string[]>>({});
  const view = pluginRequestView(request);
  if (!view)
    return (
      <AppText role="secondary" tone="muted">
        This needs a newer Opensteer to answer.
      </AppText>
    );
  const locked = !props.canRespond || session.pendingId !== null;
  const status = session.failure ? (
    <ActionLine line={session.failure} />
  ) : props.reason ? (
    <AppText role="caption" tone="muted">
      {props.reason}
    </AppText>
  ) : null;
  const who = (
    <AppText role="caption" tone="muted">
      {view.plugin.name} · {pluginAuthorText(view.plugin.author)}
    </AppText>
  );
  if (view.kind === "account") {
    const deploymentId = props.hostClient.getSnapshot().deploymentId;
    return (
      <View style={styles.section}>
        {who}
        {pluginConsentLines({
          consent: view.consent,
          author: view.plugin.author,
          pluginName: view.plugin.name,
          providerName: null,
        }).map((line) => (
          <View key={line.key} style={styles.consentLine}>
            <AppText role="secondary" tone={line.key === "trust" ? "default" : "soft"}>
              {line.text}
            </AppText>
            {/* A decision: each site whole, as an address, apart from the plugin's names. */}
            {line.sites.map((site) => (
              <AddressText key={site} role="secondary" value={site} />
            ))}
          </View>
        ))}
        {status}
        <AnswerRow>
          <AnswerPill
            busy={session.pendingId === "plugin-account-decline"}
            disabled={locked}
            label="Not now"
            onPress={() =>
              void responder.submit(
                pluginRequestResponses.accountDeclined,
                "plugin-account-decline",
              )
            }
            tone="secondary"
          />
          <AnswerPill
            disabled={locked || deploymentId === null}
            label="Connect account"
            onPress={() =>
              deploymentId !== null &&
              navigation.navigate("PluginConnect", { deploymentId, ...view.target })
            }
            tone="primary"
          />
        </AnswerRow>
      </View>
    );
  }
  if (view.kind === "approval")
    return (
      <View style={styles.section}>
        {who}
        <AppText role="secondary" tone="soft">
          It wants to run {view.tool} with exactly:
        </AppText>
        <View style={styles.mono}>
          <AppText role="caption" selectable style={styles.monoText}>
            {view.argumentsText}
          </AppText>
        </View>
        {status}
        <AnswerRow>
          <AnswerPill
            busy={session.pendingId === "plugin-decline"}
            disabled={locked}
            label="Don’t Allow"
            onPress={() => void responder.submit(pluginRequestResponses.decline, "plugin-decline")}
            tone="secondary"
          />
          <AnswerPill
            busy={session.pendingId === "plugin-approve"}
            disabled={locked}
            label="Allow"
            onPress={() => void responder.submit(pluginRequestResponses.approve, "plugin-approve")}
            tone="primary"
          />
        </AnswerRow>
      </View>
    );
  const content = pluginInputContent(view.form, answers);
  const decision = pluginInputApprovalField(view.form);
  return (
    <View style={styles.section}>
      {who}
      <AppText role="secondary" tone="muted">
        {decision
          ? "Your choice is sent to the MCP server."
          : `Only ${view.plugin.name} receives your answer. Opensteer doesn’t pass it to the agent.`}
      </AppText>
      {view.argumentsText === undefined ? null : (
        <View style={styles.mono}>
          <AppText role="caption" selectable style={styles.monoText}>
            {view.argumentsText}
          </AppText>
        </View>
      )}
      {decision ? (
        <>
          <AppText role="secondary">{decision.prompt}</AppText>
          {decision.description ? <PluginElicitationMessage text={decision.description} /> : null}
        </>
      ) : (
        view.form.fields.map((field) => (
          <InputField
            disabled={session.pendingId !== null}
            field={field}
            key={field.id}
            onChange={(values) => setAnswers({ ...answers, [field.id]: values })}
            values={answers[field.id] ?? []}
          />
        ))
      )}
      {"problem" in content && view.form.unsupported.length ? (
        <AppText role="caption" tone="muted">
          {content.problem}
        </AppText>
      ) : null}
      {status}
      <AnswerRow>
        <AnswerPill
          busy={session.pendingId === "plugin-input-cancel"}
          disabled={locked}
          label="Cancel"
          onPress={() =>
            void responder.submit(pluginRequestResponses.inputCancelled, "plugin-input-cancel")
          }
          tone="secondary"
        />
        {decision ? (
          decision.choices.map(({ value, label }) => (
            <AnswerPill
              busy={session.pendingId === value}
              disabled={locked}
              key={value}
              label={label}
              onPress={() =>
                void responder.submit(pluginRequestResponses.input({ [decision.id]: value }), value)
              }
              tone={value === "ALLOW_ONCE" ? "primary" : "secondary"}
            />
          ))
        ) : (
          <AnswerPill
            busy={session.pendingId === "plugin-input"}
            disabled={locked || "problem" in content}
            label="Send"
            onPress={() =>
              "content" in content &&
              void responder.submit(pluginRequestResponses.input(content.content), "plugin-input")
            }
            tone="primary"
          />
        )}
      </AnswerRow>
    </View>
  );
}

function InputField(props: {
  readonly disabled: boolean;
  readonly field: PluginInputField;
  readonly onChange: (values: string[]) => void;
  readonly values: readonly string[];
}): ReactNode {
  const { field, values } = props;
  const label = field.required ? field.prompt : `${field.prompt} (optional)`;
  if (field.kind === "boolean")
    return (
      <SwitchRow
        detail={field.description}
        disabled={props.disabled}
        label={label}
        onChange={(value) => props.onChange([String(value)])}
        value={values[0] === "true"}
      />
    );
  return (
    <View style={styles.field}>
      <AppText role="secondary">{label}</AppText>
      {field.description ? (
        <AppText role="caption" tone="muted">
          {field.description}
        </AppText>
      ) : null}
      {field.kind === "choice" || field.kind === "choices" ? (
        <View style={styles.choices}>
          {field.choices.map((choice) => {
            const chosen = values.includes(choice.value);
            return (
              <AnswerPill
                disabled={props.disabled}
                key={choice.value}
                label={choice.label}
                onPress={() =>
                  props.onChange(
                    field.kind === "choice"
                      ? chosen
                        ? []
                        : [choice.value]
                      : chosen
                        ? values.filter((value) => value !== choice.value)
                        : [...values, choice.value],
                  )
                }
                tone={chosen ? "primary" : "secondary"}
              />
            );
          })}
        </View>
      ) : (
        <TextInput
          accessibilityLabel={label}
          cursorColor={color.ember}
          editable={!props.disabled}
          keyboardType={field.kind === "text" ? "default" : "numbers-and-punctuation"}
          maxFontSizeMultiplier={controlFontScaleLimit}
          onChangeText={(value) => props.onChange([value])}
          selectionColor={color.ember}
          style={[type.secondary, styles.input]}
          value={values[0] ?? ""}
        />
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  strong: { fontWeight: "700" },
  emphasis: { fontStyle: "italic" },
  choices: { flexDirection: "row", flexWrap: "wrap", gap: space[6] },
  field: { gap: space[6] },
  input: {
    backgroundColor: "rgba(255, 255, 255, 0.05)",
    borderRadius: radius.lg,
    color: color.text,
    minHeight: touchTarget,
    paddingHorizontal: space[14],
    paddingVertical: space[10],
  },
  mono: {
    backgroundColor: color.surfaceCode,
    borderRadius: radius.lg,
    paddingHorizontal: space[14],
    paddingVertical: space[12],
  },
  monoText: { color: color.textSoft, fontFamily: monoFontFamily },
  consentLine: { gap: space[2] },
  section: { gap: space[10] },
});
