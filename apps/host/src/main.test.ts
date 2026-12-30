import { describe, expect, it } from "vitest";
import { main } from "./main.js";

describe("Host startup environment cleanup", () => {
  it("clears startup secrets from the environment even when parsing fails", async () => {
    const environment: NodeJS.ProcessEnv = {
      OPENSTEER_PORT: "not-a-port",
      OPENSTEER_AUTH_SECRET: "a".repeat(48),
      OPENSTEER_DATABASE_URL: "postgresql://opensteer:secret@127.0.0.1:5432/opensteer",
      OPENSTEER_DATABASE_URL_FILE: "/run/secrets/database_url",
      OPENSTEER_LOCAL_OWNER_CLAIM_TOKEN: "c".repeat(48),
      OPENSTEER_INITIAL_BROWSER_RUNNER_ENROLLMENT_TOKEN: "b".repeat(48),
      OPENSTEER_INITIAL_BROWSER_RUNNER_ENROLLMENT_TOKEN_FILE: "/run/secrets/browser_token",
      OPENSTEER_INITIAL_MESSAGING_RUNNER_ENROLLMENT_TOKEN: "m".repeat(48),
      OPENSTEER_INITIAL_MESSAGING_RUNNER_ENROLLMENT_TOKEN_FILE: "/run/secrets/messaging_token",
      OPENSTEER_MESSAGING_DEMAND_TOKEN: "d".repeat(48),
    };

    await expect(main(environment)).rejects.toThrow();

    for (const name of [
      "OPENSTEER_AUTH_SECRET",
      "OPENSTEER_DATABASE_URL",
      "OPENSTEER_DATABASE_URL_FILE",
      "OPENSTEER_LOCAL_OWNER_CLAIM_TOKEN",
      "OPENSTEER_INITIAL_BROWSER_RUNNER_ENROLLMENT_TOKEN",
      "OPENSTEER_INITIAL_BROWSER_RUNNER_ENROLLMENT_TOKEN_FILE",
      "OPENSTEER_INITIAL_MESSAGING_RUNNER_ENROLLMENT_TOKEN",
      "OPENSTEER_INITIAL_MESSAGING_RUNNER_ENROLLMENT_TOKEN_FILE",
      "OPENSTEER_MESSAGING_DEMAND_TOKEN",
    ]) {
      expect(environment).not.toHaveProperty(name);
    }
  });
});
