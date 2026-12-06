import {
  accountRouter,
  decodeJson,
  defineApp,
  defineProvider,
  json,
  oauth2,
  object,
  query,
  router,
  string,
  type QueryContext,
} from "apps";

const api = "https://api.dropboxapi.com/2";
const downloadUrl = "https://content.dropboxapi.com/2/files/download";
const maxTextBytes = 32_768;

async function request(
  { fetch, signal }: Pick<QueryContext, "fetch" | "signal">,
  token: string,
  path: string,
  body: object | null,
) {
  return fetch(api + path, {
    method: "POST",
    signal,
    redirect: "manual",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

const provider = defineProvider({
  name: "Dropbox",
  hosts: ["api.dropboxapi.com", "content.dropboxapi.com"],
  auth: {
    oauth: oauth2({
      managedProvider: "dropbox-files",
      authorizationUrl: "https://www.dropbox.com/oauth2/authorize",
      tokenUrl: "https://api.dropboxapi.com/oauth2/token",
      revocationUrl: "https://api.dropboxapi.com/2/auth/token/revoke",
      tokenEndpointAuthMethod: "client_secret_post",
      scopes: ["account_info.read", "files.metadata.read", "files.content.read"],
      authorizationParams: { token_access_type: "offline" },
    }),
  },
  async health(check) {
    const account = await decodeJson(
      await request(check, check.account.fields.access_token, "/users/get_current_account", null),
      object({ account_id: string(), email: string() }),
    );
    return { accountInfo: { externalId: account.account_id, email: account.email } };
  },
});

export default defineApp(
  { user: { accounts: { dropbox: provider.many() } } },
  async ({ user, signal }) => ({
    tools: await accountRouter(
      user?.accounts.dropbox ?? [],
      ({ fields: { access_token: token } }) =>
        router({
          search_files: query(
            {
              description: "Search Dropbox and return matching file names and metadata.",
              input: object({ query: string({ minLength: 1 }) }),
            },
            async (ctx, { query }) =>
              decodeJson(
                await request(ctx, token, "/files/search_v2", {
                  query,
                  options: { max_results: 15, filename_only: true },
                }),
                json(),
              ),
          ),
          read_text_file: query(
            {
              description: "Read a selected UTF-8 Dropbox file up to 32 KiB.",
              input: object({ path: string({ minLength: 1 }) }),
            },
            async ({ fetch, signal }, { path }) => {
              const response = await fetch(downloadUrl, {
                method: "POST",
                signal,
                redirect: "manual",
                headers: {
                  Authorization: `Bearer ${token}`,
                  "Dropbox-API-Arg": JSON.stringify({ path }).replace(
                    /[^\x20-\x7e]/gu,
                    (character) =>
                      character
                        .split("")
                        .map((unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`)
                        .join(""),
                  ),
                  Range: `bytes=0-${maxTextBytes}`,
                },
              });
              if (response.status === 416 && response.headers.get("content-range") === "bytes */0")
                return { text: "" };
              if (!response.ok)
                throw new Error(`Dropbox download failed (HTTP ${response.status}).`);
              const bytes = await response.arrayBuffer();
              if (bytes.byteLength > maxTextBytes)
                throw new Error("Select a text file up to 32 KiB.");
              const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
              if (text.includes("\0")) throw new Error("Select a UTF-8 text file.");
              return { text };
            },
          ),
        }),
      { signal },
    ),
  }),
);
