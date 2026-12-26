import { harnessMinimumVersion, harnessRuntimeVersion } from "@opensteer/core";
import { AnswerTimeoutSchema, withoutRetiredConfigKeys } from "@opensteer/harness";
import { z } from "zod";

/**
 * The one place the Codex pin lives is the harness catalog, which is also what
 * every packager asserts the shipped executable's `--version` against.
 */
export const TESTED_CODEX_CLI_VERSION = harnessRuntimeVersion("codex");

/** The oldest Codex the driver runs, the person's own CLI included. */
export const MINIMUM_CODEX_CLI_VERSION = harnessMinimumVersion("codex");

/**
 * The base URL decides where the account's API key travels, so it must name a
 * network endpoint and nothing else: a `file:` or `javascript:` URL is not one,
 * embedded credentials would put a second secret into the profile's config.toml
 * where the key deliberately is not, and a fragment is never sent to a server
 * yet would change the string the endpoint is compared and displayed by.
 */
function isCompatibleEndpointUrl(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  return (
    (url.protocol === "http:" || url.protocol === "https:") &&
    url.username === "" &&
    url.password === "" &&
    url.hash === ""
  );
}

export const CodexHarnessConfigSchema = z.preprocess(
  withoutRetiredConfigKeys([
    "model",
    "reasoningEffort",
    "maxEventBytes",
    "maxEventItems",
    "maxProtocolLineBytes",
    "maxStderrBytes",
    "maxWriteBufferBytes",
    "requestTimeoutMs",
    "shutdownGraceMs",
    "startupTimeoutMs",
  ]),
  z.strictObject({
    answerTimeoutMs: AnswerTimeoutSchema,
    /** The `baseUrl` field of the `openai-compatible` source; unset for OpenAI. */
    baseUrl: z
      .string()
      .url()
      .refine(isCompatibleEndpointUrl, {
        message: "baseUrl must be an http(s) URL without embedded credentials or a fragment",
      })
      .optional(),
  }),
);

export type CodexHarnessConfig = z.infer<typeof CodexHarnessConfigSchema>;
