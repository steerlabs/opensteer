export const interfaceStampPath: "opensteer-interface.json";
export const upstreamRef: string;
export function interfaceStamp(root: string): {
  readonly interfaceEpoch: number;
  readonly hostApiVersion: number;
  readonly sourceRevision: string | null;
  readonly customRevision?: string;
};
export function writeInterfaceStamp(root: string, directory: string): void;
