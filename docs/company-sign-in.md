# Company sign-in

People of a registered company can sign in to their Opensteer account with the
company's own provider: **Use your company sign-in** asks for the work email and goes
to that provider. This page is for whoever runs the Account service.

## The provider must be on the internet

The Account service calls the provider itself: for its discovery document, tokens, keys and
user info. It refuses private addresses, and names that lead to one, so `add` and `change`
refuse such a provider and say which address it was. `check` fails if that becomes true
later, and people are told that their company's sign-in can't be reached. Each answer may
take 10 seconds and be 1 MiB long.

A company whose provider is only inside its own network doesn't need this page. Its people
sign in to Opensteer with Google or Apple under their work email and join the company's own
server from the link that IT sends them. That server may be internal, because the person's
browser and computer talk to it, not the Account, which knows nothing of it. A computer that
IT tied to the company compares the two emails.

## Add a company

Add no company until no replica of a version before company sign-in is left. Such a replica
answers a company's way back with "not found", and lets Google and Apple open its people's
accounts by email. Migration `0082_companies` also ends the way back to that version: it
doesn't start on a database that has it.

1. Choose a short ID, such as `acme`. Give the company's IT team the redirect address
   `https://<account host>/api/auth/sso/callback/company.<id>`. They create a web
   application at their provider and send you its client ID and secret over a safe
   channel.
2. Write a file only you can read, and add the company. This reads the provider's
   discovery document and prints one TXT record for each domain:

   ```sh
   node dist/companies/company-operator-main.js add acme.json
   ```

   ```json
   {
     "id": "acme",
     "name": "Acme",
     "domains": ["acme.com"],
     "issuer": "https://acme.okta.com",
     "clientId": "...",
     "clientSecret": "..."
   }
   ```

3. Delete the file. Have the IT team publish the TXT records, then run `check acme`.
   Only a domain that says `proven` signs anybody in. `changed` means that somebody else
   checked or changed it at the same time: run it again.

`list` shows every company with its records and how many accounts use it. `change <id>
<file>` takes a new name, client secret or list of domains, and reads the provider's
addresses again, for a provider that moved them. `check` without an ID
asks about every company; a record that is gone stops that domain's sign-ins, and a name
server that doesn't answer changes nothing. Nothing runs `check` by itself, so a lost
domain keeps working until somebody does. It ends with 1 while a domain's record is missing
or a provider can't be reached, so a scheduled run can tell you.

The issuer and client ID can't be changed, because every person is known by them: when a
company changes its provider, remove it, add it again and allow each person who has no
other way in.

One address on the internet, such as a company's office, may start 300 company sign-ins a
minute. The apps' own limits apply to every kind of sign-in and are lower: after 30 that
follow each other closely, the next app has to wait a minute.

## Before you remove a company

`remove <id>` signs the company's people out everywhere and takes its sign-in off their
accounts. Nobody of the company gets in from its first moment on. If it breaks off, run it
again: it goes on with whoever is left. Until it is done, `change` refuses the company.

The accounts stay, as ordinary accounts, and Google and Apple open an ordinary account for
whoever has its email. That is how its people get back in. It also means that somebody who
gets a former colleague's address, or whoever holds the domain after the company, can open
the account with everything in it. Another sign-in on the account doesn't keep them out;
only another email does, and nobody can change the email of their account by themselves.

So don't remove a company because it gives up a domain. While it is registered, Google and
Apple open none of its people's accounts by email.

- If the company has another domain, `change` it to both and prove the new one. IT gives
  people their new addresses at the provider, and each account takes the new email at that
  person's next company sign-in. Then `change` it to the new domain alone, which frees the
  old one. The accounts of people who didn't sign in meanwhile stay closed to others.
- If it has none, leave it registered.

## Allow one person

`allow <id> <email>` lets the company's provider open the account with that email once,
within seven days. Use it when IT made somebody anew at the provider, or after the company
was removed and added again.

- It works only for an account that already signs in with this company, or that did with
  a removed one which had proven the same domain.
- Everybody is signed out of the account at once, and the company sign-in that opened it so
  far no longer does. Whoever signs in with that email next gets it with everything in it,
  so allow it only for the same person.
- `otherSignIns` in the answer names the Apple or Google sign-ins that still open the
  account.
- `list` shows it, and the service logs `account.company.allowance_used` when it is used.
- If the answer got lost, look at `list` before you run it again. Each run starts over: it
  signs the person out once more, also when they have just signed in with the first one.

## What the provider must send

| Provider | Issuer                                                  | Set up                                                                                                                             |
| -------- | ------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| Okta     | `https://<org>.okta.com`                                | A web application with the authorization code grant, assigned to the people who may use it.                                        |
| Entra    | `https://login.microsoftonline.com/<directory ID>/v2.0` | An app registration for this directory only, with the optional ID token claims `email` and `acct`. Everybody needs a mail address. |
| Google   | `https://accounts.google.com`                           | An internal OAuth client in the company's own Google Cloud organisation.                                                           |

Every sign-in checks the issuer, the client, the email's domain and that the provider
calls the email verified. Entra never says that, so there the directory must match and
guests are refused. Google must say the person belongs to the company's Workspace, whose
primary domain has to be among the company's domains.

A sign-in that didn't finish logs `Account sign-in did not finish` with the `company`, a
`reason` and a `detail`: `not_vouched_for` (the email is missing, unverified or a guest's),
`domain_not_proven`, `address_taken` or `connect_lapsed`, or what the provider said, cut to
its plain words. When a client secret expires, everybody's sign-in ends with
`invalid_provider` and the provider's words for it, while `check` finds nothing wrong: give
the company a new secret with `change`.

## Accounts that already exist

A company's provider never opens an account because its email is the same, unless you
allowed it. If there is one, the person signs in to it once with Apple or Google and
confirms that the company sign-in may open it too. While the company is registered, Apple
and Google don't open its people's accounts by email either.

Someone new who gets a former colleague's address is refused in the same time, because the
address still belongs to the old account.

When somebody's email changes at the provider, their account takes the new one at their
next company sign-in, unless another account already has it.

Somebody who leaves the company can't sign in again, but stays signed in to their account
where they already were. That reaches nothing of the company's own.
