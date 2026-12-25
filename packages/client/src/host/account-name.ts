export { nextAccountName } from "@opensteer/core";

export function accountDisplayName(input: {
  readonly name: string;
  readonly engineName: string;
  readonly accountLabel?: string | undefined;
}): string {
  const suffix = input.name.slice(input.engineName.length);
  return input.accountLabel !== undefined &&
    (input.name === input.engineName ||
      (input.name.startsWith(input.engineName) && /^ [0-9]+$/u.test(suffix)))
    ? input.accountLabel
    : input.name;
}
