# Self-hosting

Run Retrospend on your own hardware with Docker Compose. You get the web app, the API for the mobile apps, scheduled jobs and backups. For running from source instead, see [development.md](development.md).

## Quick start

1. Get the config files:

   ```bash
   cp docker-compose.example.yml docker-compose.yml
   cp .env.example .env
   ```

2. Edit `.env` and set the required variables (table below).

3. Start the services:

   ```bash
   docker compose up -d
   ```

The app is available on port `1997`. Migrations run automatically on startup.

### First run

- The first user to sign up becomes admin. You can restrict further signups to invite-only in the admin panel.
- If using Ollama for AI import, pull the model after first start:
  ```bash
  docker exec local-ollama ollama pull qwen2.5:7b
  ```
- AI import is opt-in per person: each user turns it on in Settings, and until then no file goes to Ollama or OpenRouter. The import screen names the provider and model that will read the file. On upgrade, accounts that used AI import are turned on; anyone who only ever used local reading before March 2026 is off and turns it on once in Settings.
- The `ollama` service is optional. Remove it if you don't use bank statement import, or set `OPENROUTER_API_KEY` to use a cloud model instead. Keep the `sidecar`: it also runs exchange rates and backups.

## Settings

Set these in `.env`. Runtime settings are read at start; nothing is baked into the image.

