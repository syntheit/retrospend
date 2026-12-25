# Threat model for Advanced protection

**DRAFT. Not a security claim.** This document describes a design that is only partly built. No audit has been done. An independent audit comes before any public statement that Retrospend is end-to-end encrypted (spike phase 6, W2), and until that report exists nothing here may be used in marketing.

Written 2026-11-08 against base commit `d081bfc1` (the crypto foundation F1 to F3 is merged there) plus D1 (server field crypto), merged into the segment at `038d4709`, which this branch does not contain; D1 files are read from `e2ee/d1-field-crypto`. Every technical statement cites the file it comes from. Where the design in `docs/roadmap/e2ee-spike.md` (the spike) and the code disagree, section 12 says so, and the code is what this document describes. Section 14 covers database access, which applies to every account. Section 4.2 describes turning protection on and off as of 2026-12-24. Sections 7 and 7.1 were updated on 2026-11-13 for the built D11 (encryption at rest behind `DATA_KEYS_WRITE`); the rest of the text is as of the base commit.

## 1. What exists today

| Piece | State | Where |
|---|---|---|
| Primitives (XChaCha20-Poly1305, Argon2id, kdf, sealed box, BLAKE2b) over libsodium | Built, merged | `packages/crypto/src/primitives.ts`, `web.ts` |
| Sealed record format | Built, merged | `packages/crypto/src/format.ts` |
| Key hierarchy, wraps, recovery key text, fingerprint phrase | Built, merged | `packages/crypto/src/keys.ts` |
| Known-answer vectors from other implementations | Built, merged | `packages/crypto/vectors/*.json`, `src/self-test.ts` |
| Server-side encryption at rest of user text (D11): field map, per-user and instance keys, master key, canary, epoch, rollback floor, start gates | Built, behind `DATA_KEYS_WRITE`, off by default. Production builds allow sealing from the release that carries `SEALING_RELEASED = true`, and only when the operator sets the flag | `src/server/crypto/` (`field-crypto.ts`, `fields.ts`, `release.ts`), `src/server/services/keys/`, `docs/encryption-at-rest.md` |
| Backups encrypted with age (optional, operator key) | Built, merged | `sidecar/tasks/backup.go`, `docs/self-hosting.md` |
| Admin access log, shown to the person | Built, merged | `prisma/schema.prisma` (`AdminAccessLog`), `src/features/settings/security/admin-access-block.tsx` |
| Nonce CSP | Built, merged. Trusted Types is report-only, blocked by two dependencies (section 9) | `src/lib/csp.ts`, `src/proxy.ts` |
| Push text built from kind, ids and amount only | Built, merged | `src/server/services/push/message.ts` |

Nothing outside `packages/crypto` imports `@retrospend/crypto`. No user can turn Advanced protection on, no account has an Advanced key, and no sealed record store exists. The server-side encryption at rest in section 7 is built and is a separate thing: the server holds those keys. It is off until the operator sets `DATA_KEYS_WRITE`. Everything below about flows is design. Everything below about formats and keys is code.

## 2. Two modes

**Default accounts.** The server can read the data and compute every figure. Email reset works. Goal: a stolen database or backup does not reveal text. Built (lane D, section 7): per-user data keys and one instance key, wrapped by a server master key, behind `DATA_KEYS_WRITE`. Amounts stay plain so SQL and the money engine keep working. Admin pages show identity, not titles; that is authorization (section 4.1), not encryption.

**Advanced protection.** Opt-in, per account. Personal data is sealed on the device with keys the server never holds. The server cannot compute personal figures, so the device does (lane P). Turning it on requires at least one recovery method. If a person loses the password and every recovery method, the data is gone, by design.

## 3. What Advanced protection will protect, and what it won't

It will protect, from the server and anyone who reads its storage:

- Every personal record: expense amounts, titles, notes, places, categories, recurring templates, budgets, accounts, balances, transfers, settings (spike section 2.1).
- The keys that open them. The server stores only wrapped keys.

It will not protect:

- **Shared data.** Shared expenses, splits, payments, people, projects with every expense in them (a project with one person too), and budget books that have another member stay readable by the server and by everyone in them (spike section 2.3). The settings page and the shared-expense sheet must say so once.
- **Metadata.** See section 8.
- **A compromised device that is unlocked.** Keys and plaintext are in memory there.
- **A compromised web app delivery.** See section 9.
- **A weak password against a server that is hostile.** See section 5.2.
- **Availability.** The server can withhold, delete or roll back records (section 6).
- **What a person tells another person.** A member who sees a shared expense can copy it.
- **Anything before the commit step of turning protection on.** Plaintext rows and older backups exist until they are deleted and the retention period ends (spike section 5.1).

## 4. Actors

### 4.1 Curious operator

Someone who runs or administers the server and wants to look at one person's data, without attacking anything.

- Default today: the admin pages show identity, not titles (spike section 3, "Admin"). Admin actions on an account are written to `admin_access_log` with a stable action code, and the person reads their own rows under row-level security (`prisma/migrations/20261103100000_admin_access_log/migration.sql`). The log covers actions through the app. It does not record someone reading the database or the host directly.
- Default with `DATA_KEYS_WRITE` on: text written since is ciphertext in the database. An operator who also has the master key (environment or file on the app host, `master-key.ts`) can decrypt all of it, and the running process holds plaintext while it serves. Encryption at rest therefore protects against the database and backups leaving the host without the master key, not against the person who runs the app process. Section 7.1 lists what it does not protect.
- Advanced: the operator cannot read personal records. Shared data and metadata stay visible.
- Self-hosting: the operator and the user are the same person, so the hosted operator is out of the trust chain.

### 4.2 Compromised server

An attacker who controls the app, the database and the master key, or a malicious operator who modifies the app.

