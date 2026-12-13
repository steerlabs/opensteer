import { HttpClient, HttpClientRequest } from "effect/http";
import { pluginEngineUserAgent } from "@opensteer/plugin-credentials/network";

export { pluginEngineUserAgent };

/** Name PluginEngine on requests that do not already carry a User-Agent. */
export const withPluginEngineUserAgent = (client: HttpClient.HttpClient) =>
  HttpClient.mapRequest(client, (request) =>
    request.headers["user-agent"] === undefined
      ? HttpClientRequest.setHeader(request, "user-agent", pluginEngineUserAgent)
      : request,
  );
