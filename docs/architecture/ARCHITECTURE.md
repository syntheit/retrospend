# Architecture

How Retrospend is put together: the pieces, how a request moves through them, where money is computed, and why it is built this way.
For how to change it, see [AGENTS.md](../../AGENTS.md). For running it locally, see [development.md](../development.md). For running your own server, see [self-hosting.md](../self-hosting.md).

## System map

```
  Browser (web app)        iPhone, iPad, Android (Expo)      Scripts, later CLI / MCP / GTK
        │ tRPC (internal)            │ /api/v1 (REST, OpenAPI)        │ /api/v1
        ▼                            ▼                                ▼
  ┌──────────────────────── Next.js server (root package "retrospend") ─────────────────────┐
  │  src/server/api/routers/*  (tRPC, thin)      src/server/api/v1/*  (oRPC, thin)          │
  │                       └──────────────┬──────────────┘                                   │
  │                                      ▼                                                  │
  │         src/server/services/*   all business logic and every money figure               │
  │                                      │            @retrospend/domain (pure math)        │
  │                                      ▼                                                  │
  │         Prisma, user-scoped client (Postgres RLS)     event outbox → push, webhooks     │
  └──────────────────────────────────────┬───────────────────────────────────────────────────┘
                                         ▼
                                    PostgreSQL 16  ◄──── Go sidecar (cron jobs, bank import)
```

Five things run in production: the Next.js app, Postgres, the Go sidecar, an optional Ollama for the bank importer, and the mobile apps that talk to the server over `/api/v1`.

## Repository layout

The repo root is the web app and also the pnpm workspace root.

| Path                    | What it is                                                                                                                                                                           |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `src/`                  | Next.js app: routes, UI, server code                                                                                                                                                 |
| `prisma/`               | Schema (`schema.prisma`), migrations, deferred migrations                                                                                                                            |
| `packages/domain`       | `@retrospend/domain`: pure money, currency, date and split logic. No Node, DOM, React or Prisma imports (`boundary.test.ts`).                                                        |
| `packages/api-contract` | `@retrospend/api-contract`: zod schemas and the oRPC contract for `/api/v1`, and the generated `openapi.json`                                                                        |
| `packages/api-client`   | `@retrospend/api-client`: typed client over the contract, TanStack Query helpers, event feed                                                                                         |
| `packages/device-db`    | `@retrospend/device-db`: a person's rows in memory behind the Prisma calls the services make, with the database's triggers and constraints, so a phone can run the server's own code |
| `packages/tokens`       | `@retrospend/tokens`: design tokens (DTCG JSON) built into CSS, a TS theme and flat JSON                                                                                             |
| `packages/i18n`         | `@retrospend/i18n`: message catalogs for 7 locales, English is the source                                                                                                            |
| `apps/mobile`           | Expo app for iOS, iPadOS and Android                                                                                                                                                 |
| `sidecar/`              | Go service: scheduled jobs and the bank statement importer                                                                                                                           |
| `e2e/`                  | Playwright flows and visual regression                                                                                                                                               |
| `docs/`                 | Design rules (`docs/ui/`), this file, setup guides                                                                                                                                   |

Packages ship TypeScript source with no build step, except `tokens`, whose outputs are committed and checked by a test. Next uses `transpilePackages`; Metro reads TS directly.

## Web app (`src/`)

- `src/app/(dashboard)/`: the signed-in app (home, activity, budget, people, projects, wealth, currencies, import, settings, admin).
- `src/app/(site)/`: public pages (sign in, sign up, claim links, guest data, API docs, legal, release notes).
- `src/app/api/`: `trpc/[trpc]`, `v1/[...path]`, `auth/[...all]`, uploads and image serving, and `internal/webhooks` (called by the scheduler).
- `src/features/<area>/`: UI per product area. `src/components/ui/` holds the design-system primitives, listed in `src/components/ui/registry.ts`.
- `src/proxy.ts`: Next 16's replacement for middleware. Security headers and public-path gating.
- `src/env.js`: every environment variable, validated at startup.

## Server

### One service layer, two transports

- **tRPC** (`src/server/api/routers/`, composed in `root.ts`) serves the web app. Procedure builders live in `src/server/api/trpc.ts`:
  - `protectedProcedure`: session required, sets `ctx.db` to the user-scoped client.
  - `adminProcedure`: admin role, uses the global client.
  - `guestOrProtectedProcedure`: a user, a guest token or a viewer link. Guests get app-level checks.
