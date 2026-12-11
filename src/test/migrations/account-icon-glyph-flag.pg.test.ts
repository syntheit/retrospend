/**
 * Migration 20261211100000_account_icon_glyph_flag: GLYPH and FLAG join
 * "AccountIconKind". The enum's labels are read from the database and compared
 * with the contract's list and the Prisma client's, never with the migration's
 * own text. The rollback tests run the snippet twice on accounts that hold each
 * kind, on one a delete stashed (so an Undelete would bring the icon back), and
 * on kinds that must stay.
 *
 * Hand-derived: after the snippet a GLYPH or FLAG account has no icon, a BRAND
 * and a MONOGRAM account keep theirs, and the stash of the deleted GLYPH
 * account restores to an account with no icon. A sealed stash is the object
 * { sealed } to SQL and is left as it was (the sealed suite checks that
 * instead).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ACCOUNT_ICON_KINDS } from "@retrospend/api-contract/accounts";
import { beforeAll, describe, expect, it } from "vitest";
import { restoreAccount } from "~/server/services/accounts/delete-snapshot";
import { setAccountIcon } from "~/server/services/accounts/icon";
import {
	arsUser,
	openAccount,
	seedArsRates,
} from "~/server/services/accounts/test-fixtures";
import { deleteAccountMutation } from "~/server/services/api-v1/accounts/mutations";
import { takeUndoStash } from "~/server/services/entry/undo-stash";
import { forUser } from "~/server/services/preview";
import { adminDb, sealedSuite } from "~/test/pg-harness";
import {
	inRolledBackPrismaTransaction,
	inRolledBackTransaction,
} from "~/test/rolled-back-sql";
import { REPO_ROOT } from "~/test/uiRules/paths";
import { AccountIconKind } from "~prisma";

const read = (path: string) => readFileSync(join(REPO_ROOT, path), "utf8");
const NAME = "20261211100000_account_icon_glyph_flag";

beforeAll(seedArsRates);

describe("the enum", () => {
	it("holds exactly the contract's kinds and the client's", async () => {
		const rows = await adminDb.$queryRaw<{ label: string }[]>`
			SELECT e.enumlabel AS label FROM pg_enum e
			JOIN pg_type t ON t.oid = e.enumtypid
			WHERE t.typname = 'AccountIconKind'`;
		const labels = rows.map((r) => r.label).sort();
		expect(labels).toEqual([...ACCOUNT_ICON_KINDS].sort());
		expect(labels).toEqual(Object.values(AccountIconKind).sort());
	});
});

describe("the rollback snippet", () => {
	async function world() {
		const { user } = await arsUser();
		const make = async (
			name: string,
			icon: { kind: "BRAND" | "MONOGRAM" | "GLYPH" | "FLAG"; value: string },
		) => {
			const id = await openAccount(user.id, name, "CASH", "ARS", 1000);
			await setAccountIcon(adminDb, user.id, id, icon);
			return id;
		};
		const glyph = await make("Glyph", { kind: "GLYPH", value: "car" });
		const flag = await make("Flag", { kind: "FLAG", value: "ar" });
		const brand = await make("Brand", { kind: "BRAND", value: "revolut" });
		const monogram = await make("Monogram", {
			kind: "MONOGRAM",
			value: "avatar-3",
		});
		const doomed = await make("Doomed", { kind: "GLYPH", value: "gem" });
		const gone = await forUser(user.id).apply(deleteAccountMutation, {
			id: doomed,
		});
		return {
			userId: user.id,
			glyph,
			flag,
			brand,
			monogram,
			doomed,
			stash: gone.value.stash,
		};
	}

	const icons = async (
		client: import("pg").Client,
		ids: readonly string[],
	): Promise<Record<string, [string | null, string | null]>> => {
		const { rows } = await client.query(
			`SELECT "id", "iconKind"::text AS kind, "iconValue" AS value FROM "asset_account" WHERE "id" = ANY($1)`,
			[ids],
		);
		return Object.fromEntries(rows.map((r) => [r.id, [r.kind, r.value]]));
	};

	it("clears glyph and flag icons, twice, and keeps logos and colors", async () => {
		const w = await world();
		const snippet = read(`prisma/rollback/${NAME}.sql`);
		const ids = [w.glyph, w.flag, w.brand, w.monogram];
		await inRolledBackTransaction(async (client) => {
			await client.query(snippet);
			await client.query(snippet);
			expect(await icons(client, ids)).toEqual({
				[w.glyph]: [null, null],
				[w.flag]: [null, null],
				[w.brand]: ["BRAND", "revolut"],
				[w.monogram]: ["MONOGRAM", "avatar-3"],
			});
			// The older image reads the table without meeting a value it does not know.
			const left = await client.query(
				`SELECT count(*)::int AS n FROM "asset_account" WHERE "iconKind"::text IN ('GLYPH','FLAG')`,
			);
			expect(left.rows[0].n).toBe(0);
		});
	}, 120_000);

	it("forgets only this migration, so the next start applies it again", async () => {
		const snippet = read(`prisma/rollback/${NAME}.sql`);
		const count = async (client: import("pg").Client, name: string) =>
			(
				await client.query(
					`SELECT count(*)::int AS n FROM _prisma_migrations WHERE migration_name = $1`,
					[name],
				)
			).rows[0].n as number;
		await inRolledBackTransaction(async (client) => {
			const total = (
				await client.query(`SELECT count(*)::int AS n FROM _prisma_migrations`)
			).rows[0].n as number;
			expect(await count(client, NAME)).toBe(1);
			await client.query(snippet);
			expect(await count(client, NAME)).toBe(0);
			expect(
				(
					await client.query(
						`SELECT count(*)::int AS n FROM _prisma_migrations`,
					)
				).rows[0].n,
			).toBe(total - 1);
			// Applying the migration again adds nothing: the labels are there.
			await client.query(read(`prisma/migrations/${NAME}/migration.sql`));
			const labels = (
				await client.query(
					`SELECT count(*)::int AS n FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid WHERE t.typname = 'AccountIconKind'`,
				)
			).rows[0].n as number;
			expect(labels).toBe(ACCOUNT_ICON_KINDS.length);
		});
	}, 120_000);

	it("clears the icon inside an account's undo stash, so Undelete works on the older image", async () => {
		const w = await world();
		const snippet = read(`prisma/rollback/${NAME}.sql`);
		await inRolledBackTransaction(async (client) => {
			// As stored, read with SQL: a sealed body is the object { sealed } here.
			const stored = async () =>
				(
					await client.query(
						`SELECT "responseBody" AS body FROM "idempotency_key" WHERE "userId" = $1 AND "key" LIKE '%' || $2`,
						[w.userId, w.stash],
					)
				).rows[0].body as unknown;
			const before = await stored();
			await client.query(snippet);
			await client.query(snippet);
			const body = await stored();
			if (sealedSuite) {
				// SQL cannot read inside it, so the snippet leaves it exactly as it was.
				expect(Object.keys(before as object)).toEqual(["sealed"]);
				expect(body).toEqual(before);
			} else {
				expect(body).toMatchObject({
					account: { id: w.doomed, iconKind: null, iconValue: null },
				});
			}
		});
	}, 120_000);

	it("an Undelete after the snippet brings the account back without an icon", async () => {
		if (sealedSuite) return;
		const w = await world();
		const snippet = read(`prisma/rollback/${NAME}.sql`);
		await inRolledBackPrismaTransaction(async (tx, run) => {
			await run(snippet);
			const snapshot = await takeUndoStash<
				Parameters<typeof restoreAccount>[2]
			>(tx, w.userId, w.stash);
			await restoreAccount(tx, w.userId, snapshot);
			expect(
				await tx.assetAccount.findUniqueOrThrow({ where: { id: w.doomed } }),
			).toMatchObject({ iconKind: null, iconValue: null });
		});
	}, 120_000);
});
