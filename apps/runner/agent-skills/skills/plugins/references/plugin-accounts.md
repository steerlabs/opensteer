# Accounts and providers

`Accounts.declare` names each slot once, under `user` for the caller or `app` for the plugin. The person links it in Needs you. Never put a real key in source, a tool argument, logs or a test. [Requests and consent](accounts-and-approvals.md) cover installed plugins.

The [mail example](../samples/accounts/index.ts) lets a person link several mailboxes. `Provider.oauth2` declares authorization and token URLs and scopes. Choose the scopes the tools use. The provider still needs a configured OAuth client. Every provider needs nonempty `hosts` for API requests. Include only destinations that may receive credentials. A change to those destinations needs fresh consent.

<!-- sample: accounts/index.ts -->

```ts
const mailbox = Provider.oauth2({
  name: "Mail",
  authorizationUrl: "https://mail.example/authorize",
  tokenUrl: "https://mail.example/token",
  scopes: ["messages.read"],
  hosts: ["api.mail.example"],
});
const accounts = Accounts.declare({
  user: { mail: Provider.many(mailbox) },
  app: { status: Provider.apiKey({ name: "Status", label: "Key", hosts: ["status.example"] }) },
});
const settings = Settings.declare({ REGION: Settings.text("Region", { default: "east" }) });
```

`Settings.text` is for non-secret configuration. Publish refuses a required setting without a default. A draft can override it with `settings`.

## Send the key in another header

`Provider.apiKey` defaults to one secret field named `api_key`. Both this field and the OAuth field `response.access_token` work through `account.http` as bearer tokens. A service expecting `X-Api-Key` can use the host's HTTP client directly. This avoids adding an Authorization header.

<!-- sample: accounts/index.ts -->

```ts
const status = Effect.gen(function* () {
  const account = yield* accounts.app.status;
  const key = yield* account.accessToken;
  const client = yield* HttpClient.HttpClient;
  const response = yield* client.get("https://status.example/health", {
    headers: { "X-Api-Key": Redacted.value(key) },
    urlParams: { region: yield* settings.REGION },
  });
  return response.status;
});
```

`Redacted.value` exposes a sealed handle inside the Home. Put it in the outgoing header unchanged. The Home replaces it on the way to an allowed destination. The local testing kit uses your fake value directly. For several fields, `Provider.apiKey` takes a `fields` record of field names to labels and options. Mark a field `plain: true` only for a value the code may read.

## Pick a mailbox

`mine` on a single user slot yields one account. With `Provider.many` it yields a list. Display labels, take an ID and use `pick(id)` under the same caller. Declare `HttpClient.HttpClient` in the tools' dependencies. `Session.current` from `apps` identifies the caller of a request. Jobs have no session.

<!-- sample: accounts/index.ts -->

```ts
const live = tools.toLayer({
  mailboxes: () =>
    accounts.user.mail.mine.pipe(
      Effect.map((all) => all.map(({ id, label }) => ({ id, label }))),
      Effect.mapError(String),
    ),
  inbox: ({ id }) =>
    Effect.gen(function* () {
      const mail = yield* accounts.user.mail.pick(id);
      const response = yield* mail.http.get("https://api.mail.example/inbox");
      return yield* response.text;
    }).pipe(Effect.mapError(String)),
  health: () => status.pipe(Effect.mapError(String)),
});
```

[The test](../samples/accounts/check.ts) checks two links, another caller and the actual headers. An unlinked account can leave just one part unavailable. Account health checks are not persisted. Handle rejected or missing access when using the account.