- **API v1** (`src/server/api/v1/`, mounted at `src/app/api/v1/[...path]/route.ts`) is the public, versioned contract for the mobile apps and any other client. The contract lives in `packages/api-contract`.
- **Routers and v1 handlers hold no logic.** They validate, authorize and call `src/server/services/`. The UI ratchet blocks database imports and money arithmetic in transport files.

Mobile uses v1, never tRPC, because an App Store or F-Droid build lives for months against self-hosted servers on other versions and needs a versioned contract. The web app can move page by page from tRPC onto v1 without server work, because both sit on the same services and schemas.

### API v1 conventions

- REST and OpenAPI 3.1. The spec is served at `/docs/api/openapi.json` and regenerated with `pnpm exec tsx packages/api-contract/scripts/write-openapi.ts`. A test fails when the committed copy is stale.
- **Auth:** one principal from a cookie session, a bearer token (mobile; the session token with the server's signature, so a row of the session table is not a sign-in), a device token (RFC 8628, approved at `/device`) or an API key (`rsk_` prefix, hashed, always expires).
- **Scopes:** `read`, `write:expenses`, `write:money`, `write:settings`, `admin`, plus session-only scopes for account security and deletion and for `sync` and `vault`, which only a session signed in by a client that identifies as the mobile app (`expo-origin`) holds. Every route declares its scope.
- **Idempotency:** every write needs an `Idempotency-Key`. Responses are stored per user; a reused key with different input is refused. A client that lost an answer repeats the request with `Idempotency-Replay-Only`: it gets the stored response or `idempotency_key_unknown`, and nothing runs. The web's money sheets use the same store over tRPC, with one key for each opening of the sheet (`src/lib/use-sent-write.ts`, `src/server/api/keyed-write.ts`): only the fact that the write ran is kept, never its answer, and `writes.ask` says what became of it without being able to write. `src/test/moneyWriteKeys.test.ts` finds every other write of the web that takes an amount or has a dry run, and names for each the check that refuses a second body, or why it needs none.
- **Errors:** RFC 9457 problem+json with a stable `code`.
- **Rate limits:** per IP and per token, stored in Postgres.
- **Previews:** every money write has a `.../preview` twin returning what changes and what does not.
- **Sync:** cursor pagination, an events feed (`/api/v1/events`), and raw row deltas for the app's local copy at `GET /sync/{expenses,categories,recurring-templates,accounts,account-snapshots,account-legs,account-history,account-rate-types,transfers}` and, for the personal budget book, `GET /sync/{budget-books,envelope-groups,envelopes,envelope-categories,budget-movements,book-periods,month-closes,income-rules,income-rule-runs,payoff-plans,wealth-transfers,envelope-changes}`. A pull takes `since` (opaque) and `limit` and returns `items`, `tombstones`, `cursor` and `hasMore`; a cursor the log cannot honor is `410 sync_reset_required`. The `sync` scope is session-only: the web app's own cookie session and a session signed in by a client that identifies as the mobile app hold it (as with `account:delete`), and it reaches only that user's own rows; no API key, device session or `read` token has it. Stamps come from `sync_change` (`src/server/services/sync/`). A budget book's rows are stamped for its creator only while the book is personal and has no other member; when it gains a member or stops being personal each row gets a tombstone and the shared path serves it. Cursors carry the server-wide commit position, as the events feed does. Three sync routes are snapshots, not deltas: `GET /sync/shares` (the caller's participations in shared expenses, by access only, with Owed to you and You owe read in the same repeatable-read transaction) and `GET /sync/settings` (home currency, resolved zone, start day, hidden projects, preferred rate types), and `GET /sync/shared-rows` (the whole shared rows the personal services read, for a phone that computes them itself with Advanced protection on; which columns leave is `packages/api-contract/src/protection/shared-rows.ts`, and it answers 304 to the `ETag` of the last pull). A snapshot has no cursor and never answers 410. `GET /sync/shares?budget=1` also carries the budget block (`src/server/services/sync/budget-block.ts`): the server's replay of the caller's splits (own shares valued and routed, balances, events, with counterparties and every id that is not the caller's as opaque per-pull keys), the values the server froze for the caller's own expenses, the book's valuation key, the rates missing behind its checkpoint and `asOf`, a sync cursor the block is exact at. Asking for it makes the pull the first reader: a transaction before the snapshot reads the budget as a page would, which freezes a foreign row's value at the rate of that day (the rate table keeps one row per pair, moved in place at 09:05 UTC, so the value cannot be rebuilt later). Until frozen values move to the device (K9) a device that values a row itself before its next pull, across a rate rewrite or on stale cached rates, can read a value the server has not frozen yet. A block that still finds an unfrozen value after one retry, or that fails, answers `{ unavailable: true }` while the shares and owed totals return; `null` means no budget a device can read (Just track, a shared book). `src/test/parity/` feeds a device store from these routes only and holds every device figure to the server's, on a small ledger in `pnpm test:pg` and a 10,000-expense one in the perf project.
- **Rates for devices:** `GET /rates/daily` is the whole `exchange_rate` table in one body with an ETag (304 on `If-None-Match`); a device prices with all its rows, like the server's figures. `GET /rates/history` pages the raw daily history for charts only, kept outside the engine's figure inputs.
- **Completeness:** `src/server/api/v1/__tests__/completeness.test.ts` fails if any tRPC procedure has no v1 route and no written reason.

### Database access and row-level security

- `src/server/db-core.ts`: one `pg` pool behind Prisma's `@prisma/adapter-pg` (no query engine binary), and the one raw client every other client is built on. `src/server/db.ts` composes the app's clients with their encryption keys (E2EE D11).
- `createUserScopedDb(userId)` runs every query in a transaction that sets `app.current_user_id` and the `retrospend_app` role, so Postgres RLS policies apply. `userTransaction()` in `src/server/db-tx.ts` does the same for explicit transactions.
- SQL a personal route needs sits in a function of a `*.sql.ts` file, with a `*.device.ts` twin beside it that a phone runs instead (`src/server/db.sql.ts` has the locks and savepoints). The phone's client refuses raw SQL, so a statement left inside a service fails `src/test/device-db/parity.pg.test.ts`.
- A new trigger, check, unique key or foreign key on a table a phone holds needs a port in `packages/device-db` or a reason: `src/test/device-db/catalog.pg.test.ts` reads the live catalog.
- Every table has an RLS policy and grants in the migration that creates it (pattern: `prisma/migrations/20260303000001_security_rls`).
- Migrations run on container start (`docker-entrypoint.sh` runs `prisma migrate deploy`). Migrations already applied in production must stay byte-identical; `src/test/migrations/applied.test.ts` checksums them.
- The generated Prisma client goes to `generated/prisma` and is not committed. Run `pnpm prisma generate` after pulling schema changes.

### Auth

better-auth (`src/server/better-auth/config.ts`) with email and password, TOTP two-factor, bearer tokens, the Expo plugin, API keys and device authorization.
- The first user becomes admin. Admins can make sign-up invite-only.
- People without an account join a split through magic links and guest sessions, and can later claim their history when they sign up.

## Money

Money is the part of the app that must never be wrong.
- **The server computes every figure.** Clients only format. Each named figure (spent, owed to you, you owe, net worth, left to spend, not planned yet, ...) has exactly one function in the figures registry (`src/server/figures/registry.ts`), which the web, v1 and the e2e number audit all read.
- **Pure math lives in `@retrospend/domain`:** minor-unit arithmetic, conversion, rounding, split computation, fiscal months and recurring dates. The rate convention is USD = 1, fiat per USD, crypto USD per coin.
- **A missing rate is an error, never 1.** It throws `MissingRateError`.
- **No floats.** Stored amounts are `Decimal` columns. The wire format is `{ minor, currency }` with integer minor units; converted amounts carry original, home, rate, rate type and rate date.
- **Exact decimals everywhere on the server.** Money math is the domain `Dec` (40 digits, half to even). Prisma's `Decimal` appears only at the database boundary and crosses by string. A number leaves Decimal only through `toFloat` or `roundedMajor`, as an object literal property value or a return value (or the amount handed to `formatCurrency`), and enters through `fromFloat`. A writer that still receives a number hands Prisma `columnText(value, scale)`. `src/test/money/arithmetic.test.ts` counts every other float and Prisma `Decimal` operation and its baseline is empty; a hit that is not money is excused by a named entry with its reason. `src/test/money/write-guard.ts` refuses a number written to a Decimal column in every real-Postgres test.
- **One rounding rule.** Every stored figure and every group balance rounds half to even, each row once, so a legacy share of 12.73333333 reads the same on the plan, the Summary tab and People.
- **Rate types are real:** ARS has official, blue, card and MEP rates. Each home currency has a default rate type the user can change. Server rate logic is in `src/server/services/rate-types.ts` and `bookedRate` in `packages/domain/src/activity-rows.ts`.
- **One formatter.** `@retrospend/domain` formats every amount on every platform. Golden vectors in `packages/domain/vectors/` run in web vitest and mobile jest.

### Money writes: preview, apply, undo

- Each money mutation is a service function in a `*.mutation.ts` file that may not import the database client directly.
- **Preview runs the real mutation** in a transaction that always rolls back, takes a figure snapshot before and after, and returns `{ changes, unchanged }` (`src/server/services/preview/`). Preview and result cannot drift because they are the same code.
- Every money mutation returns an undo token, and undo is itself a mutation.
- Only deliberate money moves (income, transfer, exchange, paying someone back) change a Wealth account, and only when the user picks one. An everyday expense never touches an account.

### Budget engine

`src/server/services/envelope/` holds the envelope budget engine. The pure core is `engine.ts`. Movements (assign, move, cover, take back) go to an append-only ledger under an advisory lock and are idempotent on client ids. One engine runs eight budget styles (Track, Limits, Flex, Every peso, Save first, 50/30/20, Weekly, Debt payoff). The budget is always in the home currency.

### Shared expenses and settling up

- Balances are person-centric: everything owed between two people rolls up to one balance, across projects.
- "Owed to you" and "You owe" are never netted in display; only net worth combines them.
- A rejected share is not owed. Every balance skips it (one rule: `COUNTED_SHARE` in `shared-expenses/balance.ts`, built from `shareCounts` in `@retrospend/domain/share-status`): the pair balances, Owed to you and You owe, net worth, a project's Summary and the person rows. The payer's Summary share absorbs it, as Remove me does. The payer's budget keeps it fronted, the cash left, so the budget can hold more than People shows owed until the split is fixed (the `split.rejected` item in Needs you); forgiving it from Budget stays refused.
- Answering your own share is refused where it would change what is settled: `share_locked` (the expense is settled), `share_is_correction` (a correction or a corrected expense) and `share_reject_reverses_payment` (a paid share), in `shared-expenses/answer-guard.ts`, each pointing to Ask to fix. An edit that changes no money field keeps every answer, and a claim merge of two rows that answered differently goes back to pending.
- A payment is one record in the currency paid. It clears same-currency debts first, then converts.
- The receiver confirms. The app finalizes proposals left unconfirmed for 7 days (`payments/auto-finalize.ts`, hourly from `instrumentation.ts`), as the receiver, with the same writes as a confirm. A payment the receiver reopened stays pending.
- Code: `src/server/services/payments/` (the allocator is `allocate.ts`), `people/`, `shared-expenses/`, `transfers/`.

## Events, push and webhooks

- Every service mutation appends to an event outbox in the same transaction (`src/server/services/events/`). After commit, the outbox feeds three readers: the v1 events feed, signed webhooks (HMAC-SHA256, retries, SSRF guard), and push fan-out.
- **Push senders** (`src/server/services/push/senders/`): APNs for iOS, FCM for Android with Play services, and Web Push for UnifiedPush on Android without Google. Each turns on only when its settings are present.
- **A push carries ids, types and amounts, never titles, notes or names**, so a push relay cannot read anything personal.
- Email goes over SMTP (`src/server/mailer.ts`) and is skipped when SMTP is not configured.

## Go sidecar (`sidecar/`)

A single Go binary (`sidecar/main.go`) on port 8080, sharing the Postgres database through `pgx`.

| Job                                                                                       | Schedule                     |
| ----------------------------------------------------------------------------------------- | ---------------------------- |
| Exchange rates from [syntheit/exchange-rates](https://github.com/syntheit/exchange-rates) | daily 09:05 UTC              |
| Heartbeat for the admin page                                                              | every 15 minutes             |
| Database backup (`pg_dump`) with retention                                                | `BACKUP_CRON`, default 03:00 |
| Data retention cleanup (old events, tokens, stale guests that no record or project names) | daily 03:00                  |
- **Bank statement importer:** `POST /process` takes a PDF or CSV and streams progress as NDJSON. It keeps nothing of a file once it answered.
  - PDFs are parsed with poppler. The columns of a CSV come from the known bank layouts, or from the LLM for any other file.
  - Rows are enriched by an LLM (Ollama or OpenRouter). It returns 503 when neither is configured.
- **How the app and the sidecar talk:**
  - The app calls the sidecar at `SIDECAR_URL` with `Authorization: Bearer $WORKER_API_KEY` (`src/server/services/integration.service.ts`).
  - The scheduler calls back into the app at `/api/internal/webhooks` with the same key.
- **Recurring expenses are posted by the app** (`src/server/services/recurring-auto-post.ts`), never by the sidecar. A Go test fails if any sidecar file inserts an expense or moves a template. With the device engine flag the phone posts auto-pay recurring items too, income included (`apps/mobile/src/features/recurring/poster.ts`): on app open and, on Android, from a Google-free background task. It queues one confirm per due period through the outbox, each carrying the template's version and `auto: true` (v1 `POST /recurring/{id}/confirm`, which books it as the sweep does: income as the row only, with no account leg, and refuses unless the template still pays automatically with a fixed amount), obeys `RECURRING_AUTO_POST` through `features.autoPost` in server info, and leaves protected accounts alone. A person's income confirm, with its account, keep and plan options, stays online. The server sweep keeps running and whichever posts a period first wins; the other retires on `recurring_already_posted`.
- **The sidecar copies text it is given and never composes user-facing text.**

## Mobile app (`apps/mobile`)

Expo (one SDK behind the latest, never a `.0`), React Native and expo-router. iPhone, iPad and Android ship from one codebase with native idioms on each:
- **iOS:** native controls, Liquid Glass on chrome only.
- **iPad:** a sidebar on iPadOS 26.1+.
- **Android:** modern Material 3 (floating tab bar, FAB, collapsing top bar, predictive back on Android 16+).

Minimums are iOS 16.4 and Android 8 (API 26).
- **Code layout:**
  - Route files in `app/` are thin. Screens live in `src/features/<area>/` and primitives in `src/ui/`.
  - Platform-specific files use `.ios.tsx` and `.android.tsx`, guarded by `src/ui/platformFiles.test.ts`.
  - Native modules live in `modules/` (predictive back, notifications, system surfaces, iPad sidebar, hardware keys) and config plugins in `plugins/`.
- **Server connection:** the app talks to the server only through `@retrospend/api-client` over `/api/v1`.
  - The default server is retrospend.app. "Self-hosted" on the connect screen points it anywhere.
  - The bearer token is stored in the Keychain or Keystore, keyed by server origin.
  - A signed-in account's client is made in one place (`src/auth/account-api.ts`), for the app and both background tasks.
  - `src/protection/` owns the account's encryption keys on the phone (`key-holder.ts`) and whether Advanced protection is on (`state.ts`).
  - Turning it on is one sheet (`src/features/settings/protection/TurnOnSheet.tsx`): the recovery key first, then the passwords, then one button that saves the keys and turns it on. The order of what is sent, and what may be sent again, is in `packages/crypto/src/client/enable-flow.ts` alone.
- **Offline first:**
  - Each account has two encrypted files and one key of its own (`src/data/device-store.ts`): `durable` for what only the phone has, `cache` for what the server can answer again. Whoever writes a row picks the file. Leaving (`src/auth/leave.ts`) destroys the key; a session the server ended keeps it.
  - Reads go through a cache (`src/data/cache.ts`) versioned by schema and build.
  - Writes go through an ordered outbox (`src/data/outbox.ts`, `sync.ts`). Each entry has a client-generated id that doubles as the idempotency key and the new row's id, plus the base version it edits.
  - A conflict is parked, never dropped or retried blindly.
- **Android works fully without Google services.**
  - `google-free.json`, `test/google-free.test.ts` and `scripts/check-google-free.sh` fail the build if Play services or Firebase enter the dependency tree.
  - Without push, Android polls the events feed in a background task and posts local notifications.
- **Builds are local** (no EAS).
  - The app version is the root `package.json` version.
  - The build number is the commit count (`git rev-list --count HEAD`), shown in Settings.
  - Android release APKs go to an F-Droid repo; iOS goes to TestFlight. See `apps/mobile/README.md`.

## Design system

- Tokens are defined once in `packages/tokens/src/*.json` and generated into `src/styles/tokens.css` (web) and `@retrospend/tokens/theme` (mobile) by `pnpm ui:tokens`.
- The rules are in `docs/ui/GUIDELINE.md` and the checks in `docs/ui/CHECKLIST.md`.
- `src/test/uiRules` scans the source on every test run and compares per-file violation counts against `baseline.json`, which may only go down.

## Keeping end-to-end encryption possible

Server-side encryption of user text at rest is built behind `DATA_KEYS_WRITE` (off by default); the server holds the keys. End-to-end encryption is not built. Operators read [`docs/encryption-at-rest.md`](encryption-at-rest.md); the threat model is [`docs/security/threat-model.md`](security/threat-model.md). These rules keep the door open:
1. Every free-text field (titles, notes, names) is declared through `userText()` in `packages/api-contract/src/common/user-text.ts`, so one list names every field.
2. No server feature reads titles (merchant normalization, server AI categorization, title rules) without a client-side path. The known exception is envelope title rules.
3. Notification and email text is built in one place from ids, types and amounts.
4. The event outbox, webhooks and audit JSON carry ids, not titles.
5. Title search stays in its two services (`src/server/services/search.service.ts` and `expense-list/search.ts`), so a client-side path can replace them.
6. Plaintext length is validated in zod. No new tight `VarChar` limits on user text.
7. The sidecar copies text it is given, never composes it.
8. Every table and column is in the protection inventory (`packages/api-contract/src/protection/inventory.ts` and `inventory-plain.ts`): sealed, rebuilt, kept or dropped, with a reason. A new sealed table also gets the `protection_guard` trigger in its migration, and a foreign key that points forward in the inventory's order is `DEFERRABLE`; tests fail until all three agree.

Preferred, for the same reason:
- Money math stays in pure `@retrospend/domain` functions over loaded rows.
- New entities get client-generatable ids and a version.
- User text lives in its own columns.
- API v1 treats user text as opaque.

## Deploy shape

- Two images, `synzeit/retrospend` and `synzeit/retrospend-sidecar`, plus `postgres:16-alpine`. See `docker-compose.example.yml`.
- The web image is a three-stage `node:24-alpine` build. It installs only the web app's workspace dependencies, so mobile dependencies never enter it. It runs as a non-root user on port 1997.
- Runtime configuration comes from the environment, never baked into the image. Uploads and exports live on separate volumes.

## Decision log

| Decision                                                                                                                                                                         | Why                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Root stays the web app; mobile and packages added beside it                                                                                                                      | No file moves in a 600+ file app while many branches were open. A move to `apps/web` can come later in one mechanical commit.                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Mobile uses a versioned REST API, not tRPC                                                                                                                                       | Store builds outlive server versions. Widgets and third-party clients need a stable contract anyway.                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Full API v1 built at once                                                                                                                                                        | Avoids building every feature twice when the CLI, MCP and GTK clients arrive.                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Preview is a dry run of the real write                                                                                                                                           | Hand-written "what will change" logic drifted from what actually changed.                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| One figure, one function                                                                                                                                                         | Two screens computing the same number differently is the most common money bug.                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Accounts change only on deliberate money moves                                                                                                                                   | Without bank sync, accounts touched by every expense drift from reality.                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Owed to you and You owe never netted                                                                                                                                             | Netting made "Owed to you" rise after paying someone back.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Postgres RLS under a user-scoped client                                                                                                                                          | A missed `where userId` in app code cannot leak another person's data.                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Access hardening: least-privilege grants, refused raw SQL on scoped clients, `SECURITY DEFINER` hygiene                                                                          | RLS stops logic bugs, not arbitrary SQL, so `retrospend_app` holds only what a scoped path uses and the scans fail a blanket grant or an unparameterized query. The limit is written down in `docs/security/threat-model.md`.                                                                                                                                                                                                                                                                                                                   |
| The app and sidecar connect as `retrospend_owner`, not the superuser (A2)                                                                                                        | `RESET ROLE` from `retrospend_app` used to land on the superuser. It now lands on a table owner that is not a superuser and holds no database `CREATE`, until a separate login for scoped work (A3). The superuser runs only a catalog-only bootstrap and never reaches the app's environment.                                                                                                                                                                                                                                                  |
| Android without Google, Google only as an extra                                                                                                                                  | De-Googled phones (GrapheneOS) are first-class. Features must not depend on Play services.                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Integer minor units on the wire, `Decimal` in the database                                                                                                                       | Floats lose cents. ARS and crypto amounts exceed what naive formats handle.                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Text is sealed at rest with per-user keys for personal text and one instance key for shared text; the AAD binds table, column, row id and key id (D11)                           | One key over everything nears the safe nonce limit, and shared text is read by people who hold no key of the author's. A ciphertext copied to another cell fails to open.                                                                                                                                                                                                                                                                                                                                                                       |
| Opening is always on when a master key is set; sealing is behind `DATA_KEYS_WRITE`; the epoch (`fieldEncryptionSince`) is set once and never cleared                             | A flag-off or older-version server can still read what a flag-on one wrote. After the epoch, search and filters on text must run in the app, whatever a process's own flag says.                                                                                                                                                                                                                                                                                                                                                                |
| A sealing floor and start gates refuse a start that could silently make a new key or read ciphertext as text (D11 PR 9)                                                          | An older binary cannot protect itself, so the database records the highest floor and refuses a lower build, a missing master key or a lost instance key.                                                                                                                                                                                                                                                                                                                                                                                        |
| Contact lookup by a keyed hash on the instance key, with the table in the label (D11 Rev 3)                                                                                      | An address cannot be matched once it is sealed. One instance key keeps claim and resume working across creators, at the cost that a keyless dump shows who shares an address.                                                                                                                                                                                                                                                                                                                                                                   |
| Recurring auto-post runs in the app; the sidecar keeps only its heartbeat                                                                                                        | The sidecar then never holds the master key, and posting uses the same confirm code, undo and events as a manual confirm. With the device engine flag the phone posts auto-pay expenses and income as well (app open, Android background), under the same setting, with the row only as the sweep books income.                                                                                                                                                                                                                                 |
| JSON copies (undo stashes, replayed responses, import rows, audit text) are sealed too                                                                                           | They held the same text as the columns in plaintext, so sealing the columns alone would not have changed what a dump shows.                                                                                                                                                                                                                                                                                                                                                                                                                     |
| No matching of category names across people (D19)                                                                                                                                | The creator's category name is under the creator's key, and the server never compares names across users. A shared expense routes by the viewer's own category or envelope rules.                                                                                                                                                                                                                                                                                                                                                               |
| Turning Advanced protection on or off is one transaction, with a digest of every row compared before anything is deleted, and a database trigger instead of a transitional state | A state between ON and OFF would need every reader and writer to know it. The trigger's share lock on the user row waits out writers in flight and stays as the guard afterwards.                                                                                                                                                                                                                                                                                                                                                               |
| Both switches name the vault's head by the nonce it is sealed with, and a turn-on empties the vault before it uploads anything                                                   | A vault that was emptied or restored counts from an old version again, so a version alone let a late turn-on land over other rows than it had sealed. The nonce never comes back, so once the vault was emptied a turn-on without an answer has landed or never will: a phone settles it with one call, without keys or a password, and nothing an earlier try left can be in the way. The price is that a try that stopped uploads everything again.                                                                                           |
| A vault says which content it holds: its head carries a sum over the nonces of all records, and each record names the versions its writer had seen                               | A version number alone let a server give another content under the same number, or show one history to a phone of another, and a restore could drop an edit without a word. The nonce names a content without a key and also of a record nobody can read. No phone can know which head is the newest, so what was lost is decided by what the writer had seen, and never by the marks a repair leaves.                                                                                                                                          |
| A closed budget month keeps where its categories and its projects counted (`links` and `projects` in the close)                                                                  | Moving a category, archiving or combining an envelope, or counting a project elsewhere then changes open months only. A finished month nobody has opened has no close yet, so when somebody else takes the person off a project, the book keeps where it counted (`leftProjects`) until that month closes. With protection on the server has neither and a phone learns of it later, so there the sealed book also says where each membership counted last, for whichever phone closes the month. "Not in budget" stays a setting for all time. |
| Wording is "encrypted at rest; the server holds the keys", never "end-to-end"                                                                                                    | The server opens every cell it needs, and no audit exists yet.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
