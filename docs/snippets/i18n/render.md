Render a translated label with the `i18n` facade. The fallback is the source string; it shows until the loader resolves. Assumes the i18n loader is wired at startup — see Installation.

```ts
import { i18n } from "@shipeasy/sdk/client";

// t(key, fallback, variables?)
//   key       — the translation key
//   fallback  — source string shown until the loader resolves (and the
//               extractable default)
//   variables — optional values for {{var}} / {var} and ICU arguments
i18n.t("checkout.cta", "Place order");
i18n.t("cart.count", "{{count}} items", { count: cart.length }); // variables
// plurals: count picks key.one / .few / .many / .other per locale,
// or an ICU block in the value/fallback
i18n.t("q.count", "{count, plural, one {# question} other {# questions}}", { count: n });
// ICU select / selectordinal / number / date work in values and fallbacks
i18n.t("reply", "{gender, select, female {She} other {They}} replied", { gender });
i18n.t("rank", "{n, selectordinal, one {#st} two {#nd} few {#rd} other {#th}}", { n: rank });
i18n.t("due", "Due {d, date}", { d: task.dueAt });
```

Format dates, numbers and lists in the active profile's locale with `i18n.format`:

```ts
i18n.format.date(order.createdAt, { dateStyle: "medium" });
i18n.format.number(total, { maximumFractionDigits: 2 });
i18n.format.currency(total, "EUR");
i18n.format.list(["SMS", "email"]);       // "SMS and email" / "SMS и email"
i18n.format.relative(comment.createdAt);  // "3 days ago" / "3 дня назад"
```