- Default: full read of everything the app can read. Out of scope for encryption at rest.
- Advanced, passive (reads storage and traffic): sees ciphertext, wrapped keys and the metadata in section 8. Cannot open records without the password or a recovery secret.
- Advanced, active (changes responses): can
  - return weak but in-range Argon2id parameters and a chosen salt (section 5.2);
  - withhold, delete or replay old sealed records and wraps;
  - seal a substitute account key to a device or contact public key (section 5.6, open requirement);
  - serve modified web code (section 9);
  - answer prelogin with `old` for an account that has moved, so that a client sends the typed password, from which the server can derive the master key. No screen of the phone app sends a typed password, whatever a server answers, also on a phone that never saw the account (`apps/mobile/src/auth/sign-in-secret.ts`; `apps/mobile/test/lying-server.test.tsx` searches every request for it). All a server gets from the app is what Argon2id makes of the password at the full strength, for a salt the server may choose, to guess against; every other strength is refused before anything is derived. One fixed salt for everyone lets it prepare one list of guesses, so the password of an account with keys has 14 characters or more. For `old` the app sends nothing and says the account needs one sign-in on the web, with no link to it; a lying server can use that text to send a person to its own page (section 9), so the text tells anyone who ever turned protection on to stop. After its first finished sign-in to an account a phone keeps a record of it (a hash of the server origin and the email, in the Keychain or Keystore, this device only, `apps/mobile/src/auth/device-records.ts`) and refuses `old` for it from then on, naming the person who runs the server as the one to ask. A second one says that the phone's session on this server was made with a derived secret, so a signed-in phone refuses `old` whatever address the server names. A missing prelogin or an answer it does not know is "this server is too old", with no way around it.
    Another record, found by the account id, says that the account has keys, and which set. With it the phone makes no second set, except in the place of one it did not make while protection is off (below), and changes the password only by rewrapping the keys. A server can make a sign-in succeed with a salt of its own and then say there are no keys, so the phone does not forget this record by itself while protection is ON or not known for the account: it only marks it, and drops it at the next prompt once the phone knows protection as OFF. Otherwise only the person's own turn-off, or deleting the account, ends it. An account whose protection is ON, or cannot be told, counts as one with keys even without the record. Every prompt asks GET /me for the address right before prelogin, because the address may have changed on the web; an answer about another account id sends nothing. Limits: trust on first use (a new phone, or one restored from a backup that does not carry device-only Keychain items, has no record), and a server that signs the person in under another account id is another account to the phone.
    The web keeps only the record of the keys, by the address, in local storage. It protects nothing against a server that serves the page (section 9) and is not kept on a page without `crypto.subtle` (a self-hosted instance on plain http) or where storage is blocked. The web sends the typed password of an account without that record when prelogin answers `old` (`src/lib/protection/old-account.ts`, the only file that does).
    Whether protection is on reaches the app in GET /me, and the phone keeps the first ON it sees for good (`apps/mobile/src/protection/state.ts`, one Keychain or Keystore item per account that sign-out leaves in place): no server answer clears it, only the person (turning protection off, confirming that another phone did, the unlock screen of a phone with no keys whose server has none either, or, with the password, a phone that signed in anew, whose store holds no period and no record of the vault). A server can bring any phone to the last two: it ends the session or gets the person to sign out, and then answers "no keys", or OFF. So a phone whose own store is still in a protection period ends it only with that period's receipt, like a turn-off made elsewhere (`apps/mobile/src/protection/endProtection.ts`); without one, or when the store cannot be read, or holds a change of its own without a period, the ways on are the export, while the keys are here, and signing out. Signing out deletes what this phone still holds, which may be the only copy, so it asks and says that first. A phone is in the period from the answer to its own turn-on, or from the first head it accepts. One that holds no period (it signed out, or got neither) has only the person's word: the confirm says not to continue if they didn't turn it off, and that the server will be able to read new entries. The phone holds back plain writes on the strength of it, in the one client factory (`protectionFor` in `createAccountApi`, `apps/mobile/src/auth/account-api.ts`): with ON kept, every personal call is answered by the phone's own store or refused, whatever the server says, and an OFF from an earlier run is asked about again before anything personal leaves. A phone that never saw ON trusts an OFF (trust on first use again). A phone restored from another's backup is one of these: that memory is a keystore item of the old device only, so the restored phone learns from the server again whether protection is on, and believes an OFF. Every screen that asks for the password while signed in (deletion, password change, turning on, and on the web two-factor and the email change) asks prelogin and sends the derived secret; a new password goes as a credential text (`packages/crypto/src/credential-text.ts`). The password change asks the record or the keys route first whether to rewrap keys: for an account with keys the browser or the phone derives the old and the new sign-in secret, rewraps the account key, and checks that the new wrap opens from the new password before it sends anything (K2, below).

  It cannot move a record to another id, entity, version, user or collection, or present a genuine wrap as another role or id, without the tag check failing (sections 5.5 and 6).

  A password the server has seen (`samePassword`, `packages/crypto/src/client/enable-flow.ts`):
  - An account from before the move to derived secrets sent its typed password to the server, and old backups hold a scrypt hash of it, cheaper to guess than Argon2id. A key set made with that password would open for whoever has either.
  - So turning on refuses a new password that equals the current one: the phone derives the current password with the new salt and compares. Nothing is sent then. The password step also says to use one never used here.
  - What no code can refuse is an older password: the phone does not have it and the server must not be asked. That holds for turning on, for a later password change back to a password from before protection, and for the new password after a recovery. The account key stays the same through all of them, so such a password opens the wrap that was made with it.

  A key set the phone did not make (`packages/crypto/src/client/made-set.ts`):
  - A server that saw the typed password can make a key set under it, and so can a page it serves. A phone that sealed with that set would seal for them.
  - So a phone turns protection on only with a set it made itself. The flow that makes the keys writes the set's public key and date into the account's own encrypted file (`apps/mobile/src/protection/made-keys.ts`), and no answer of the server ever writes it. The Security row compares the date, and the turn-on compares the opened keys with the record, again right before the first row is sealed. The host hands out no other keys for sealing.
  - Any other set, also an honest one of the person's other phone, or one from before a sign-out, gets the same answer: make new keys on this phone. `POST /me/protection/enable` with `replace` puts them in the place of the old ones, only while protection is off, with the same proofs as a first set, and under the lock a turn-on takes first. Records sealed under the old set are deleted; the plain rows still exist then.
  - A phone whose protection is on already is not asked: it unlocks with the set there is, and so trusts the phone that turned it on.

  Changing the password of a keyed account (K2):
  - `POST /me/protection/password/begin` releases the `ak-password` wrap only to a caller that proved the current auth key. A wrong key is a counted try (5 per session and 20 per account in 15 minutes, shared with every password check), so a stolen session cookie gets no wrap to guess against offline, only online guesses at that rate.
  - `POST /me/protection/keys/open` is the read an unlock and the enable read-back share. It releases the `ak-password`, `private-key` and `collection-key` wraps under the same proof and the same tries, and never the `ak-recovery` wrap or a public-key wrap: of the recovery wrap it shows only `recoveryWrapDigest` (BLAKE2b-256), so a stolen session that guessed the password still gets no offline target for the recovery key. One function, `releaseWraps` (`src/server/services/protection-keys/release.ts`), decides which roles leave under which proof and is the only reader of wrap bytes. The digest shows a device that the server stores the recovery wrap it sent; a server that holds the wrap can compute it, so it is no proof against a hostile server.
  - Rotation deletes the old wrap row and replaces the salt, but a backup taken before it, or a hostile server replaying the old salt and the old wrap, still opens the account key with the old password.
  - Only rotating the account key itself (spike section 4.6) defeats that replay. Rotation here rewraps the same account key, so the private key, the collection keys and a phone's own copy of the account key stay valid and nothing sealed is touched.

  Setting a new password with the recovery key when the password is lost (K3-2):
  - The reset email is the way in. Three public routes, `POST /auth/recovery/check`, `/auth/recovery/begin` and `/auth/recovery`, take the token from the link in the body. They are public writes: any session sent with them is dropped, so nothing is written or recorded as a cookie's user, and no handler reads the session. A token from an admin-made link, an unknown, expired or used token is the same 404 `invalid_token`.
  - The server cannot open the recovery wrap, so the recovery key proves itself with a separate secret derived from it (the recovery auth key, RK subkey 2). The server stores only its SHA-256 (`recoveryHash`, a column the app role cannot read) and compares in constant time. The proof has 256 bits, so no slow hash runs on a public route and no instance secret is needed. An account whose keys were made before the proof existed answers 409 `recovery_unavailable`.
  - `begin` releases the `ak-recovery` and `private-key` wraps and nothing else, to a caller that holds a live link and the proof; never the `ak-password` wrap, so a stolen link plus a guessed key hands over no offline target for the password. `release.ts` stays the only reader of wrap bytes. A stolen email account alone gets no wraps: the key is still needed, and a wrong proof is a 400 `wrong_recovery_key`.
  - Guessing limits, in this order on every route: the sender (one bucket for the three routes, 10 a minute per IPv4 address or IPv6 /64), then the link by its hash (an unknown link is a cheap 404 that spends no try), then one recovery try (5 per link and 10 per account in an hour, counted before the compare), then the compare. `check` spends no try; `begin` and `commit` each spend one, so a person has one wrong key, a full run and one spare. The counters hold a hash of the link, never the link.
  - `commit` does not trust `begin`: it checks the link and the proof again, then in one owner transaction spends the link with a conditional delete (hash, user id, origin `email`, expiry; a count other than one rolls everything back), swaps the password hash only if it is still the one that was checked, replaces the `ak-password` wrap and the parameters only if the key set version is still the one `begin` showed (409 otherwise), ends every session, deletes the account's API keys and records an audit entry with ids only. The "password changed" email goes after the commit and says sessions ended and API keys were removed. There is no Idempotency-Key on purpose: the link is single use, so a retry after a lost answer is a 404 and the person signs in.
  - Two-factor is never skipped: signing in after recovery still asks for the code. Recovery works in every protection state and with the flag off, so turning the flag off cannot strand a keyed account.
  - What it does not stop: someone who has the recovery key and the email account can take the account over (the recovery key is the whole account, section 5.7); a hostile server can refuse the routes, or answer `check` with "no keys" so a client offers the plain reset, which removes the keys only while protection is OFF and refuses with `protected_password` otherwise.

  Making a new recovery key (K3-3):
  - `POST /me/protection/recovery-key` replaces the `ak-recovery` wrap and the stored proof hash together, in one owner transaction through the key set's one compare-and-swap (`applyKeyChanges`, writer `newRecoveryKey`). The caller proves the current sign-in secret (a counted password try, the same counters as every password check), and the transaction requires the stored password hash to still be the one that was checked. A rotation, a recovery or an email reset that committed since the caller read the version is a 409. The device checks the new wrap opens from the key's text before it sends.
  - The old recovery key stops working at that commit and not before. The recovery commit holds the same set lock and re-checks the proof under it, so an old key cannot commit once the new one has landed. A stolen password session can make a new recovery key only with the current sign-in secret, and the new wrap is not an offline target any earlier than the old one was: `keys/open` still shows only its digest.

  Turning protection on and off (`src/server/services/protection`; built behind `ADVANCED_PROTECTION_ENABLED`, no client drives it yet):
  - What is sealed, kept and dropped is one list, `packages/api-contract/src/protection/inventory.ts` and `inventory-plain.ts`, with a reason for each exception. A test fails on any table or column of the schema that is in neither.
  - `GET /me/protection/rows` hands a signed-in session every personal row in the clear, as `/sync` does. It needs the `vault` scope, so no token, API key or device session can read it, and it answers `protected_account` once protection is on.
  - `POST /me/protection/on` runs in one transaction. It locks the user row, then the key set (vault writes wait), requires a recovery wrap with its proof, checks the vault's head version, locks every personal row, and compares a BLAKE2b-256 digest of all of them with the one the phone computed from what it sealed. Only then does it delete the plain rows, uploaded account pictures, import and export jobs with their files, stored answers and undo copies, personal events, and queued webhook and push deliveries, take the ids of the person's categories and envelopes out of the shared history (`audit_log_entry.changes`, whoever wrote the entry; turning off does not put them back), end the other sessions and set the state. It keeps which shared rows were linked to those categories and envelopes (`protection_shared_link`: ids of shared rows, never of the category; no app grant; gone at turning off), so the server knows that the person filed a shared cost, and not where. Rows that turning off could not write back are refused here, before anything is deleted. The bytes of uploaded account pictures are among the rows the phone seals. The commit lists the files to delete in the database (`pending_file`) and each leaves the list when its file is gone, right after the commit or in the hourly sweep. The digest shows that the phone read the same rows; the server cannot check that the sealed copy opens, so the phone reads it back first.
  - Jobs that hold personal text come under the same lock. An import job is created in a transaction that holds the user row as a writer does (`holdUnprotected`), so it is either deleted by the turn-on or refused after it. A finished export is listed in `pending_file` before it is written and taken off by the transaction that names it on its job, so a crash in between leaves no ledger on disk that no row names.
  - What an import reads stays with that import. The sidecar keeps no cache of merchants or of file layouts (older versions wrote both to disk, for everybody; it deletes those files at start), and the file it works on is deleted after the answer, or at the next start after a crash. The logs of imports, exports and the sidecar name an error by its code or type, because its text can quote the file.
  - From then on the database refuses a plain personal row: the trigger `protection_guard` on every sealed table reads the owner's state under a share lock, so a write that was in flight is either in the digest or refused, whatever its snapshot. The income, its currency and the default accounts on the user row have a check constraint.
  - Both commits need the current sign-in secret, checked by the same code, tries and refusals as `keys/open` (`proveSignInSecret` in `release.ts`), and refused when the password changed since the check. A right secret gets its try back here, only that one and only within its window, so a guesser beside the owner gains nothing; in return an account may start 20 commits in 15 minutes. A stolen session alone can therefore neither delete the plain rows nor have the vault deleted for rows of its own making; it can still read rows before turn-on, and write or tombstone sealed records. Turning off also refuses when no row but the settings row came back while the vault holds records, unless the request says that is meant.
  - `POST /me/protection/off/rows` puts opened rows on the server before protection is off: the person asked for that. They wait in `protection_restore_row`, sealed at rest like other text when `DATA_KEYS_WRITE` is on, and go at the commit, at `DELETE /me/protection/off/rows`, or after a day (hourly sweep). A backup taken in between holds them.
  - An account may hold 100,000 records (deleted ones included) and 96 MiB in its vault, and as much may wait for a turn-off (`packages/api-contract/src/vault/limits.ts`). Both are counted in the transaction that writes, under a lock of the account, so batches sent at once cannot pass them together. A vault that is full answers 409 `vault_full` and still takes deletions; the phone keeps its changes and says so. A row sent back that is mostly JSON structure is refused, because the commit holds the rows in memory as objects. What this does not stop: many accounts, each under its limits.
  - `POST /me/protection/off` accepts only rows that name the caller and each other, by foreign key and inside JSON (`services/protection/row-ids.ts` lists every id a JSON or text column holds, and a test holds the list to the inventory and to the readers' schemas; ids in closed months and in the log of budget edits are history and not refused, since their readers only compare them or, for the undo of an edit, ask again whose each row is), writes them under row-level security, reads them back and compares digests before it deletes the vault. A row that names a picture's path is refused: a picture comes back as bytes, is encoded again and gets a new path, and an account's picture is only ever read or deleted under a path that carries its own id (`accounts/picture.ts`). Links from shared costs are set where the row was linked when protection turned on, or under the rules of the routes that set them. A picture is matched to an account that shows one before it is decoded, and is limited to 5 MB and 50 million pixels.
  - A turn-off leaves a receipt (`protection_receipt`): the version of the vault's head, a 32-byte tag the phone made with the secret of the protection period, and 1,064 bytes it sealed for the person's other phones. It is stored with the change of state, kept as long as the account, and shown by `GET /me/protection` in either state, so another phone can tell a true OFF from a restored backup or a lie. The server compares the head with the vault's and cannot check the tag. It also cannot check that the rows it was sent are those of the vault, which it cannot open: it compares the head's version, the digest the phone gives with the rows staged, and the rows stored with the rows staged. That the rows are the vault's is the word of the phone that turned it off.
  - When records are lost for good (damaged, held back, or in a form no app here can read), the phone can turn protection off without them: the person sees what goes, and confirms with the password. The receipt then says so itself (`turned-off-incomplete`), and no phone follows it by itself: each keeps its rows, offers the export, and goes on only with the person's own confirm and password (`packages/device-sync/src/period.ts` is the one place that says which receipt is enough). A phone that turned it off under a head it could never read leaves a receipt nobody can read, which counts as none. The server learns nothing about what was lost.
  - What stays after turning on: write-ahead log, database free space and backups until they age out (section 4.3), and the ids and times of personal rows in `sync_change`.

### 4.3 Compromised backup

A copy of the database dump, or of the sealed store, in someone else's hands.

- Default today: a plain `pg_dump` unless the operator sets `BACKUP_AGE_RECIPIENT`, in which case it is encrypted to a public key whose private key never lives on the server (`docs/self-hosting.md`). Retention is `BACKUP_RETENTION_DAYS`, default 30.
- Default with `DATA_KEYS_WRITE` on: text written since is ciphertext, amounts and dates are not. Data keys live in a separate schema excluded from the main dump (D2, built), with their own backups on the same retention. Crypto-shredding on account deletion (D3, built) helps only for rows that are sealed, and a deleted account's key stays in older key backups, including the pre-flag backup pair, until they age out (section 7.1, `docs/self-hosting.md` "Data key backups").
- Advanced: sealed rows are ciphertext. Plain columns (ids, timestamps, sizes, shared data) are in the dump. Backups taken before the commit of turning protection on still hold personal amounts until retention ends.

### 4.4 Stolen phone

- **The account's keys are on the phone** (`apps/mobile/src/protection/key-holder.ts`): the account key and every collection key, in one Keychain or Keystore item written with `AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY` (`apps/mobile/src/lib/secure-store.ts`), so records open after a restart and in the background without the password. That class is readable while the phone is locked but after its first unlock since boot, and it is not copied to backups or other devices. No Face ID or fingerprint stands in front of it in this release: whoever can run the app on the unlocked phone, or read its keystore, has the keys.
- **These keys cannot be revoked from afar.** The phone wipes them on sign-out, on an account switch, when the server ends the session, on a reinstall, and, only while the account is known to be unprotected, when its key set changed or is gone. Each of those needs the app to run, and the ones the server decides need it to reach the server: a stolen phone kept offline keeps them. Signing the phone out from another device stops it from fetching new records, and a password change does not change the account key. Only rotating the account key (spike section 4.6, not built) makes a copied key useless for later records.
- **A protected account's keys survive a server that lost the key set** (restored from an older copy, or lying): the phone may hold the last copy, so it keeps the keys, opens what it has, seals nothing new (`keySetChanged`), and a session that ends after that leaves the stored copy in place. Limit: a session that ends before the phone was told the key set is missing still wipes them.
- Hermes cannot guarantee that text is wiped, so the item's text can stay in memory after the key bytes are zeroed.
- **What the phone keeps on disk is per account** (`apps/mobile/src/data/device-store.ts`), for every user, protected or not. Each account (server and user id) has two SQLCipher files, one for what only the phone has (unsent changes, push state) and one for what the server can answer again, under one random key of its own in the Keychain or Keystore, in the same accessibility class. The device engine's copy is a third file with its own key. A small encrypted device file holds what belongs to no account: that the app has run before, who is signed in (server address and user id), and the scrubbed error log. File and keystore names carry a hash of the account, so they show how many accounts there are, not whose they are.
- **An account leaves the phone by its key.** A sign-out (which first says what is unsent), a confirmed discard and an account the server says it deleted all do the same: the key item is overwritten, the files are deleted as far as that works, and the token, the sign-in cookies and the encryption keys go. Without the key the files cannot be read, so a damaged row, a full disk or a file that cannot be deleted leaves nothing readable; such files are deleted at the next start. No other account's file or key is touched. If the keystore neither overwrites nor deletes one of these items, the app says that some data is still on the phone, notes the account in the device file (bound to a hash of that very key, so the note cannot reach what a later sign-in writes), keeps it signed out and tries again at the next start. If the device file cannot take that note either, only the message is left. Limits: flash storage may keep old blocks of a deleted or overwritten key or file that nothing in the app can reach, and a dump of the app's memory taken before is not undone.
- **A session the server ended destroys nothing that only the phone has.** The token and the encryption keys go and the ordinary cached reads are emptied, but the account's files, their key and the unsent changes stay for its next sign-in, however long that takes. For a protected account that includes the rows this phone has opened, encrypted with the phone's store key and no longer with the account's. They stay on purpose: a phone may hold the last copy (a server restored from an older backup), and a server could otherwise make every phone drop its rows by ending its session. So signing a stolen phone out from another device does not take away what it had opened. Signing out on the phone itself does: it destroys the store key. If nobody comes back they stay on the phone, encrypted, until the person signs in again and signs out, clears the app's data or removes the app. The same holds when the server never answered a request to delete the account and the session ends after that, and when the app is killed between the server's yes and the first step on the phone: if the account no longer exists, only clearing the app's data or removing the app takes those files away. On iOS a removed app leaves its Keychain items behind, but not the files they open.
- **A key that reads as nothing is not taken for a sign-out.** Android's keystore can answer that for an item it cannot decrypt, and so does a phone restored from a backup. The app then deletes nothing and makes no new key over the files: it says that the account's data cannot be opened, tries again, and lets the person sign out after a warning that unsent changes may be lost. An iPhone's keystore says nothing only of an item it does not have, so there a sign-in the server accepted renames such files aside, unopened, and starts the account anew. They stay until the account leaves the phone, which deletes them after the same warning.
- **What outlives an account on purpose:** that it was seen protected (`apps/mobile/src/protection/state.ts`) and that its email signs in with keys (`apps/mobile/src/auth/sign-in-secret.ts`), both under hashed names in the keystore. Without them a server could answer "not protected" or "no keys" at the next sign-in and be believed.
- **Earlier builds kept every account's rows in one plain file.** A start that finds that file takes its rows into each account's own files, also for accounts that are not signed in, then overwrites and deletes it. That includes a phone on which an earlier build was used again after the move: what was typed there joins the queue, and whoever signed in there is signed in. Flash storage may still hold old blocks of the file that SQLite cannot reach.
- **The exception to "titles and amounts only in encrypted storage"** (acceptance point P27): rows can stay in that plain file in two cases. An account whose key cannot be read keeps its rows there until the key can be read or the person signs out of it, for deleting the only copy of an unsent change is worse. And a file that cannot be deleted is emptied instead, and tried again at each start; if it cannot be emptied either, its rows stay in plain text until one of the two works.
- **The app switcher's picture** (`apps/mobile/modules/app-cover`, `apps/mobile/src/protection/useAppCover.ts`). The system keeps a picture of the app outside its encrypted store. While the account is protected, iOS gets a plain window to picture instead, put up when the app has entered the background, and Android 13 and up is told to keep none. Android 12 and below reads a flag the app sets as it leaves the front, which some versions may read too late. Limits: whoever holds the unlocked phone still sees the live screen in the switcher before the app has left the front, and a screenshot the person takes is theirs.
- **One person's changes never leave with another person's token** (`apps/mobile/src/auth/account-api.ts`). The token is kept per server, not per account, so before an account's client uses one it must be proved to be that account's: by what the session wrote down with the server's profile (a hash of the token), or by asking the server.
- Revoking a lost device's own wrap (`ak-device`) is part of device approval and is not built. It would not reach keys the phone already holds.
- A thief who has the unlocked phone has what the app has.

### 4.5 Malicious shared-project member

- Sees everything shared in the project, by design. The server does not hide it from them and neither can the app.
- Cannot see another member's sealed personal data. A protected person's category rows and their links from shared costs are not on the server, so every shared, guest and public view and every export shows no category for them (`src/server/services/protection/shared-category-hidden.pg.test.ts`). What stays is what others had before: a name or an id their app loaded earlier can still be in its cache, and in exports and backups made then. The shared history names a category or an envelope by id only. API v1 gives a reader their own ids and no one else's (`src/server/services/shared-expenses/audit-links.ts`), the category of a share and the envelope of a forgive are not written to it for anyone, and turning protection on takes the person's ids out of the entries already stored (`src/server/services/protection/audit-ids.ts`).
- Cannot make a protected person's device trust a wrong key if the fingerprint phrase is compared (section 5.8).
- As a trusted contact: the contact must have Advanced protection on, or their private key would be server-recoverable and so would the user's data (spike section 4.7). Nothing enforces this yet. The contact can request access only after the waiting period the user chose, but a malicious server that colludes with the contact could skip the wait (spike section 4.7). Say this to users.
- People without accounts (shadow people, guests) have no keys, so what they see stays server-readable.

### 4.6 Network attacker

- TLS and HSTS protect the transport. A network attacker who breaks TLS sees ciphertext and metadata for protected accounts, and everything for default accounts.
- Push services (APNs, FCM, UnifiedPush) and the mail provider see what push and email carry (section 8).
- Prelogin (`POST /api/v1/auth/prelogin`) says how an account signs in. `argon2id`, with the real salt and strength, for an account with a key set and for one whose stored password was derived on the device; `argon2id` with a made-up salt (a keyed hash of the address, the same each time) for an address with no account; `old`, with no values, for an account that still signs in with the typed password. So it no longer tells anyone who asks that an account has Advanced protection keys. `old` does say that an account exists and has not moved; sign-up and email change already say an address is taken. It is limited per IP (an IPv6 /64 counts as one) and loosely per email (keyed by a hash of the address, never the address).

## 5. Key hierarchy as built

All of this is in `packages/crypto/src/keys.ts` and `primitives.ts`. Nothing there stores, sends or logs a key. Errors are `CryptoError` with one of two fixed messages (`errors.ts`).

### 5.1 Primitives

| Job | Primitive | Notes |
|---|---|---|
| Data | XChaCha20-Poly1305-IETF, 24-byte random nonce | `aeadEncrypt` takes the caller's nonce, so never reusing one is a rule, not enforced. Only `sealRecord` and `wrapKey` draw a random nonce, and the nonce-taking variants (for vectors) are left out of the package index |
| Password to key | Argon2id v1.3 (`crypto_pwhash`) | libsodium fixes parallelism at 1 |
| Subkeys | `crypto_kdf_derive_from_key` (keyed BLAKE2b) | 8-character ASCII context, id below 2^31 |
| Public-key wrap | X25519 sealed box (`crypto_box_seal`) | Anonymous sender |
| Blind index, binding | BLAKE2b, optionally keyed | |

libsodium comes from `libsodium-wrappers-sumo` 0.8.4 on web and Node, and `react-native-libsodium` 1.7.0 on mobile (`packages/crypto/package.json`, `apps/mobile/package.json`). Because the native build takes additional data only as a string, every AAD is printable ASCII and ids are limited to `[A-Za-z0-9_-]{1,64}`. The native build also lacks `crypto_kx`, `crypto_scalarmult` and `memzero`, so `wipe` is a best-effort `fill(0)` that JavaScript does not guarantee reaches every copy.

### 5.2 Password key

1. The password is normalized with NFKC and encoded as UTF-8 by hand, so every runtime gives the same bytes. An empty password is refused.
2. The salt is 16 bytes. Argon2id runs with the salt and the parameters to give the master key (MK, 32 bytes, never stored).
3. Parameters: 64 MiB and 3 passes, and nothing else. `deriveMasterKey` checks them against the list of accepted strengths before doing any work, because they come from the server (`ARGON2_DEFAULT`, `ARGON2_ACCEPTED`, `checkArgon2Params`).

What this does and does not buy:

- A hostile server cannot make a phone allocate or spin without bound, and cannot pick weaker parameters.
- A hostile server still gets a derived value to guess against. Each guess costs it one 64 MiB, 3-pass Argon2id. The password strength is then the only defense. The same holds for anyone who steals the database: the stored password-wrapped account key and the server's hash of the auth key are both offline guessing targets with the stored parameters.
- The strength is not yet proven on target devices. The device benchmark (F4) has not run, so the default is an estimate (spike section 4.3).

### 5.3 Subkeys and contexts

| Source | Context | Id | Result |
|---|---|---|---|
| MK | `rs.mk.v1` | 1 | auth key, sent to better-auth as the password |
| MK | `rs.mk.v1` | 2 | password wrapping key |
| Recovery key | `rs.rk.v1` | 1 | recovery wrapping key |
| Recovery key | `rs.rk.v1` | 2 | recovery auth key, the proof that the person holds the recovery key (`recoverySubkeys`, `keys.ts`) |
| Account key | `rs.ak.v1` | 1 | the key that names frozen values (`frozenValueIdKey`, `frozen-values.ts`); the id is never reused. Derived from AK, so a future AK rotation must re-key the frozen value ids or carry the old id key, or every sealed value reads missing and is valued again at today's rate |
| Account key | `rs.ak.v1` | 2 | the key that names month closes, their acknowledgements and the plan funding records (`monthCloseIdKey`, `month-close.ts`). One key for the family, and each id kind leads its length-prefixed input with its own label (`close`, `ack`, `plan-fund`), so no id of one kind equals one of another. Derived from AK, so a future AK rotation must re-key these ids or carry the old id key, or every sealed close reads missing and the device closes the months again from today's rules |

The recovery auth key is sent by the client at enable and at recovery. The server keeps only its SHA-256 and compares it in constant time (enable stores it, K1-7; the recovery routes compare it, K3-2), so a stolen database holds no value that opens the recovery wrap; the proof has 256 bits, so no slow hash is needed. The server cannot check a recovery key itself: the proof only shows that the caller knows it.

The auth key and the wrapping key are independent outputs of one keyed hash, so the server learning the auth key (it receives it at every sign-in) does not give it the wrapping key. The server stores only the SHA-256 of the auth key (`src/server/services/auth/credential.ts`, the one owner of the stored forms): the key has the full 256 bits, so a slow hash would add nothing. Rows written before that form are scrypt hashes and still work. The auth key travels as base64url of its 32 bytes (`packages/crypto/src/sign-in-secret.ts`); prelogin (K1-1), the enable route (K1-2) and the web and mobile derivation (K1-3, K1-4, one shared flow in `packages/crypto/src/client/` with a thin adapter on each platform) are built behind `ADVANCED_PROTECTION_ENABLED`.

### 5.4 Account key and collection keys

- **Account key (AK):** 32 random bytes. Wrapped separately by the password wrapping key, the recovery wrapping key, and (sealed boxes) each device and each trusted contact.
- **Account key pair:** an X25519 key pair. The private key is wrapped by AK. `keyPairMatches` seals a random probe to the public key and opens it with the private key, to catch a server that swapped the stored public key after the private key is unwrapped.
- **Collection key:** 32 random bytes plus a random 16-byte key id, one per collection and key version (`generateCollectionKey`). Wrapped by AK. Personal data uses one collection. A project key is later work.
- There are no per-record keys.

### 5.5 Wraps and role-bound AAD

Symmetric wrap (raw bytes, callers encode with base64url):

```
01 01 | nonce (24) | XChaCha20-Poly1305(wrapping key, plaintext = the 32-byte key)
AAD   "rs.wrap.v1|0101|<role>|<id>"
```

Roles: `ak-password`, `ak-recovery`, `collection-key`, `private-key`. The id names which key it is: the user id for AK and the private key, the key id in hex for a collection key.

Public-key wrap:

```
01 02 | sealed box(plaintext = 32-byte key | BLAKE2b-16 of the AAD text)
AAD   "rs.wrap.v1|0102|<role>|<id>"
```

Roles: `ak-device`, `ak-contact`. The id is the device or contact id. The AAD text is hashed into the plaintext because a sealed box has no associated data of its own.

Effect: the server can store, withhold and replay wraps, but a genuine wrap cannot be presented as a different role or id. Unwrap checks the version and algorithm bytes (`invalid_input` if unknown), the exact length, and then the tag (`decrypt_failed`). A failure never says which part failed.

### 5.6 Public-key wraps do not authenticate the account key

A sealed box has no sender. Anyone who has a device's or contact's public key, the server included, can seal any 32 bytes for that role and id, and the BLAKE2b binding inside is computable by the same party. A server can therefore build a substitute account key, wrap its own private key and collection keys under it, and seal that account key to the device. The device has no cryptographic way to tell the keyset from its own.

A consequence (our reading, not in the code comments): a device that accepts the substitute would write new records under keys the server holds. Existing records would fail to open, which a client could notice but no code defines a response to.

This is an open requirement (section 11, item 1). The code comment in `keys.ts` and the spike require one of two fixes before device approval or trusted-contact recovery ships: the device pins a commitment to AK when it is approved (for example BLAKE2b of AK in secure storage, checked on every unwrap), or the approving device authenticates the wrap with `crypto_box` using its static key pair, checked against a fingerprint the user confirmed. Password and recovery-key unlock are not affected, because the server does not know those wrapping keys.

### 5.7 Recovery key

- 32 random bytes plus a 4-bit version (1) make 260 bits. They are written as 52 symbols of the Crockford base32 alphabet `0123456789ABCDEFGHJKMNPQRSTVWXYZ`, most significant bit first, followed by two check symbols: 54 symbols in nine groups of six joined by `-`.
- The check symbols are over GF(32) with polynomial x^5 + x^2 + 1. Check 1 is the sum of the data symbols. Check 2 is the sum of a^i times data symbol i. Every single wrong symbol and every swap of two adjacent different symbols is caught. A random multi-symbol error passes both checks with probability about 1 in 1,024. The checks guard against typing mistakes, not attackers, and they add no strength to the key.
- Input is read case-insensitively, ignoring spaces and `-`, with O read as 0 and I and L as 1. A wrong length, a stray character, a failed check or a version other than 1 is `invalid_input`.
- The recovery key is the whole account in one string. Anyone who has it and the server's recovery wrap (the server has the wrap) can open everything. Unlocking with it requires setting a new password (spike section 4.7).
- The spike section 4.7 text says 13 groups of 4. The code and the 2026-11-08 requirement say 9 groups of 6 with two checks. The owner has not yet confirmed (section 11, item 2).

### 5.8 Fingerprint phrase

`fingerprintPhrase` takes one or more public keys in an order both sides agree on and returns six proquint words (Wilkerson 2009), which are the first 12 bytes of BLAKE2b with a 16-byte output over `rs.fp.v1` followed by the keys. That is 96 bits. Two people compare it aloud to confirm they hold the same public key (trusted contact) or the same pair of keys (device approval).

Open design question (our analysis, not in the spike):

- **One key fixed** (trusted contact: the user compares the phrase of the contact's real key). To pass a substitute key the attacker needs a second preimage, about 2^96 work.
- **Both keys of a pair controlled by the relaying party** (device approval, where the server relays both public keys). The two sides see different hashes, so the attacker needs only a collision between two lists it grinds itself, about 2^48 work. Keys are cheap to grind, so this is feasible for a well-resourced attacker, not for a casual one. Only the party that relays both keys, in practice the server, can do it. The work is online: the new device's ephemeral key is fresh for each session, so the grinding has to finish inside the approval window.
- **Length is not the right fix.** 128-bit second-preimage resistance would need 8 proquint words, and 128-bit collision resistance 16, which no one will read aloud.
- **Ordering is.** Commit to one key before the other exists, as Bluetooth Secure Simple Pairing and ZRTP do: the new device's code, typed into the existing device, commits to the new device's ephemeral key before any phrase is shown. The attacker then has to find a second preimage against a fixed commitment instead of a free collision. This is a protocol step, not a primitive, and it is not built (section 11, item 7).

## 6. Record format

`packages/crypto/src/format.ts`. One record, one encrypted payload.

```
byte 0        format version (1)
byte 1        algorithm (1 = XChaCha20-Poly1305-IETF)
bytes 2..17   key id (16 bytes, names the collection key version)
bytes 18..41  nonce (24 random bytes)
bytes 42..    ciphertext, then the 16-byte tag
plaintext     schema version (u16 big endian) | canonical JSON | padding
AAD           "rs.v1|<bytes 0..17 as 36 hex characters>|userId|collectionId|entity|recordId|version"
```

- **The header is authenticated.** Its first 18 bytes are in the AAD, so a rewritten key id, version or algorithm fails to open. An unknown version or algorithm is refused as `invalid_input` before any decryption, so a client can tell the user to update.
- **The record is bound to its place.** Moving a sealed record to another user, collection, entity, id or version fails the tag check. Ids are limited to `[A-Za-z0-9_-]{1,64}`, the entity to 0 to 65535, so `|` cannot appear inside a field and two different inputs never give the same AAD.
- **Padding** hides length: ISO/IEC 7816-4 style (`0x80`, then zeros) up to the next multiple of 64 bytes, always at least the one marker byte. Length is hidden only within a 64-byte bucket. Canonical JSON writes every character above `0x7e` as a `\u` escape, so any such character grows (an e with an acute accent becomes a 6-byte escape, and a character outside the Basic Multilingual Plane 12 bytes). Bucket size therefore leaks a little about which characters a record holds, not only its length. The ceiling is 1 MiB of plaintext.
- **Canonical JSON** is deterministic and pure ASCII (keys sorted, no spaces) so every platform produces the same bytes without a UTF-8 codec, and the golden vectors can pin them. Non-finite numbers, holes in arrays, class instances and nesting beyond 32 levels are refused.
- **Failure is uniform.** A wrong key, a key id that names no key, a wrong place, changed bytes, bad padding and non-ASCII plaintext all return `decrypt_failed`.
- **What the format does not do.** The server can still store, withhold and delete records. Rolling a record back to an older version of itself opens fine (it carries its own older version in the AAD), so it has to be caught by a per-record high-water mark kept on the device. The phone keeps that mark (`packages/device-sync`), and the head record of a vault carries a checksum of every record and its version, so a record the server holds back is noticed once the phone is given a head that counts it. A server that hides the newest upload together with its head is not noticed: the phone only stays behind. A whole older vault with its own older head looks like a restored server: the phone takes its rows, and lists everything it had that the vault lacks, for the person to keep or discard. One case is not listed: when the restore lost a delete, and another phone had sent that row but never got the answer, that phone sends it again. The row is back in plain sight with the right balance, and deleting it again works. A record that no longer opens (a damaged disk, or a server that meddles) is written again by a phone that has a good copy of it. When no phone at hand has one, the person can give it up; the sealed deletion that writes says so, and a phone that wakes later with a good copy puts it back. Until the newest version is back, no phone makes the receipt that lets the others drop their rows when protection is turned off. That receipt also says, sealed under a secret of the protection period and in a text of fixed length, how many uploads of each phone the one that turned it off knew of. A phone that knows of one more keeps its rows, so a restored or forked vault cannot make it drop what the server lost. A server can still make a phone show an older copy this way, by damaging the newest version while the phone that has it sleeps, but not have the newer one dropped unseen.

## 7. Server field crypto for default users (D1)

The helper merged at `038d4709`. Since then the rest of D11 is built: data keys and the instance key, a Prisma extension that opens sealed cells on read and seals on write, the master key canary, the epoch and the rollback floor, and the `DATA_KEYS_WRITE` flag, off by default. There is no backfill yet (D12). Operator steps are in `docs/encryption-at-rest.md`; section 7.1 says what this does and does not protect.

- **Cipher:** AES-256-GCM through `node:crypto`, 12-byte random nonce from the operating system for every call, never derived and never supplied by a caller. NIST SP 800-38D limits random 96-bit nonces to about 2^32 encryptions per key, so the design uses per-user data keys (D2) and one instance key. A single key over every field of the database would approach that bound far sooner.
- **Wire form:** `"\u0001k1:"` followed by base64 of `key id (u32 big endian) | nonce (12) | ciphertext | tag (16)`. The colon ends the version number so a later `k10:` cannot be read as `k1:`. A value that starts with U+0001 is ciphertext. An unknown version is an error, never plaintext.
- **AAD:** `"rs.k1"`, the key id (u32), then table, column and row id, each as a 4-byte length and UTF-8. Moving a ciphertext to another table, column or row, or relabeling its key id, fails the tag check. Every copy of an encrypted value between rows (recurring template to expense, import queue to expense, duplicate) must therefore be decrypted and encrypted again. Tables with composite keys need a defined row id.
- **Key ids and the keyring:** a keyring holds keys by id. The first entry is current and seals, the others only open. Keys are held as `KeyObject`s in private state, so logging a keyring shows no bytes.
- **Master key:** `DATA_MASTER_KEY` or the file `DATA_MASTER_KEY_FILE` names (a Docker or Kubernetes secret). Entries are `<id>:<64 hex>` separated by commas or whitespace, or a single bare key that is id 1. A key that is set but malformed, unreadable, all zero, repeated, or set both ways stops the server at start (`assertMasterKeyConfig`, called from `src/instrumentation.ts`). With neither set the key is absent and nothing is encrypted. Rotation: put the new key first with the next id, keep the old one, run the rewrap job (D12), then drop the old entry. The master key is meant to wrap per-user data keys (D2), and it is held outside the database.
- **Mixed mode:** `readField` returns plaintext as it is and decrypts ciphertext, so the database can hold both forms until the D12 backfill finishes. During that window anyone with database write access can substitute plaintext for a row and the reader accepts it. A plaintext value that starts with U+0001 would be read as ciphertext and fail. `userText()` now rejects control characters other than tab, line feed and carriage return, and lone surrogates (`packages/api-contract/src/common/user-text.ts`), and `Category.name` goes through it. Many contract fields are declared through `userText` (expense title in the contract, account and envelope names, income rule names and match text, fix requests). What still accepts any string are the tRPC routers (for example `src/server/api/routers/expense.ts:23`, `import-queue.ts:20`) and the other write paths (shared transaction description, people, recurring, settlement, guest, imports, the sidecar).
- **Crypto-shredding (D3):** deleting an account destroys its data keys in the deletion transaction, twice over: a trigger on `"user"` removes them when the row goes, and `anonymizeAndDeleteUser` (`src/server/services/user-deletion.service.ts`) calls `destroyDataKeysIfStored` right after the user delete, in the same transaction. Every delete of a user row goes through that function: the self-service delete (web and `/api/v1/me/deletion`) and the admin delete (web and `/api/v1/admin`). A failed deletion rolls both back. The explicit call runs after the user delete so that a concurrent first-key insert cannot leave a key behind: it either committed first and the call sees it, or it waits on the user row and then fails. A missing keystore (a main dump restored with no keystore dump) destroys nothing and does not stop the deletion; the server logs a warning without a user id. What it gives: text that was sealed with the key can never be read again. What it does not give: it destroys nothing for rows that are still plaintext, and rows written before the flag was turned on stay plaintext until they are edited or D12 runs the backfill. Older keystore backups keep the key until `BACKUP_RETENTION_DAYS` removes them, and a failed dump prunes nothing. Main dumps exclude the keystore, so they keep ciphertext but no keys. Anyone holding an older keystore backup, `DATA_MASTER_KEY` and a matching main backup can still read the ciphertext. Say it that way to users: never "your data is cryptographically erased" before D12 and the backup window have both passed.
- **Errors** carry a stable code and a fixed message, never a key, a key id, a plaintext or a ciphertext.

What this does not give: protection against whoever holds the running server and its master key, any protection for amounts, and any tamper detection on rows that are still plaintext.

### 7.1 What D11 protects, and what it does not

Wording: encrypted at rest; the server holds the keys. Not end-to-end. The server opens every cell it needs, so the person or process that holds the running server and the master key reads everything. Operator steps and refusals are in `docs/encryption-at-rest.md`. This is a statement of what the code does, not an audit.

Protects, for text written with `DATA_KEYS_WRITE` on:

- A main database dump without the master key.
- A keystore dump alone: its keys are wrapped by the master key.
- Swapped or copied ciphertext. The AAD binds table, column, row id and key id (`field-crypto.ts`), so moving a value to another cell fails the tag check.
- A deleted person's user-key text, once their key is destroyed and every keystore backup that holds it has aged out (D3). Backups age out after `BACKUP_RETENTION_DAYS` (default 30). The pre-flag backup pair is deleted 30 days after the flag is turned on, so that window is real only after that. Instance-key text (below) is not shredded this way.

Does not protect:

1. **The operator, or anyone who holds the running process or the master key.** The key sits in the environment, in `docker inspect` output, or in a mounted file. A stolen host disk opens everything unless the master key is kept off that disk: a `.env` file or a `DATA_MASTER_KEY_FILE` beside the data does not count. A main dump, a keystore dump and the master key together open everything.
2. **Amounts, dates, structure, ids, who shares with whom, counts and timing.** Section 8 stays true.
3. **Instance-class text survives a person's shred.** Shared expenses, project names, display names, error reports, webhook URLs, guest email, receipt links and audit text use the instance key. User-class text (own expenses, categories, ghost contacts, import text) does not survive it.
4. **`emailHash`.** One instance key hashes every ghost and guest address. A dump without any key shows which ghosts, whoever added them, share an address, and which guest rows share one. The two tables use different labels, so the tables are not linked to each other. With the instance key, a candidate address can be tested. The hash is not removed with a deleted account. The per-user category name index (D9) differs: it is keyed per person. D12 must keep the oldest (lowest id) instance key or re-hash (`blind-index.ts` signs with the lowest key id).
5. **Old plaintext rows until D12.** Mixed mode accepts substituted plaintext, and a shred destroys nothing for unsealed rows (section 11, item 5). Old notices, audit entries, JSON bodies, error reports, webhook URLs and imports are in the same state. User keys already exist before the flag is turned on and do not rotate before D12.
6. **Keystore loss and master key loss.** Losing the keystore is crypto-shred of what it held: `keystore_lost` is refused and never re-made. Losing the master key is the same for everything.
7. **More than one app process.** Another process can keep a user key for up to 5 minutes after a shred and can re-cache it in the commit window, can cache "epoch not set" for 30 seconds and "no ring" for 30 seconds, so a hash may be missed until the next start fills it. The floor and key checks run only at start. Self-hosted installs run one process, and there is no timed second fill.
8. **The rollback floor.** An older build cannot check a marker it does not know, so after the epoch is set an image older than the first floor build must never be deployed.
9. **Search, suggestions and duplicate checks** read text inside the app, so the process holds plaintext while serving.
10. **Case folding of plaintext addresses.** Before the epoch, ghost email lookup relies on Postgres folding A to Z, and a `tr_TR` collation misses a dotted capital I. The hash path is exact. The hash assumes ASCII addresses; a path that accepts non-ASCII addresses must change the hash label and refill.
11. **A person whose key is unavailable, while the flag is on.** Their sealed cells fail with `encrypted_text_unavailable` and every API v1 write by them fails, because the idempotency record is sealed with their key. With the flag off that write failure does not apply.

Admin pages that show identity but not titles are an authorization rule (section 4.1), not encryption, and are not listed above.

## 8. What the server still sees

**Advanced accounts** (spike section 2.4, and what the record format leaves in the clear):

- That the account is protected, its email, name, avatar, time zone, locale, 2FA state, sessions, devices and IP addresses.
- For each sealed record: id, owner, collection, entity type, version, change sequence, key id, created, updated and deleted times, and the padded size (section 6).
- How many records of each type exist and when each was written or changed. That reveals activity patterns without content.
- For frozen values (sealed values of own expense rows, entity 2 in `vault-entities.ts`): only foreign-currency rows get one, so the server learns, by the timing of the new record against the expense write, which expenses are in a foreign currency, how many rows are foreign, and when an edit changed the amount, date or rate type (a new id appears; an edit of only the title adds none). It also sees when a value returns to an earlier one (no new id after an undo) and how many foreign rows a rate-type change touches. The record id is a keyed hash of the book id and the value's key (expense id, amount, currency, date, rate type) that the server cannot recompute, so it does not see amounts, which foreign currency, or titles. Accepted for this record type (the sealed frozen values plan, decision 3).
- For month closes (entities 3 and 4 and the plan funding rows of entity 5, in `vault-entities.ts`): the server learns that a month closed and when, how many times its numbers were revised (each revision is a new version of the close record), when a person acknowledged a close (the ack record's write time), how many plan funding rows a month got (rows of one batch arrive together, one per funded envelope) and each record's padded size. It does not see amounts, envelope names or which envelope a funding row is for: the ids are keyed hashes of the book id, the month and the envelope id that the server cannot recompute, and the numbers are in the sealed payload. A close is judged by the device from sealed change times and settled rows, so the server can force or suppress a revision, and the Needs you item that comes with it, by withholding or delaying records (a pull that omits a changed row closes the month without it; a late arrival then revises it). It cannot make a close hold a number other than the one the device sealed: a close or ack record opens only under its own id, book and month (`readMonthClose`, `close-sealed.ts`), and a record that does not is treated as missing. Accepted for these record types (the device month close plan, decisions 2, 5 and 7).
- Everything shared: amounts, titles, shares, notes, project names, who is in which project and who shares with whom. Balances between people. A protected account keeps using the people, project, payment and shared expense routes (`V1_ALLOWED`), so the server also sees each of those writes as it happens. What it does not get is the person's own category or envelope for a shared cost, or how a project counts in their budget and reports: the write is refused, and the link is a sealed record of its own (`packages/api-contract/src/protection/shared-links.ts`). The number of such records, and when one changes, is visible like for any sealed record. Letting a balance go is a payment row both people see, so the server takes it (`POST /budget/forgive`) without its envelope, and of all budget undo tokens it accepts only that one's.
- When the phone pulls its shared rows (`GET /sync/shared-rows`, app sessions only). The route sends only rows the caller is on, their projects and the people those rows name, never a contact detail, a guest link, or anyone's category or envelope (`shared-rows.ts`). Previews and write results of a protected account carry figures that read shared rows only (`shared` in the figure's definition, picked in `forUser`, `src/server/services/preview/index.ts`).
- Which exchange rates the device downloads (mitigated by fetching the whole daily table).
- Wrapped keys, public keys, key ids, the number of devices and contacts, and Argon2id parameters and the salt.
- That a recovery or device-approval request happened, and when.

**Default accounts:** everything above, plus all personal amounts, dates and structure. Text fields written with `DATA_KEYS_WRITE` on are ciphertext at rest, which the server decrypts for any caller with a valid token (the API, webhooks and integrations work as today).

**Notifications, push, email and webhooks:**

- Push text is made in one place from a kind, ids and an amount. It carries no title, note or name (`src/server/services/push/message.ts`; strings in `packages/i18n/messages/en/push.json`). Push services see the device token, timing, kind, and the amount when the kind has one.
- In-app notices and the emails made from them name the other person by display name and may carry an amount (`packages/i18n/messages/en/notificationText.json`, `resolveParticipantName` in `src/server/services/notifications.ts`). Their body never carries a title. They exist only for shared events.
- Event and webhook payloads keep ids, types and `Money` only: a walker drops every string unless its key says id and it has the shape of one (`src/server/services/events/data.ts`).
- For protected personal events the plan is ids and kind only, with `vault.changed` and a sequence number for sync (spike section 3). Not built.

## 9. The web limitation

Whoever serves the web app can change it to capture the password or keys. A compromised server, or a malicious operator, can do this without any cryptographic break. Bitwarden and Proton have the same limit. What is in place and what is planned:

- Built: the web makes no protection keys. Settings says to turn protection on in the phone app, and no web code calls the enable route (`src/lib/protection/route-clients.test.ts` holds it). The app offers the step only in the phone app, and the route itself refuses a web session, also one of a page loaded before (scope `account:keys`, `src/server/api/v1/scopes.ts`). That does not stop a hostile page: the server knows the phone app by a header (`isMobileAppRequest`) that such a page can send when it signs in, and its session then counts as the app's. What holds against it is the phone's own record: a phone turns protection on only with a key set it made itself (section 4, A key set the phone did not make).
- Still open on the web, for an account that has keys: signing in, changing the password, recovery, and making a new recovery key. The page gets the password in all of them, which opens the account key, and in the last two the recovery key as well. Whoever does not trust the server does these in the phone app.
- Built: a per-request nonce script policy with `strict-dynamic`, `object-src 'none'`, `frame-ancestors 'none'`, `base-uri 'self'` and `form-action 'self'` (`src/lib/csp.ts`). Styles still allow `unsafe-inline`.
- Built, not enforcing: Trusted Types is a report-only policy. The spike lists it as part of the page policy and it must be enforced before protection ships (`csp.ts`). So today a string of an attacker's choosing that reaches an HTML or script sink is reported and still runs as far as the script policy lets it. A pass over every screen, on the dev server and on a production build, found what still blocks enforcement, two of them inside dependencies:
  - Turbopack's runtime, and React DOM on client navigation, load every later chunk by setting `script.src` to a plain string, with no Trusted Types policy (Next 16.4; its `nextjs#bundler` policy exists for webpack only, and `next build --webpack` loses the translations). Enforced, pages would not load their code.
  - Radix Select and ScrollArea write their `<style>` with `dangerouslySetInnerHTML`. Enforced, opening a select or the category sheet would throw.
  - The dev server alone: React's development build uses `eval` to rebuild server stacks.
  - Builds with the device engine's dev flag alone: `src/lib/device-engine/client.ts` starts its worker from a plain address. Any worker for keys (below) needs a policy of its own for that address first.
  The ways out are a new release of those two, replacing the Radix components, or a `default` policy that accepts only our own chunk URLs and those fixed style texts. The last one is an owner decision: it is narrow, but it is a `default` policy. The browser tests fail on any violation other than the first three (`e2e/fixtures/trusted-types.ts`, `e2e/helpers/trusted-types-known.ts`).
- Planned: keys and plaintext live in a Web Worker, never in page globals; the web does not remember the key by default and locks after inactivity (L5, not built).
- libsodium keys on the web sit in WebAssembly memory, not as non-extractable `CryptoKey`s. That matters only once script runs in the page, which already defeats web end-to-end encryption.
- The phone app opens some of the server's own pages in the in-app browser (`apps/mobile/src/features/settings/webPages.ts`), and what is typed there is typed on the web. A password can be typed on: `/signup` (Create an account on the sign-in screen, `app/sign-in.tsx`), `/auth/forgot-password` (Reset password, when nothing else works, `ForgotPasswordScreen.tsx`), `/settings#security` (two-factor in Security, `SecuritySection.tsx`) and `/settings` (Change email in Profile, `ProfileSection.tsx`); the last two ask for a sign-in first. The reading pages it opens (`/privacy`, `/terms`, `/docs`, `/releases`) ask for none. So "the app never sends a typed password" is about the app's own screens. The sign-in screen hides Create an account while it says that an account has not moved. A server cannot open a page by itself: better-auth's client opens the page that `redirect` and `url` in a sign-in answer name, so the app takes both out of every answer first (`apps/mobile/src/auth/auth-api.ts`).
- Native apps from signed store builds are stronger, because the code does not change on every visit. Self-hosting removes the hosted operator from the trust chain.

## 10. Recovery paths and their trade-offs

Turning protection on requires at least one. Recommended order in the UI: recovery key first, the others on the same screen (spike section 4.7). Nothing here is built beyond the primitives in section 5.

| Path | How | Trade-off |
|---|---|---|
| Recovery key | 54-character text, saved or printed, confirmed by typing groups back. Unlock needs a new password | A bearer secret for the whole account. If it is lost with the password, the data is gone. If it leaks, so does the data |
| Second device | Each device has an X25519 key pair. The server stores AK sealed to each public key. A signed-in device can also set a new password after a fresh 2FA check and an email confirmation | Needs a second device. **Not safe until the AK-substitution requirement is closed** (section 5.6). The email and 2FA step trusts the server to enforce it for a device that is still signed in |
| New-device approval | A new device shows a code, an existing device seals AK to its ephemeral key, both show the same phrase | Needs the other device online. The pairing phrase needs a commitment step (section 5.8). `crypto_kx` is not available in the native build, so the handshake in the spike needs redesign |
| Trusted contact | The user's app seals AK to the contact's public key after both see the phrase. The server releases it only after the waiting period (1, 3, 7 or 14 days) without a refusal, with email and push at each step | The contact must have Advanced protection on. A server colluding with the contact can skip the wait. **Not safe until section 5.6 is closed** |
| Reset account | Deletes sealed data and keys, keeps the account, shared data and identity | Loses personal data. The only thing an email password reset does for a protected account |
| Turn off while unlocked | Client decrypts and posts plain rows through the normal services, then deletes the sealed records | Data becomes recoverable by the server again. Backups hold ciphertext only for the sealed period |

**Reset links (K3-0).** The email reset, the admin's link and, later, recovery share one token service (`src/server/services/auth/reset-tokens.ts`). The table holds the SHA-256 of a link's token, so a stolen database or backup opens no link; the raw token lives only in the email or on the admin's screen. A link belongs to a user id, so an address change moves nothing to whoever takes the old address, and an address change deletes the user's links. A link works once (one conditional delete) and lives an hour. A new request keeps the earlier live links (at most 3 per origin), so a stranger who knows an address cannot cancel a reset in progress, and each address may ask 3 times an hour (counted for unknown addresses too, answered alike). A link made by an admin has origin `admin`: it resets a password like any other, but recovery with the recovery key refuses it. The migration deleted every link that was pending when it ran.

**Phone reset codes (K3-5a).** A phone has no link to open, so the same service makes a code: 8 Crockford characters (40 bits), mailed on `POST /auth/password-reset` and good for 15 minutes. It is a row of the same table with origin `code`, stored as a keyed hash of its own row id, the user id and the code (`keyed-hash.ts`, purpose `resetCode`), so a stolen database cannot be checked against all 2^40 codes without the server secret. Typing it (`POST /auth/password-reset/code`, address plus code) is one try of 5 an hour per user across all live codes; a new code adds none, and an unknown address is counted in an address bucket with the same limit, so the 429 says nothing about whether an account exists. A right code is spent with one conditional delete and swapped for a recovery token with origin `phone` (15 minutes), made in the same transaction. A `phone` token opens the three recovery routes, which still need the recovery key, and never the plain reset: `lookupResetToken` and `spendResetToken` take the allowed origins as a required argument (`PLAIN_RESET_ORIGINS` is email and admin, `RECOVERY_ORIGINS` is email and phone). A code goes only to an account with a key set and a recovery proof, and the request answers the same for every address. Residual risks, stated exactly. A stranger who knows an address can spend its 5 tries and so keep the person from redeeming, for the rest of the hour window. The phone and web requests share one per-address limit (3 an hour, `allowResetRequest`, `resetAddressKey`), so a stranger sending 3 requests stops both the code and the email link from being sent for that window; the web link is therefore no fallback while it lasts. The limits count in fixed windows (`consumeRateLimit`), so the 5 tries an hour can be used twice across a window edge: up to 10 tries in a short span. The guessing math stays: 10 tries against 2^40 codes.

Passkey PRF unlock is a possible later convenience, never the only way in, because a de-Googled Android phone may have no PRF provider.

## 11. Open requirements before ship

From the spike sections added on 2026-11-08, plus things this draft found. An item is closed only when the code and a test exist.

From the F3 review:

1. **Account key substitution through public-key wraps.** Pin a commitment to AK on the device, or authenticate the wrap with the approving device's static key. Must be built with device approval or trusted-contact recovery, whichever comes first. See section 5.6.
2. **Recovery key text.** Owner confirms 9 groups of 6 with two GF(32) check symbols, replacing 13 groups of 4. See section 5.7.

From the D1 review:

3. **Move every write path of an encrypted field to `userText()`** and run a pre-backfill scan that fails if any existing row in those columns starts with U+0001, before D11 backfills or reads through `readField`. Otherwise a stored plaintext starting with U+0001 breaks reads for every member who can see the row. See section 7. The scan has a `--fail` mode (`scripts/scan-control-chars.ts`) and is step 3 of the flag-on runbook in `docs/encryption-at-rest.md`, a one-time gate.
4. **AAD binds table, column and row id, not the user.** Update spike section 4.5 and D11. Every copy of an encrypted value between rows must decrypt and encrypt again, and tables with composite keys need a defined row id. Safe with per-user data keys (D2).
5. **Mixed mode accepts substituted plaintext until D12 finishes.** Anyone with database write access can do it until then. D3 crypto-shredding destroys nothing for rows not yet backfilled: tell users so until D12 finishes (section 7 says how).

Found while writing this draft, not in the 2026-11-08 sections:

6. **Per-record high-water mark and omission.** Built in `packages/device-sync` (section 6). Open: a phone cannot tell that the head it was given is not the newest.
7. **Design device approval with a commitment step** (section 5.8): the new device's code commits to its ephemeral key before the phrase is shown, so a relaying server cannot grind both halves. Design it together with item 1, because the same flow carries the approval that must authenticate or pin the account key.
8. **Trusted Types enforcement** (blocked by Turbopack and Radix) and the worker for keys (section 9).
9. **Device benchmark (F4).** The Argon2id default and floor are estimates until measured (section 5.2).
10. **Plaintext deletion at commit and backup retention wording.** The owner signs off on the exact text and number of days before K11 merges (spike section 5.3 and 9, item 6). Backups hold personal amounts for up to `BACKUP_RETENTION_DAYS` after the commit.
11. **Wiring checks:** auth key hashing and prelogin (K1-1, K1-2), the deny-by-default `protected_account` guard (F5) and the background work gate (F9) are built. F9 closes the server's own jobs: recurring auto-post (income too), the import queue, the AI import route and export builds read the state on the owner connection (`isProtectedNow`) and never read or write a protected account's personal rows. Jobs are refused before the claim and again before each result is stored, and a refusal seals nothing. A payment is shared data, so one a protected payee left unanswered for 7 days is finalized as for anyone; the write measures no personal figure (below). With the device engine flag the phone posts auto-pay recurring expenses on app open and in the Android background: it plans nothing when the server's auto-post is off, when the account has protection keys or they cannot be read, and every planned period carries the template's version and `auto: true`, so a template changed or turned off elsewhere is refused by the server (`recurring_changed`, or not found once it no longer pays automatically) instead of posted. Income templates post from the phone too, as the row only, as the server's sweep posts them. The webhook fan-out makes no delivery for a protected account, and the worker cancels one queued before turn-on without opening its URL or secret. A personal push is never raised, queued or sent for a protected account; pushes about shared things still are, with their amount (`tellsProtected` in `src/server/services/events/feed.ts`). The owner scripts in `scripts/` and `prisma/scripts/` never change or print a protected account's personal data: each file is listed as guarded or as exempt with its reason, and an unlisted one fails (`src/test/owner-scripts-protected.pg.test.ts`). Still open: L9's device-built text for personal pushes; shared recurring for protected accounts, device import and the per-file import opt-in wait for M5, M8 and K9. Turning protection on waits out writes in flight and deletes queued jobs and deliveries (section 4.2).

## 12. Where the spike and the code disagree

The code is what this document describes.

| Spike | Code |
|---|---|
| 4.5 record AAD is `rs.v1 \| userId \| collectionId \| entity \| recordId \| version` | The AAD also includes the header (version, algorithm, key id) as 36 hex characters (`format.ts`, `recordAad`) |
| 4.5 default-user AAD binds the user; wire form `\u0001k1` | AAD binds table, column, row id and key id. Wire form is `\u0001k1:` (`field-crypto.ts`). The 2026-11-08 note already says so; the section 4.5 text is old |
| 4.4 subkey contexts named "auth" and "wrap" | Contexts `rs.mk.v1` (ids 1 and 2) and `rs.rk.v1` (id 1 wrap, id 2 recovery proof), 8 ASCII characters each (`keys.ts`) |
| 4.7 recovery key is 13 groups of 4 | 9 groups of 6, 54 symbols, two GF(32) checks (the 2026-11-08 note already says so; owner has not confirmed) |
| 4.3 floor 46 MiB and 1 pass, default 64 MiB and 3 passes | Only the default is accepted, so a server cannot ask for the floor |
| 4.2 device approval uses `crypto_kx` | The native libsodium build has no `crypto_kx` (`primitives.ts`), so the handshake must use boxes or sealed boxes |
| 4.8 strict nonce CSP and Trusted Types on every page | Nonce CSP is enforced. Trusted Types is report-only (`csp.ts`), for the reasons in section 9 |
| 3 notifications are "generic text from ids, types and amounts" | Push is. In-app and email notices include the other person's display name (`notificationText.json`). Since D11 PR 8.4 the name is put in when the notice is read, and new notices store no names or titles |
| 2.4 "the device keeps a high-water mark per record" | `packages/device-sync/src/held.ts`. The format cannot do it alone (section 6) |
| 4.4 `MK ──kdf "auth"──> auth key` is sent to better-auth | F8 is not built. `src/server/better-auth/config.ts` has no auth-key wiring |
| 4.7 trusted contact "must have Advanced protection on" | No code enforces it, and no flow exists |
| 4.6 and the design (section 8) put the master key check value and the encryption epoch in the `keystore` schema | They are columns of `app_settings` in the main schema (`masterKeyCanary`, `fieldEncryptionSince`, `instanceKeySince`, `sealingFloor`), so a restore of the main dump without the keystore still checks the key and still knows sealing was on. The keys themselves are in `keystore` |

Everything else in spike section 4 that is built (XChaCha20-Poly1305, Argon2id, sealed boxes, 64-byte padding, role-bound wraps, 24-byte nonces, AES-256-GCM with 12-byte nonces, master key from file or environment with key ids) matches.

## 13. Audit and claims

An independent firm reviews the design and the code before any public claim (spike phase 6, W2). The audit package should include this document, `packages/crypto`, the vectors and their generators (`packages/crypto/scripts`), and `src/server/crypto`. The known-answer vectors were produced by implementations other than libsodium (`vectors/primitives.vectors.json`, `keys.vectors.json`), which is what lets them catch a wrong build. Questions to hand the auditor: section 5.2 (hostile parameters), 5.6 (account key substitution), 5.8 (the commitment step for device approval), 6 (rollback and omission), 7 (mixed mode), 9 (web delivery).

Until that report exists, wording stays at what is true today: no user's data is end-to-end encrypted. Text can be encrypted at rest with keys the server holds, when the operator turns `DATA_KEYS_WRITE` on. The public wording is "encrypted at rest; the server holds the keys", never "end-to-end".

## 14. Database access

This section applies to every account, Advanced or not. It describes the database roles and what they do and do not protect, written 2026-11-08 against `4bc4d1d7` (access hardening PRs 1 to 3 and A2 are merged there). It is a statement of what the code does, not an audit.

### 14.1 What row-level security and the grants protect

User-scoped work (`ctx.db`, `userTransaction`) runs in a transaction that sets `app.current_user_id` and switches to the role `retrospend_app` (`src/server/db.ts`). Every row-level security policy targets that role. The grants of `retrospend_app` are the least a user-scoped path needs, table by table and column by column (`prisma/grants/app-role.sql`, the privilege ratchet `src/test/migrations/retrospend-app-privileges.json`). The `SECURITY DEFINER` functions are not executable by PUBLIC, are on an allowlist and pin their `search_path` (`src/test/migrations/definer-functions.json`).

This protects against logic bugs in model calls: a missing `where`, a wrong id passed down, a scoped path that writes a table or column it should not. A bug like that reads or writes nothing it was not meant to.

It does not protect against arbitrary SQL running as `retrospend_app`. That SQL can call `set_config('app.current_user_id', <anyone>, true)` and becomes that user under every policy. A custom setting cannot be made unforgeable. It can also run `RESET ROLE`, which returns to the session user, `retrospend_owner`. That role has `BYPASSRLS` and owns every table, so it reads every row and can change the objects it owns. This holds until A3, a planned second login role for scoped work that cannot switch back. The owner is not a superuser: it cannot run `COPY ... PROGRAM`, read server files, create roles or reach another database.

### 14.2 Raw SQL

- On a user-scoped client, `$queryRaw`, `$executeRaw`, their `Unsafe` and `Typed` forms and the array form of `$transaction` are refused with an error that names `userTransaction` (`src/server/db.ts`, `src/server/__tests__/scoped-raw-refused.pg.test.ts`). Before this, such a call ran as the connection's own role, not `retrospend_app`, so no policy applied.
- Raw SQL as a user goes through `userTransaction`. Raw SQL on shared data uses the global client on purpose.
- A scan fails the build unless every `$queryRawUnsafe` and `$executeRawUnsafe` outside tests is a plain call with a string literal or `Prisma.sql` as its argument (`src/test/rawSqlScan.test.ts`). Anything built from input uses the tagged `$queryRaw` and `$executeRaw`, which parameterize.
- Another scan fails any migration that grants on `ALL TABLES`, `ALL SEQUENCES` or `ALL FUNCTIONS` to `retrospend_app` or PUBLIC (`src/test/migrations/blanket-grants.test.ts`). Two migrations from before the rule are listed by name.

### 14.3 The roles

- **The bootstrap runs as the superuser and touches only the catalogs.** It runs `prisma/bootstrap/owner-role.sql` with `search_path = pg_catalog, pg_temp`: fixed statements on roles, the database and schemas, and `ALTER ... OWNER`. It never reads, writes or calls an object the owner owns or could create. Otherwise the owner could replace a table with a view that calls a function, and the function would run as the superuser.
- **The owner is not a superuser and is checked at every start.** `retrospend_owner` has no `SUPERUSER`, `CREATEDB`, `CREATEROLE` or `REPLICATION`, and is a member of no role except `retrospend_app`, no `pg_*` role in particular. Its attributes and memberships are read from the catalogs on every start (`prisma/bootstrap/owner-verify.sql`). If it or `retrospend_app` holds more than allowed, the start removes the extra rights, logs a warning and stops.
- **Database `CREATE` exists only on a brand-new install.** The owner never holds it. A new, empty database (nothing in any schema that can carry code) is migrated by a one-shot role, `retrospend_migrator_*`, that holds `CREATE` while `prisma migrate deploy` runs. What it made is then reassigned to the owner and the role is dropped, also when a migration fails. An upgrade gives `CREATE` to nobody, so a migration must not need it (`src/test/migrations/database-create.test.ts`). A schema or extension goes into the bootstrap SQL instead.
- **The environment is allowlisted.** The entrypoint starts the app with `env -i` and only the names the app reads, with `DATABASE_URL` replaced by the owner's. The sidecar's wrapper does the same. The superuser's URL and `POSTGRES_PASSWORD` are not in the environment of either process. The files the entrypoint runs belong to root and the app's user cannot write them (`scripts/check-entrypoint-perms.sh`), because a container restart keeps the writable layer.
- **The owner's password** is derived from the superuser's, or comes from `DATABASE_OWNER_PASSWORD`. A superuser URL with no password cannot get a derived secret that is not guessable, so the app warns and keeps connecting as the superuser. That setup has none of the protection in this section.

### 14.4 Residual risks

- **An owner-to-superuser path needs a Postgres bug or a misconfiguration.** The owner has no superuser rights, no database `CREATE`, no role memberships and no way to log in as the superuser. Nothing here claims such a bug does not exist.
- **Superuser DML on owner tables runs code the owner can plant.** The owner owns the tables, so it can add triggers, and can define the functions that triggers, `CHECK` constraints and domains call. A superuser session that writes to those tables runs that code with superuser rights. Today's paths:
  - `scripts/sync-dev-db.sh` pipes `pg_dump --clean` into `psql` as the dev database's user, which is a superuser in the dev container (`docker-compose.dev.yml`).
  - The e2e seed runs `TRUNCATE ... CASCADE` as the superuser (`e2e/fixtures/seed.ts`), on the e2e database only.
  - A `pg_restore` run as the superuser instead of the owner. `docs/self-hosting.md` restores the main and the keystore dump as the owner and needs no superuser step.
  - Any admin `psql` session as `postgres`. Its default `search_path` includes `public`, which the owner controls, so a function or table the owner placed there can shadow a name the session means.
  - pgweb, which is a superuser console (`docker-compose.yml`, off unless the `tools` profile is used).
  `pg_dump` alone is low risk: it reads data and runs no triggers. A restore as the owner removes the exposure.
- **Until A3, arbitrary SQL in the app is owner access.** Anything that runs SQL as `retrospend_app`, by injection or by a code bug that survives the scans, can reach `retrospend_owner` and so every row (section 14.1).
- **A failed first migration on a fresh install needs the database dropped and created again.** A half-built database is no longer empty, so the retry gets no `CREATE`, and an upgrade is not allowed to create schemas. The steps are in `docs/self-hosting.md`. Do this only before the install holds data.
- **A leaked owner password** gives owner access, which is everything inside this one database. A derived password cannot be turned into the superuser's, because the derivation is one-way.

### 14.5 Mitigations and recommendations for operators

- Keep the Postgres and sidecar ports on `127.0.0.1` or unpublished, as the sample compose files do. Do not publish them on all interfaces.
- Leave pgweb off. When it is needed, start it with `--profile tools` and stop it afterwards. Never expose it.
- Give the database user a long password and do not use trust authentication, or set `DATABASE_OWNER_PASSWORD` on the app and the sidecar. Read the start-up log: `Database: connecting as retrospend_owner` is the expected line, and any `WARNING` about the owner role or a password is a reason to stop and look.
- Restore backups as `retrospend_owner`, and run admin sessions as the superuser with schema-qualified names or `SET search_path = pg_catalog`. Do not write to app tables as the superuser.
- Encrypt backups with `BACKUP_AGE_RECIPIENT` and keep the key and `DATA_MASTER_KEY` apart from the backup files.
- Keep the database on a private network, and use TLS if it is on another host.
