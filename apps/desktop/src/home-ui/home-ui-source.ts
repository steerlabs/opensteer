import type { DeploymentId } from "@opensteer/core";
import { apiVersionHeaders } from "@opensteer/deployment-authority";
import { desktopHostRequestIdHeader } from "@opensteer/protocol/desktop";
import { scopedPersonalApiVersion } from "@opensteer/protocol/personal-sync";
import { createForwardedHostApi, hostApiData } from "../connections/desktop-host-api.js";
import {
  UiBuildManifestSchema,
  type UiBuildFile,
  type UiBuildId,
  type UiBuildManifest,
  type UiState,
} from "./home-ui-contract.js";

/** One Home's UI builds, read with the window's owner session. */
export interface HomeUiSource {
  get(signal: AbortSignal): Promise<UiState>;
  useStandard(expectedActiveBuildId: UiBuildId | undefined): Promise<void>;
  manifest(buildId: UiBuildId, signal: AbortSignal): Promise<UiBuildManifest>;
  file(buildId: UiBuildId, file: UiBuildFile, signal: AbortSignal): Promise<Uint8Array>;
}

/** Main's Host route for one Home, as the window's own requests take it. */
export interface HomeUiTransport {
  forward(
    deploymentId: DeploymentId,
    path: string,
    request: Request,
    options?: { readonly anyHome?: boolean },
  ): Promise<Response>;
}

const maximumManifestBytes = 8 * 1_024 * 1_024;

export class HomeUiSourceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HomeUiSourceError";
  }
}

/** Reads a Home's UI builds through main's Host route, under that Home's own session. */
export function forwardedHomeUiSource(
  transport: HomeUiTransport,
  deploymentId: DeploymentId,
): HomeUiSource {
  // The owner read goes through the typed client; the build's files are plain routes.
  const owner = createForwardedHostApi(transport, deploymentId, { anyHome: true });
  const request = async (
    path: string,
    signal: AbortSignal,
    accept: string,
    maximumBytes: number,
  ): Promise<{ readonly bytes: Uint8Array; readonly response: Response }> => {
    const response = await transport.forward(
      deploymentId,
      path,
      new Request(`https://selected-home.invalid${path}`, {
        headers: {
          accept,
          ...apiVersionHeaders(scopedPersonalApiVersion),
          [desktopHostRequestIdHeader]: crypto.randomUUID(),
        },
        method: "GET",
        signal,
      }),
      { anyHome: true },
    );
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined);
      throw new HomeUiSourceError(`The Home answered ${response.status} for ${path}.`);
    }
    const declared = Number(response.headers.get("content-length") ?? "0");
    if (declared > maximumBytes) {
      void response.body?.cancel().catch(() => undefined);
      throw new HomeUiSourceError(`The Home's answer for ${path} is too large.`);
    }
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength > maximumBytes)
      throw new HomeUiSourceError(`The Home's answer for ${path} is too large.`);
    return { bytes, response };
  };
  const json = (bytes: Uint8Array): unknown => JSON.parse(new TextDecoder().decode(bytes));
  return {
    async get(signal) {
      return hostApiData(await owner["ui.get"]({}, { signal }));
    },
    async useStandard(expectedActiveBuildId) {
      // Writes must still address the selected Home when main forwards the command.
      const selected = createForwardedHostApi(transport, deploymentId);
      const result = hostApiData(
        await selected["commands.dispatch"]({
          type: "ui.activate",
          platform: "web",
          buildId: null,
          ...(expectedActiveBuildId === undefined ? {} : { expectedActiveBuildId }),
          idempotencyKey: crypto.randomUUID(),
        }),
      );
      if (result.type !== "ui.activate" || result.platform !== "web" || result.active !== null)
        throw new HomeUiSourceError("The Home did not confirm Standard.");
    },
    async manifest(buildId, signal) {
      const { bytes } = await request(
        `/v1/ui/builds/${buildId}/manifest`,
        signal,
        "application/json",
        maximumManifestBytes,
      );
      const manifest = UiBuildManifestSchema.parse(json(bytes));
      if (manifest.buildId !== buildId)
        throw new HomeUiSourceError("The Home answered with another build's manifest.");
      return manifest;
    },
    async file(buildId, file, signal) {
      const { bytes } = await request(
        `/v1/ui/builds/${buildId}/files/${file.path.split("/").map(encodeURIComponent).join("/")}`,
        signal,
        "*/*",
        file.sizeBytes,
      );
      return bytes;
    },
  };
}
