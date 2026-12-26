/** Why an automation is paused when Done paused it. The automation's page says it too. */
export const taskDonePauseReason = "Paused because its task was marked done.";
/** The cause of the note that tells a task which of its automations Done paused. */
export const automationsPausedCause = "automations-paused";

/** What a task reads with its next turn after Done paused `automations`. */
export function automationsPausedText(
  automations: readonly { readonly id: string; readonly name: string }[],
) {
  const more = automations.length - 10;
  return [
    "This task was marked Done, which paused these automations:",
    ...automations.slice(0, 10).map(({ id, name }) => `- ${JSON.stringify(name)} (${id})`),
    ...(more > 0 ? [`- ${more} more, in opensteer_automation_list`] : []),
    "Opening the task again does not start them. If it is wanted again, resume the ones still paused that still make sense with opensteer_automation_control.",
  ].join("\n");
}
