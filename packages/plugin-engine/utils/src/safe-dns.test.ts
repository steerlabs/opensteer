import { expect, it } from "vitest";
import { DestinationRefused, safeLookup, type AddressLookup } from "./safe-dns.ts";
import { defaultUrlPolicy } from "./url-policy.ts";

const lookup = (hostname: string, address: string, family: 4 | 6) =>
  new Promise((resolve, reject) => {
    const resolved: AddressLookup = (_hostname, _options, callback) =>
      callback(null, [{ address, family }]);
    safeLookup(defaultUrlPolicy, resolved)(hostname, { all: true }, (error, addresses) =>
      error ? reject(error) : resolve(addresses),
    );
  });

it.each([
  ["127.0.0.1", 4],
  ["::1", 6],
] as const)(
  "reaches this computer at %s only by a name reserved for it",
  async (address, family) => {
    await expect(lookup("localhost", address, family)).resolves.toEqual([{ address, family }]);
    await expect(lookup("app.localhost.", address, family)).resolves.toEqual([{ address, family }]);
    await expect(lookup("sign-in.example", address, family)).rejects.toThrow(DestinationRefused);
  },
);
