export const browserCommandUnconfirmed: string;
export const connectionBrokeDuringCommand: string;
export function readsBrowserCommand(
  method: string,
  params: Readonly<Record<string, unknown>> | undefined,
  pageSource: () => string,
): boolean;
