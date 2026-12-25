/** Sends an app's requests to the private origins the host gave it; see `privateFetchHeader`. */
import type { IncomingMessage, ServerResponse } from "node:http";
import { pipeline } from "node:stream/promises";
import * as Undici from "@effect/platform-node/Undici";
import {
  awayFrom,
  DestinationRefused,
  type OwnAddress,
} from "@opensteer/plugin-engine-utils/safe-fetch";
import { Effect, Schema } from "effect";
import { PrivateFetch, privateFetchHeader } from "../contracts/private-fetch.ts";

/** The origins on a private network an app may reach now; none for an app the host gave none. */
export type PrivateOrigins = (app: string) => readonly string[] | undefined;

/** What describes one connection and not the request or response on it (RFC 9110, 7.6.1). */
const ofTheConnection = new Set([
  "connection",
  "host",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  privateFetchHeader,
]);
const passedOn = (headers: IncomingMessage["headers"], names: Iterable<string>) =>
  Object.fromEntries(
    [...names].flatMap((name) => {
      const value = headers[name];
      return value === undefined || ofTheConnection.has(name) ? [] : [[name, value] as const];
    }),
  );

/**
 * One handler for the host process. An origin is reached only while the host gives it to the app,
 * asked at every request and so at every hop of a redirect, which the app's isolate follows. The
 * host's own addresses are refused whoever gives them, by name and once a name has resolved.
 */
export const privateFetchHandler = (origins: PrivateOrigins, own: OwnAddress) =>
  Effect.map(
    Effect.acquireRelease(
      // A stream may be quiet for as long as the app waits for it.
      Effect.sync(
        () => new Undici.Agent({ connect: awayFrom(own), headersTimeout: 0, bodyTimeout: 0 }),
      ),
      (agent) => Effect.promise(() => agent.destroy()),
    ),
    (dispatcher) => async (request: IncomingMessage, response: ServerResponse) => {
      const nothing = (outcome: "refused" | "failed") => {
        response.writeHead(204, { [privateFetchHeader]: outcome }).end();
      };
      const { app, headers, url } = Schema.decodeUnknownSync(PrivateFetch)(
        request.headers[privateFetchHeader],
      );
      const target = new URL(url);
      if (!origins(app)?.includes(target.origin) || own(target.href)) return nothing("refused");
      const gone = new AbortController();
      response.once("close", () => gone.abort());
      const sends =
        request.headers["transfer-encoding"] !== undefined ||
        Number(request.headers["content-length"] ?? 0) > 0;
      try {
        const reply = await Undici.request(target, {
          dispatcher,
          method: request.method as Undici.Dispatcher.HttpMethod,
          headers: passedOn(request.headers, [...headers, "content-length"]),
          body: sends ? request : null,
          signal: gone.signal,
        });
        response.writeHead(reply.statusCode, {
          ...passedOn(reply.headers, Object.keys(reply.headers)),
          [privateFetchHeader]: "answered",
        });
        await pipeline(reply.body, response);
      } catch (error) {
        // Broken off in the middle, it breaks off for the app as well.
        if (response.headersSent) response.destroy();
        else nothing(error instanceof DestinationRefused ? "refused" : "failed");
      }
    },
  );
