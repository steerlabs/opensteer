import type { AccessRequestView, AccessDestination } from "@opensteer/client/access";
import type { HostClient, ToolEntry } from "@opensteer/client/host";
import { useAccessFailure } from "@opensteer/client/react";
import { Text } from "react-native";
import { useOpenAccess } from "../screens/access-settings.js";
import { AppText } from "../ui/primitives.js";
import { color } from "../theme.js";

function SettingLink({
  deploymentId,
  destination,
  label,
}: {
  deploymentId: string;
  destination: AccessDestination;
  label: string;
}) {
  const open = useOpenAccess(deploymentId);
  return (
    <Text accessibilityRole="link" onPress={() => open(destination)} style={{ color: color.ember }}>
      {label}
    </Text>
  );
}

export function AccessReceipt({
  card,
  deploymentId,
}: {
  card: AccessRequestView;
  deploymentId: string;
}) {
  return (
    <AppText role="secondary" tone="soft">
      {card.result}
      {card.link && (
        <>
          {" "}
          <SettingLink
            deploymentId={deploymentId}
            destination={card.destination}
            label={card.link}
          />
        </>
      )}
    </AppText>
  );
}

export function AccessFailure({
  client,
  threadId,
  tool,
}: {
  client: HostClient | null;
  threadId: string | null;
  tool: ToolEntry;
}) {
  const failure = useAccessFailure(client, threadId, tool);
  const deploymentId = client?.getSnapshot().deploymentId;
  return failure && deploymentId ? (
    <AppText role="secondary" tone="soft">
      {failure.line}{" "}
      <SettingLink
        deploymentId={deploymentId}
        destination={failure.destination}
        label={failure.label}
      />
    </AppText>
  ) : null;
}
