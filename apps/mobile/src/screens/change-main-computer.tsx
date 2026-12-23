import { DeviceIdSchema } from "@opensteer/core";
import {
  mainComputerChangeConsequences,
  mainComputerChoiceName,
  mainComputerChoices,
  mainComputerWords,
  waitingCloudComputer,
  type MainComputerChoice,
} from "@opensteer/client/computers";
import { mutationIdempotencyKey, type HostClient } from "@opensteer/client/host";
import { useCloudComputer, useFollowingWork } from "@opensteer/client/react";
import { useState, type ReactNode } from "react";
import { StyleSheet, View } from "react-native";
import { phoneOffersCloudComputer } from "../computers/cloud-computer-offer.js";
import { space } from "../theme.js";
import { useScreenAction } from "../ui/client-feedback.js";
import { useMobileClient } from "../ui/mobile-client-context.js";
import {
  AppText,
  ChoiceRow,
  Notice,
  PrimaryButton,
  RowGroup,
  SectionLabel,
} from "../ui/primitives.js";

/**
 * Change main computer on the phone: where Opensteer can live, what moving it does, and Move
 * Opensteer, which starts the move on the Home.
 */
export function ChangeMainComputer(props: {
  readonly host: HostClient;
  readonly from: string;
  readonly mainMachineId: string | null;
  readonly onCloudComputer: boolean;
  readonly onGetCloudComputer: () => void;
  readonly onStarted: () => void;
}): ReactNode {
  const snapshot = props.host.getSnapshot();
  const views = useCloudComputer(useMobileClient().cloudComputers ?? null).views;
  const work = useFollowingWork(props.host);
  const waiting = waitingCloudComputer(snapshot.mainComputer)?.computerId ?? null;
  // The one that is ready is what this was opened for, unless they put it off before.
  const [chosen, setChosen] = useState<string | null>(waiting);
  const move = useScreenAction(props.host, "main-computer-change", {
    label: "move Opensteer",
    done: "moved",
    happened: "Opensteer started moving",
    execute: (target: NonNullable<MainComputerChoice["target"]>) =>
      props.host.dispatch({
        idempotencyKey: mutationIdempotencyKey("main-computer-change"),
        type: "mainComputer.change.start",
        target:
          target.kind === "device"
            ? { kind: "device", deviceId: DeviceIdSchema.parse(target.deviceId) }
            : target,
      }),
  });
  const choices = mainComputerChoices({
    machines: snapshot.machines,
    mainMachineId: props.mainMachineId,
    onCloudComputer: props.onCloudComputer,
    cloudComputers: views?.computers ?? null,
    deploymentId: snapshot.deploymentId,
    waitingCloudComputerId: waiting,
  }).filter((candidate) => phoneOffersCloudComputer || candidate.kind !== "get-cloud-computer");
  const choice = choices.find((candidate) => candidate.key === chosen && candidate.available);
  const start = (): void => {
    if (!choice?.target || move.running) return;
    void move.run(choice.target).then((outcome) => {
      if (outcome.kind === "confirmed") props.onStarted();
    });
  };
  return (
    <View style={styles.sheet}>
      <SectionLabel>{mainComputerWords("change.lead")}</SectionLabel>
      <RowGroup>
        {choices.map((candidate) => (
          <ChoiceRow
            description={candidate.detail}
            disabled={!candidate.available || move.running}
            key={candidate.key}
            onPress={() =>
              candidate.kind === "get-cloud-computer"
                ? props.onGetCloudComputer()
                : setChosen(candidate.key)
            }
            title={candidate.title}
          />
        ))}
      </RowGroup>
      {choices.some((candidate) => candidate.kind === "mac") ? null : (
        <AppText role="secondary" tone="muted">
          {mainComputerWords("change.noMacs")}
        </AppText>
      )}
      {choice ? (
        <View style={styles.happens}>
          <SectionLabel>{mainComputerWords("change.whatHappens")}</SectionLabel>
          {mainComputerChangeConsequences({
            from: props.from,
            fromCloudComputer: props.onCloudComputer,
            to: mainComputerChoiceName(choice),
            work,
          }).map((line) => (
            <AppText key={line} role="secondary" tone="soft">
              {`• ${line}`}
            </AppText>
          ))}
          <PrimaryButton
            busy={move.running}
            label={mainComputerWords("change.move")}
            onPress={start}
          />
        </View>
      ) : null}
      {move.line ? (
        <AppText role="secondary" tone={move.line.tone === "danger" ? "danger" : "muted"}>
          {move.line.text}
        </AppText>
      ) : null}
    </View>
  );
}

/** Above the phone's composer while Opensteer moves or is paused. */
export function MainComputerHoldNotice(props: {
  readonly title: string;
  readonly detail: string;
}): ReactNode {
  return <Notice detail={props.detail} title={props.title} tone="neutral" />;
}

const styles = StyleSheet.create({
  happens: { gap: space[8] },
  sheet: { gap: space[16] },
});
