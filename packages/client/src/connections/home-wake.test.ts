import { it, expect, vi } from "vitest";
import { AccountCloudComputerClient } from "./account-cloud-computers.js";
it("only posts the selected deployment through the Account client", async () => {
  const accountRequest = vi.fn(async () => ({ waiting: true }));
  const client = new AccountCloudComputerClient({ transport: { accountRequest } });
  expect(await client.wakeHome("selected")).toEqual({ waiting: true });
  expect(accountRequest).toHaveBeenCalledWith("/v1/account/cloud-computers/wake-home", {
    method: "POST",
    body: JSON.stringify({ deploymentId: "selected" }),
  });
});
