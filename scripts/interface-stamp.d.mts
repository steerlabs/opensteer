export const interfaceStampPath: "opensteer-interface.json";
export function interfaceStamp(root: string): {
  readonly desktopBridgeVersion: number;
  readonly interfaceEpoch: number;
  readonly hostApiVersion: number;
  readonly sourceRevision: string | null;
  readonly customRevision?: string;
};
export function writeInterfaceStamp(root: string, directory: string): void;
