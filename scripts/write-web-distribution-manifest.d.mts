export function writeWebDistributionManifest(input: {
  readonly brotli?: boolean;
  readonly buildId: string;
  readonly directory: string;
  readonly hostVersion: string;
}): Promise<void>;
