import { Schema } from "effect";

/**
 * How the apps Worker asks its host to send a request to one of an app's private origins. workerd
 * can refuse kinds of address, not one address, so the host makes these connections itself and sees
 * where each one leads.
 *
 * On the request: what is asked. On the response: whether the service `answered`, the host `refused`
 * the address, or nothing answered (`failed`). Only the host sets it, on every response.
 */
export const privateFetchHeader = "x-plugin-engine-private-fetch";

export const PrivateFetch = Schema.StringFromUriComponent.pipe(
  Schema.decodeTo(
    Schema.fromJsonString(
      Schema.Struct({
        app: Schema.NonEmptyString,
        url: Schema.NonEmptyString,
        /** The headers that are the app's; every other one is the way to the host, and stays there. */
        headers: Schema.Array(Schema.String),
      }),
    ),
  ),
);