| Variable | Required | Default | Description |
|---|---|---|---|
| `AUTH_SECRET` | **Yes** | | 32+ char secret: `openssl rand -base64 32` |
| `PUBLIC_URL` | **Yes** | | Your public URL (e.g. `https://app.yourdomain.com`) |
| `POSTGRES_USER` | **Yes** | `postgres` | Database username |
| `POSTGRES_PASSWORD` | **Yes** | | Database password |
| `POSTGRES_DB_NAME` | **Yes** | `retrospend` | Database name |
| `DATABASE_URL` | **Yes** | | Full PostgreSQL connection string |
| `WORKER_API_KEY` | **Yes** | | Shared secret between app, worker, and importer: `openssl rand -base64 32` |
| `SHOW_LANDING_PAGE` | No | `false` | Show public landing page at `/` |
| `DEFAULT_TIME_ZONE` | No | `America/Argentina/Buenos_Aires` | IANA zone for people with no saved zone |
| `ENABLE_LEGAL_PAGES` | No | `true` | Show `/privacy` and `/terms` |
| `RECURRING_AUTO_POST` | No | `true` in the image | Post due recurring expenses set to pay automatically, every 15 minutes. Set `false` to stop it. Phones with the device engine flag read this setting from server info and post nothing while it is off. Recurring income posts the same way, as the row only |
| `SYNC_TOMBSTONE_DAYS` | No | `90` | Days a deletion stays in the sync log for devices that were offline. A device away longer pulls its data again from the start |
| `UNSUBSCRIBE_SECRET` | No | | Secret for signed one-click unsubscribe links in emails |
| `SMTP_HOST` | No | | SMTP server hostname |
| `SMTP_PORT` | No | | SMTP port (e.g. `587`) |
| `SMTP_USER` | No | | SMTP username |
| `SMTP_PASSWORD` | No | | SMTP password |
| `EMAIL_FROM` | No | | Sender address (e.g. `Retrospend <noreply@example.com>`) |
| `OPENROUTER_API_KEY` | No | | Cloud LLM for bank statement import (alternative to Ollama) |
| `OPENROUTER_MODEL` | No | `qwen/qwen-2.5-7b-instruct` | OpenRouter model |
| `LLM_MODEL` | No | `qwen2.5:7b` | Ollama model |
| `BACKUP_CRON` | No | `0 3 * * *` | Backup schedule (cron syntax) |
| `BACKUP_RETENTION_DAYS` | No | `30` | Days to keep backup files |
| `BACKUP_AGE_RECIPIENT` | No | | One or more [age](https://age-encryption.org) public keys (`age1...`, comma-separated). When set, backups are encrypted to them and written as `.dump.age` (see [Encrypted backups](#encrypted-backups)) |
| `TRUSTED_ORIGINS` | No | | Extra allowed CORS/auth origins (comma-separated) |
| `TRUSTED_PROXIES` | No | private addresses and Cloudflare | Which connections are proxies that may say whom a request comes from (see [Client addresses](#client-addresses)) |
| `VAPID_PRIVATE_KEY` | No | | Turns on push to Android phones through UnifiedPush (see [Push notifications](#push-notifications)) |
| `VAPID_PUBLIC_KEY` | No | derived | The matching public key, checked against the private one |
| `VAPID_SUBJECT` | No | `PUBLIC_URL` if https | `mailto:` or `https:` contact sent to push services |
| `PUSH_ENDPOINT_ALLOW_HOSTS` | No | | Hosts (names or IPs, comma-separated) that may receive push although they are on a private network, such as a LAN ntfy server. The admin setting Allow private webhook targets also allows private UnifiedPush endpoints |
| `DATABASE_OWNER_PASSWORD` | No | derived | A secret of your own for the `retrospend_owner` database role, in place of the one derived from `POSTGRES_PASSWORD`. Set the same value on the app and the sidecar, or on neither (see [Database access](#database-access)) |
| `DATA_MASTER_KEY` or `DATA_MASTER_KEY_FILE` | No | | Master key for encryption at rest: 64 hex characters (`openssl rand -hex 32`) or a file path; the server will not start if it is malformed. It wraps every other key, so text sealed under it cannot be read without it and no other copy exists. Keep it in two places, apart from the backup files and off the data disk. Prefer a file on a separate mount over `DATA_MASTER_KEY`, because `docker inspect` shows environment values. Once sealing has been on, the server will not start without it. See [encryption-at-rest.md](encryption-at-rest.md) |
| `DATA_KEYS_WRITE` | No | `false` | `true` seals new and edited text as ciphertext. Needs the master key. Read [encryption-at-rest.md](encryption-at-rest.md) and follow its steps first: once it has been on, the master key may never be removed and the server will not start on an older build. Unset it to stop sealing; sealed text still opens |
| `ADVANCED_PROTECTION_ENABLED` | No | `false` | Turns on the Advanced protection screens and the routes that turn it on and off. It is in development: leave it off. Once an account has turned protection on, keep it on: with it off, that person cannot open their data on a new phone or turn protection off |
| `APNS_KEY_ID`, `APNS_TEAM_ID`, `APNS_BUNDLE_ID` | No | | Apple push (iPhone and iPad); all four APNs settings are needed |
| `APNS_KEY` or `APNS_KEY_FILE` | No | | The APNs auth key (`.p8`) as text (newlines written `\n`) or as a file path |
| `ANDROID_APP_CERT_SHA256` | No | | More SHA-256 fingerprint(s), comma-separated, of Android app signing certificates, besides the release key. Served in `/.well-known/assetlinks.json` for app links and password manager autofill |
| `SECURITY_CONTACT` | No | project's GitHub report form | Where to report a vulnerability, as comma-separated `mailto:` or `https:` links. Served with `PUBLIC_URL` as the canonical address in `/.well-known/security.txt`; set it to your own address |
| `FCM_SERVICE_ACCOUNT` or `FCM_SERVICE_ACCOUNT_FILE` | No | | Firebase service account key (JSON or file path) for Android phones with Google Play services |
| `FCM_PROJECT_ID` | No | from the key | Firebase project, if it differs from the key's |

## Client addresses

The limits on sign-in guesses, sign-ups, resets and invite links count by the sender's address. A sender can write any address into a header, so Retrospend believes a header only from a proxy. Most servers need no setting:

| Your setup | Whose address counts, with no setting |
|---|---|
| nginx, Caddy or Traefik on the same machine, in Docker or on your LAN | The client's, from the last entry the proxy added to `X-Forwarded-For` |
| Cloudflare Tunnel (retrospend.app runs this way) | The client's |
| Cloudflare in front of your proxy or of the open port | The client's, from `CF-Connecting-IP`, which counts only on a request that Cloudflare's own network passed on |
| The app's port open to the internet | The address of the connection. Headers are ignored |
| **A proxy or load balancer with a public address, such as another VPS** | **The proxy's, so everyone behind it counts as one. Set `TRUSTED_PROXIES`.** The log says so once |
| Two proxies in a row | The first proxy's, as before. Set `TRUSTED_PROXIES` to both |
| **The port opened directly with Docker Desktop, rootless Docker, or over IPv6** | **Whatever the sender writes. Set `TRUSTED_PROXIES=none`, or put a proxy in front** (see below) |
| The port opened directly on your home network, no proxy | The device's, and a device there can write another into `X-Forwarded-For`. Set `TRUSTED_PROXIES=none` |

`TRUSTED_PROXIES` replaces the default. It is a comma-separated list of addresses and ranges (`203.0.113.10, 10.0.0.0/8`), and the words `private` (loopback, LAN, Docker and Tailscale ranges) and `cloudflare`. `X-Forwarded-For` is then read from the right, past every address in the list. Set `none` when the port is open and nothing stands in front. The server does not start with an entry it cannot read.

The port of the compose file listens on every interface, so that phones on your home network can open `http://your-server:1997`. Pick the line that is yours:

- **You open the port directly, without a proxy** (phones at home, a VPN such as Tailscale). Set `TRUSTED_PROXIES=none` in `.env`. Docker often hands such a connection to the app from its own gateway, a private address that looks like a proxy, and without the setting anyone who writes a new `X-Forwarded-For` into each request gets past every limit by address and chooses what the audit log shows. Where Docker does that (Docker Desktop, rootless Docker, IPv6), `none` counts everyone as one address, so a busy server there needs a proxy to tell people apart.
- **A proxy or tunnel on the same machine** (nginx, Caddy, `cloudflared`). Leave the setting empty and publish the port to that machine only, with `"127.0.0.1:1997:1997"` under `ports`, so nobody goes around the proxy. A proxy in a container of the same Compose project needs no published port at all.
- **A proxy on another machine.** Keep the port, close it to everyone else in your firewall, and set `TRUSTED_PROXIES` to the proxy's address.

Do not use `none` behind a proxy: everyone would count as one address.

## Mobile apps

The iPhone, iPad and Android apps connect to retrospend.app by default. To use your server, tap **Self-hosted** on the connect screen and enter your `PUBLIC_URL`. The apps use `/api/v1` on the same server, so no extra service is needed. Serve the app over HTTPS: plain HTTP works but the app warns about it.

## Push notifications

Optional. Without any of these settings the server sends no push and the apps check for changes when they open. Each sender below turns on by itself once all of its settings are present; a sender with a missing or unreadable setting stays off and says which setting it did not like in the server log.

A push says what happened and carries ids and an amount. It never carries an expense title, a note or a person's name, so nothing a push service relays can be read from it. Android pushes are also encrypted for the phone (RFC 8291).

- **Android without Google (UnifiedPush).** Install a distributor such as ntfy on the phone, then create a VAPID key pair once and set `VAPID_PRIVATE_KEY` (the command is in `.env.example`). Keep the key: a new one makes every phone register again. The phone gives the server an endpoint on its distributor; the server will not connect to an endpoint on a private network (a phone on your LAN pointing at `192.168.x.x`, `localhost`, a name that resolves to one) unless you list its host in `PUSH_ENDPOINT_ALLOW_HOSTS` or an admin allows private targets for webhooks.
- **iPhone and iPad (APNs).** Create an APNs auth key in your Apple developer account and set `APNS_KEY_ID`, `APNS_TEAM_ID`, `APNS_BUNDLE_ID` and `APNS_KEY`. Builds signed for development use Apple's sandbox without a setting.
- **Android with Google Play services (FCM).** Set `FCM_SERVICE_ACCOUNT` to a Firebase service account key. Phones without Play services use UnifiedPush or check for changes themselves.

What is pushed: a shared expense added or changed on a split you are on, a payment recorded, confirmed, marked not received or waiting for your confirmation, a request to fix an expense, and a recurring expense or income that is due. A notification type you turned off in Settings (in-app) is not pushed either. A person gets at most 60 different pushes an hour.

## Files and volumes

- Uploaded files (avatars, project images) live in the `uploads` volume and finished exports in the `exports` volume. Back up `uploads` alongside your database.
- The importer keeps nothing of a file it read. Older versions wrote two caches (titles, places and categories by merchant, and file layouts) to `data/` or `/app/data` in the sidecar, or to the paths in `ENRICHMENT_CACHE_PATH` and `SCHEMA_CACHE_PATH`. The sidecar deletes them at start, at those paths too, and the two settings do nothing else anymore. Copies you made of the `sidecar_data` volume may still hold them: delete those.
- Use strong, unique values for `AUTH_SECRET` and `WORKER_API_KEY`.
- Put the app behind a reverse proxy or tunnel that terminates HTTPS, and set `PUBLIC_URL` to the public address.

## Database access

Retrospend does not run as the database superuser. The app and the sidecar connect as `retrospend_owner`, a role that owns the tables, can sign in, and is not a superuser: it cannot create roles or databases, and it never holds `CREATE` on the database. Inside it, the app switches to a narrower role, `retrospend_app`, for work done on behalf of a signed-in person. The superuser (`POSTGRES_USER`) is used only while the app container starts, to create these roles and hand the tables over. The app and the sidecar processes never see its password.

Rows of other people are protected by row-level security and by the narrow grants of `retrospend_app`. That guards against mistakes in the app's own queries. It is not a boundary against someone who can run arbitrary SQL, and the owner role can read every row. The details are in the database access section of the [threat model](security/threat-model.md).

### The password

You do not set one. The password of `retrospend_owner` is the hex of HMAC-SHA256 with `POSTGRES_PASSWORD` as the key over the text `retrospend_owner`. Both containers work it out from the `DATABASE_URL` they are given, so nothing else goes in `.env`. It reveals nothing about `POSTGRES_PASSWORD`, and it changes when `POSTGRES_PASSWORD` does: the next start of the app sets it on the role, and the sidecar signs in again when it restarts.

To pick your own instead, set `DATABASE_OWNER_PASSWORD` (printable characters, no spaces). Give the same value to the app and the sidecar, or to neither. If only one has it, the other works out a different password, cannot sign in, and stops after waiting a few minutes with a message that says so. The compose files pass the variable to both services. A value of your own is also how you get the switch when the database user has no password (see below).

### First start and upgrades

On the first start after you update, the app container creates the roles, gives the existing tables, sequences, functions and types to `retrospend_owner` (a few seconds), runs the migrations as that role, applies the grants of `retrospend_app`, and only then starts the app. The sidecar waits for the role to exist, which on the same first start can take a moment, and then connects as it too. You change nothing. Later starts find everything in place and write nothing.

A brand-new install is migrated by a one-shot role that holds `CREATE` on the database for that long and is removed afterwards, even when a migration fails. An upgrade never gives anyone `CREATE`.

If `DATABASE_URL` names a user that is not a superuser (a managed Postgres, or a setup you made by hand), nothing is created or changed and the app connects as that user. Keeping its ownership and grants right is then up to you.

### Shared Postgres clusters

The app and the sidecar end any of their own connections that sit idle inside a transaction for 2 minutes. They cannot do that for other apps: on a Postgres cluster you share, a transaction another app leaves open for a long time can delay sync and the events feed for everyone until it ends.

### Password-less superuser connections

If the superuser has no password (Postgres started with `POSTGRES_HOST_AUTH_METHOD=trust`, or a `DATABASE_URL` without one), a derived password would be guessable. The app logs a warning and keeps connecting as the superuser, with none of the protection above. Give the database user a password, or set `DATABASE_OWNER_PASSWORD` on the app and the sidecar. Do not publish the Postgres port beyond the machine either way: the sample compose file binds it to `127.0.0.1` or leaves it unpublished.

### A first start that fails

If the very first migration of a new install fails (a full disk, an out-of-memory kill), the database is left half built and the next start refuses to retry, because an upgrade is not allowed to create schemas. On an install with no data yet, drop the database and create it empty, then start again. Use your own database name:

```sh
docker compose stop retrospend sidecar
docker exec retrospend-postgres psql -U postgres -d postgres -c 'DROP DATABASE retrospend' -c 'CREATE DATABASE retrospend'
docker compose up -d
```

Never do this on a database that holds your data. Restore a backup instead (below).

### pgweb

The `pgweb` service in `docker-compose.yml` is a web console that signs in as the superuser. Anyone who can open it can read, change and delete everything, and can run code on the database server. It is off unless you ask for it, and it listens on `127.0.0.1` only:

```sh
docker compose --profile tools up -d pgweb
docker compose --profile tools stop pgweb
```

Stop it when you are done. Never put it behind a public address, and never publish its port on another interface. The sample file `docker-compose.example.yml` does not include it.

## Backups

The sidecar service handles scheduled database backups on the schedule set by `BACKUP_CRON` (default: daily at 3 AM UTC). Retention is controlled by `BACKUP_RETENTION_DAYS` (default: 30).

The commands in this section and in [encryption-at-rest.md](encryption-at-rest.md) use the container name `retrospend-postgres` and the database name `retrospend`; use your own container name and `POSTGRES_DB_NAME` if they differ.

Backup files are written inside the sidecar container. They go to `BACKUP_DIR` (default `/backups`), which the example compose file mounts as the `backup_data` volume.

### Encrypted backups

Set `BACKUP_AGE_RECIPIENT` to an age public key and the sidecar encrypts every backup to it. The dump is streamed through age inside the sidecar, so the unencrypted file never touches the disk. Only you hold the matching private key; the server cannot read its own backups.

1. Make a key pair on a machine you trust: `age-keygen -o retrospend-backup.key`. It prints the public key (`age1...`). Keep the key file somewhere safe and off the server. Without it the backups cannot be opened.
2. Set `BACKUP_AGE_RECIPIENT` to the public key and restart the sidecar.
3. If the key is malformed, the sidecar refuses to start, and a backup that cannot be encrypted fails. It never falls back to writing a plain file.

The sidecar has no restore command and never sees the private key. To restore, decrypt on a machine that has the `age` command and your key file, then restore as described in [Restoring a backup](#restoring-a-backup):

```sh
age --decrypt -i retrospend-backup.key retrospend-20260101-030000.dump.age > restore.dump
```

Backups made before you set the key stay unencrypted until they age out.

### Restoring a backup

The dumps carry no owners and no privileges, so a restored database has tables with the wrong owner (the user that ran the restore) and no grants for the app's roles. Restart the app after every restore: on each start it hands every object to `retrospend_owner` and applies `prisma/grants/app-role.sql`, which gives the roles back exactly what they need. Until you restart, signed-in requests fail.

1. On a brand-new server, start the app once (`docker compose up -d`) so it creates the roles and the schema, then stop it. On an existing install skip this.
2. Stop the app and the sidecar: `docker compose stop retrospend sidecar`.
3. Copy the dump out of the `backup_data` volume (or decrypt it, see above) to the machine you restore from.
4. Restore the main dump as `retrospend_owner`. A restore as the superuser loads rows into tables the owner role owns, and a trigger on such a table then runs with the superuser's rights. The Postgres image trusts connections made inside its own container, so no password is needed there:

   ```sh
   docker exec -i retrospend-postgres pg_restore --clean --if-exists --no-owner -U retrospend_owner -d retrospend < restore.dump
   ```

   Exactly two errors are expected, both about the `unaccent` extension: `must be owner of extension unaccent`, once on `DROP EXTENSION` and once on `COMMENT`. The extension belongs to the superuser and stays as it is. Because of them `pg_restore` exits with status 1, but the rest of the restore is complete. Confirm it with a row count, for example:

   ```sh
   docker exec retrospend-postgres psql -U retrospend_owner -d retrospend -c 'SELECT count(*) FROM "user"'
   ```

   Any other error is a real failure. From anywhere but inside the container, set `PGPASSWORD` to the derived password, which `printf %s retrospend_owner | openssl dgst -sha256 -hmac "$POSTGRES_PASSWORD" | awk '{print $NF}'` prints, or use your `DATABASE_OWNER_PASSWORD`.
5. Start again with `docker compose up -d`. On start the server checks whether the sync log survived the restore (a restore into another database or cluster, or from a dump) and rebuilds it when it did not: devices pull their data again from the start. The rebuild waits up to 30 seconds for each of the sync log and the sealed record store; if another connection holds one, the start fails with `sync_reset_lock_timeout` and a log line, and starting again once that connection is gone works. A restore of the whole cluster (a filesystem, volume or point-in-time restore) is not found, because the restored tables and their ids come back together; run `SELECT sync_reset();` as `retrospend_owner` before you start the app. If you are unsure whether a restore was found, run it anyway; it is safe to repeat.

**Advanced protection and an older dump.** A dump made before an account turned Advanced protection on brings that account back as it was then: protection off, with its plain rows, and without what its phone sealed later. A dump made while it was on brings back the sealed records of that moment and no plain rows. A dump made while the person was turning it off can also hold rows in `protection_restore_row`; the hourly sweep removes them a day after they were sent. The database refuses plain personal rows for a protected account (the `protection_guard` triggers), so never load such rows by hand with `--data-only` or `INSERT`. If plain rows of an account lie beside its sealed records all the same, turning protection off is refused and nothing is deleted; the server log names the tables, unless one of those rows has the id or the name of a sealed one, which is refused without a log line.

**Before the first account turns Advanced protection on.** Turning it on deletes the readable rows in this database and nowhere else. List every clone and old dump of the database, and remove each one or make it again afterwards:

- Databases cloned from it: development (`scripts/sync-dev-db.sh`), staging, and the scratch databases of a rehearsal. `psql -l` on each Postgres server lists them.
- Dumps, volume snapshots and copies on other machines that `BACKUP_RETENTION_DAYS` does not reach. The scheduled backups age out by themselves.
- Copies of the `sidecar_data` volume: an older sidecar kept merchant names there (see [Files and volumes](#files-and-volumes)).
- Account pictures in a proxy or CDN in front of the server: purge `/api/images/accounts/` once. Older releases let them be cached for a year.

A clone made later is a copy too: check again before another account turns it on.

**After an account turns Advanced protection on.** The readable rows are deleted, but Postgres does not wipe the disk: their bytes stay in the free space of its files, and on a quiet server nothing ever writes over them. Whoever can read the database volume can find them; an ordinary SQL query cannot. To remove them:

1. Rewrite the tables and their indexes. The app has to wait meanwhile, and the disk needs room for a second copy of the largest table:

   ```sh
   docker exec retrospend-postgres sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "VACUUM (FULL, ANALYZE)"'
   ```

2. The write-ahead log (`pg_wal`) still holds the old writes until new ones fill its files, up to `max_wal_size` (1 GB by default). To be rid of it at once, restore a fresh dump into a new, empty volume and delete the old one.
3. Remove the snapshots and archived log files of the volume from before.

With `DATA_KEYS_WRITE` on, text is ciphertext in all of these places from the start, and what is left are amounts, dates and ids (see [encryption at rest](encryption-at-rest.md)).

### Data key backups

Per-user data keys, and the one instance key that seals text shared between accounts, live in their own database schema, `keystore`. User keys are made when a person first needs one (the category name index, category writes, and a first sealed write with `DATA_KEYS_WRITE` on); the instance key is made at the first start with the flag on. The sidecar leaves that schema out of the main dump and writes it on its own as `keystore-<time>.dump` (or `.dump.age` when `BACKUP_AGE_RECIPIENT` is set), right after the main backup. These files are kept for `BACKUP_RETENTION_DAYS`, like the main backups, and a failed dump removes nothing, so the last good key backup lasts as long as the last good main backup. Deleting an account destroys its key in the live database at once, but a copy stays in every key backup made before the deletion until that backup ages out, so lower `BACKUP_RETENTION_DAYS` if that window is too long for you. If dumps keep failing, nothing is pruned, so old key backups (and the keys of deleted accounts in them) stay past the retention time. Check that `keystore-*.dump` files are being replaced. Destroying a key erases only text that was sealed with it, and nothing for rows that are still plaintext (see [encryption-at-rest.md](encryption-at-rest.md)). A keystore dump older than a key does not have that key, so take a backup right after the first start with the flag on. The keys inside are sealed with `DATA_MASTER_KEY`, so a keystore backup is useless without it: keep the master key in two places, apart from the backup files and off the data disk.

To restore, restore the main dump as above, then replace the contents of the two key tables with the keystore dump. The app must have started at least once, so that `retrospend_owner` owns the `keystore` schema and the tables exist. With the app and the sidecar stopped:

```sh
docker exec retrospend-postgres psql -U retrospend_owner -d retrospend -c 'TRUNCATE keystore.user_data_key, keystore.instance_text_key'
docker exec -i retrospend-postgres pg_restore --data-only --no-owner -U retrospend_owner -d retrospend < keystore-20260101-030000.dump
docker exec retrospend-postgres psql -U retrospend_owner -d retrospend -c 'DELETE FROM keystore.user_data_key k WHERE NOT EXISTS (SELECT 1 FROM public."user" u WHERE u.id = k."userId")'
docker compose up -d
```

Never restore the keystore dump as the owner with `--clean`. It drops the `keystore` schema and the owner cannot create it again, which leaves the database with no key store. The superuser is not needed for any of these steps. The app's grants on the key tables are applied on every start, so if the server reports `keystore_grants_missing` after a restore, restart it. If it persists, the restore was not run as `retrospend_owner`: restore again as that role.

The delete removes keys of accounts that were deleted after the keystore dump was made, so a restore never brings a deleted account's key back. If you restore a keystore dump that is older than the main one, an account whose key was made in between has lost it. The main dump remembers that the account had a key (the `dataKeySince` column), so the server reports that the user's keys are gone instead of making a new key, which would open nothing sealed with the old one. Accounts that never had a key still get one on first use. The instance key works the same way: the main dump remembers that it was made (`app_settings."instanceKeySince"`), so a keystore dump from before it was made leaves the server reporting that the instance key is gone, instead of making a new one. Once the field encryption epoch is set, a server with no instance key will not start at all (`instance_key_lost`) and one with users whose key is gone starts with a warning; see [encryption-at-rest.md](encryption-at-rest.md).

**The commands below that clear a marker are valid only while nothing has been sealed.** Check first, on the owner connection: `SELECT "fieldEncryptionSince" IS NULL FROM app_settings`. It must say `t` (true). If it says `f` or returns no row, do not clear any marker: the only way back is the main dump and the keystore dump that were taken together. Both commands carry the same check in their `WHERE`, so they change nothing once the epoch is set.

To allow a new instance key when nothing was sealed with it:

```sh
docker exec retrospend-postgres psql -U retrospend_owner -d retrospend -c 'UPDATE app_settings SET "instanceKeySince" = NULL WHERE "fieldEncryptionSince" IS NULL'
```

If you restore a main dump into a new database and have no keystore dump (it is older than `BACKUP_RETENTION_DAYS`, or was lost), the database lists the keystore migrations as applied but the schema is missing, and the server reports that the key store is missing. Make an empty one and restart. Delete all five rows: the second migration replaces a function the first one defines, so the first alone would bring back the old, unguarded version. The third makes the instance key table, with an actor check that only knows signed-in users and guests. The fourth replaces that check with the service actor the app uses, and the fifth removes the other two doors and refuses a new instance key once the epoch is set. Running the third alone leaves the server unable to read the instance key.

```sh
docker exec retrospend-postgres psql -U retrospend_owner -d retrospend -c "DELETE FROM _prisma_migrations WHERE migration_name IN ('20261109100000_keystore', '20261109800000_keystore_lost_guard', '20261111100000_instance_text_key', '20261111200000_instance_key_service_actor', '20261117100000_instance_key_service_only')"
```

The migrations run again on start, in order, and are safe to repeat. An empty key store means every user who had a key has lost it, and the server reports that instead of making a new one. If `SELECT "fieldEncryptionSince" IS NULL FROM app_settings` says true, nothing was sealed with the lost keys, so you may clear the marker of every user whose key is gone, and the next request makes a new key. If it says false, do not clear anything: restore the keystore dump that matches your main dump. Anything already sealed with the lost keys can no longer be read.

```sh
docker exec retrospend-postgres psql -U retrospend_owner -d retrospend -c 'UPDATE "user" SET "dataKeySince" = NULL WHERE "dataKeySince" IS NOT NULL AND (SELECT "fieldEncryptionSince" IS NULL FROM app_settings LIMIT 1) AND NOT EXISTS (SELECT 1 FROM keystore.user_data_key k WHERE k."userId" = "user".id)'
```

## Running without email

Without `SMTP_HOST`, or with email turned off in the admin settings, nothing can prove that a new account's address belongs to the person who typed it. The first account counts as verified. Every other new account works as usual, but is not verified, so it does not collect what was shared with its address before it existed, people cannot find or add it by its address (its username works), and it cannot turn on Advanced protection. When you know the person, open Admin, Users, and choose "Mark email verified" for them. The same goes for an account that changes its address. Accounts made by an older release keep the state they had. When you turn email on later, people can verify their address themselves.

## Letting one person back in

An admin can reset anyone's password in Settings, and the reset page works when the server sends email. If the only admin is locked out and there is no email, run this in the app container:

```bash
docker exec -u root retrospend node_modules/.bin/tsx scripts/one-time-password.ts person@example.com
```

It prints a new password once, signs the account out everywhere, deletes its API tokens and drops its pending reset links. For 7 days its first use gets the person in even while strangers keep guessing at the account; so does the password of an admin reset. An account with Advanced protection keys is refused: only its password or its recovery key opens it.

A server can have accounts and no admin, for example when two people signed up on it at the same moment with an older release. New accounts never become its admin. Name one yourself, then sign out and in again:

```bash
docker exec retrospend-postgres psql -U retrospend_owner -d retrospend -c "UPDATE \"user\" SET role = 'ADMIN', \"emailVerified\" = true WHERE email = 'person@example.com'"
```

At each start the server logs how many accounts still sign in with the typed password. An account moves to the newer sign-in, which the phone app needs, when its password is set again or at a sign-in on the web. An image from before that change cannot read a moved account. Before going back to one, run the script from the newer image with `--old` for the admin, who then resets the others. After coming back to the newer release, run it again without `--old` for each account it was used for, or have the person sign in on the web once: until then a phone that signed in to the account before refuses it and says to contact you.

## Updating

1. Back up the database and the `uploads` volume.
2. Pull the new images: `docker compose pull`.
3. Restart: `docker compose up -d`. Migrations run on start.

Before you turn on `DATA_KEYS_WRITE`, read [encryption-at-rest.md](encryption-at-rest.md). After sealing has been on, do not roll back to an image older than the one that first ran with it: a newer database refuses to start on a build below the sealing floor, and an older build that cannot check will show ciphertext as text.

Release notes for each version are on [GitHub Releases](https://github.com/syntheit/retrospend/releases).
