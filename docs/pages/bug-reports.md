# Bug and feature reports

Send bug reports and feature requests from your app to your Shipeasy queue, and
say which customer a report is for with `scope`.

## Setup

Reports are sent with a public **client** key (`sdk_client_…`) that has the
`tickets:public_create` scope. Turn on **Settings → Ops → Public intake** for the
project first.

```ts
import { configure, Client } from "@shipeasy/sdk/client/core";
import { flagsModule } from "@shipeasy/sdk/client/flags";
import { bugReportsModule, submitPublicBug, submitPublicFeature } from "@shipeasy/sdk/client/bug-reports";

configure({
  clientKey: import.meta.env.VITE_SHIPEASY_CLIENT_KEY, // the PUBLIC client key
  modules: [flagsModule, bugReportsModule],
});
```

This is the browser API. To file from a server, call the
[HTTP endpoints](https://docs.shipeasy.ai/feedback/api#scope) with the client key.

## Report a bug

```ts
const { number, deduped } = await submitPublicBug({
  title: "Checkout 500s on Safari",                // required
  description: "Open the cart, tap the price row", // optional
  tags: ["ios", "checkout"],                       // optional, matched to existing tags
});
```

The user your app identified is attached for you, with the flags they had on.
Pass `user: null` to file without one.

## Request a feature

```ts
await submitPublicFeature({
  title: "Dark mode",            // required
  useCase: "Reading at night",   // optional
});
```

Both resolve to `{ number, deduped }`. They reject with `PublicTicketsDisabled`
when public intake is off for the project or the key lacks the scope.

New tickets wait as `pending_approval` until someone on your team approves them.
A repeat of an open ticket's title is added to that ticket instead of filing a
new one.

## File it for one customer (`scope`)

When a request may only make sense for one of your customers, say who it is for.
It works on bugs and feature requests:

```ts
await submitPublicFeature({
  title: "PO number on invoices",
  scope: { attr: "org_id", value: org.id, label: org.name },
});
```

| Field | Required | Meaning |
| --- | --- | --- |
| `value` | yes | The customer's id. A string or a number. Up to 200 characters. |
| `attr` | no | The user attribute that holds that id. Defaults to `user_id`, one end user. |
| `label` | no | The name shown on the ticket, up to 80 characters. Defaults to the id. |

`attr` can be **any id field your app uses**: `user_id`, `org_id`, `workspace_id`
or your own. Use the same name you pass to the SDK when you read flags.

### What happens next

1. The ticket shows who it was filed for.
2. When an agent picks it up and the request looks specific to that customer, it
   asks your team who should get the change.
3. If someone answers **Only for Acme Inc**, Shipeasy creates a feature flag that
   is on for that customer and nobody else. The agent builds the change behind it.

Nothing is limited until a person picks that answer.

### Read the customer's flag

The flag matches on the field you filed with, so send that field with the user.
Do it here or in your `attributes` transform:

```ts
const client = new Client({ user_id: user.id, org_id: org.id });
await client.ready();
```

Then check the flag like any other:

```ts
if (client.getFlag("customers/org_id__acme")) {
  showPoNumber();
}
```

- **Copy the key from the ticket.** It is `customers/<attr>__<value>` for simple
  ids. Ids with capitals or symbols get a short suffix.
- **One flag per customer.** Every change limited to the same customer shares it.
- **Until the flag exists, the read is `false`.** So is a user without the field.
