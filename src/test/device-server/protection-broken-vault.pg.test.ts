/**
 * A vault with a damaged, withheld or unreadable record: what a turn-off and
 * the export of a phone make of it (protection-switch-support.ts).
 */

import { describe, expect, it, vi } from "vitest";
import * as XLSX from "xlsx";
import { adminDb, openTransactionsEnded } from "../pg-harness";
import { openPhone } from "./phone-kit";
import {
	on,
	rowsOnServer,
	staged,
	stateOf,
	switchSuite,
	textOf,
} from "./protection-switch-support";

switchSuite();

/** Records, not lines: a description may have a line break in it. */
const recordsIn = (csv: string) =>
	XLSX.utils.sheet_to_json(
		XLSX.read(csv, { type: "string", raw: true }).Sheets
			.Sheet1 as XLSX.WorkSheet,
		{ header: 1, blankrows: false },
	).length;

vi.mock("next/headers", () => ({
	headers: async () => new Headers(),
	cookies: async () => ({ get: () => undefined, getAll: () => [] }),
}));
vi.mock("~/env", async (importOriginal) => {
	const actual = await importOriginal<typeof import("~/env")>();
	return {
		...actual,
		env: new Proxy(actual.env, {
			get: (target, key) =>
				key === "ADVANCED_PROTECTION_ENABLED" ? true : Reflect.get(target, key),
		}),
	};
});

describe("turning off, and the export", () => {
	/** Damages one record in the vault, as a broken disk or a server that meddles would. Not the head: what is lost with that one nobody can tell (without-lost.ts). */
	async function damaged() {
		const w = await on();
		const { head } = JSON.parse((await w.phone.actions.get("vault")) ?? "{}");
		await adminDb.$executeRaw`
			UPDATE "vault_record" SET "version" = "version" + 1,
				"ciphertext" = set_byte("ciphertext", length("ciphertext") - 1, 255 - get_byte("ciphertext", length("ciphertext") - 1))
			WHERE "id" = (SELECT "id" FROM "vault_record" WHERE "userId" = ${w.userId} AND "id" <> ${head} ORDER BY "id" LIMIT 1)
			  AND "userId" = ${w.userId}`;
		await openTransactionsEnded();
		return w;
	}
	const giveUpAll = async (phone: Awaited<ReturnType<typeof openPhone>>) => {
		// A sync that looks at everything again may list it once more.
		for (let round = 0; round < 5; round++) {
			const issues = await phone.store.issues();
			for (const issue of issues) {
				if ("discarding" in issue && issue.discarding === "refused") continue;
				const seen = issue.kind === "check_balance" ? issue.seen : undefined;
				await phone.store.discard(issue.id, issue.kind, seen);
			}
			const { status } = await phone.store.sync();
			if (status === "ok" && issues.length === 0) return;
		}
	};

	it("a damaged record keeps protection on, and a phone that has a good copy never turns it off without that one", async () => {
		const w = await damaged();
		const fresh = await openPhone(w.input);
		await fresh.store.sync();
		expect(await w.off({}, fresh)).toMatchObject({ reason: "sync_issues" });
		expect(await stateOf(w.userId)).toBe("ON");
		expect(await staged(w.userId)).toBe(0);

		await w.phone.store.sync();
		await giveUpAll(w.phone);
		// Whether it goes through depends on the record being put back; that no
		// row is missing when it does, on nothing.
		if ((await w.off()).ok)
			expect(await rowsOnServer(w)).toHaveLength(w.before.rows.length);
		else expect(await stateOf(w.userId)).toBe("ON");
	}, 300_000);

	it("a damaged record that was given up on a phone without a good copy: no turn-off over a head that still counts it", async () => {
		const w = await damaged();
		const fresh = await openPhone(w.input);
		await fresh.store.sync();
		await giveUpAll(fresh);
		// The reason too: a refusal for a passing one would look like the fix.
		expect(await w.off({}, fresh)).toMatchObject({
			ok: false,
			reason: "records_lost",
		});
	}, 300_000);

	it("once a phone with a good copy has put such a record back, a turn-off gives the server every row", async () => {
		const w = await damaged();
		const fresh = await openPhone(w.input);
		await fresh.store.sync();
		await giveUpAll(fresh);
		await w.phone.store.sync();
		await giveUpAll(w.phone);
		await giveUpAll(fresh);
		expect(await w.off({}, fresh)).toEqual({ ok: true });
		await w.signInAgain();
		expect(await rowsOnServer(w)).toHaveLength(w.before.rows.length);
		// And that is what the receipt says to the phone that put it back.
		const { receipts } = await w.input.api.protection.state();
		expect(await w.phone.store.period.fits(receipts)).toBe(true);
	}, 300_000);

	type Broken = "record" | "withheld" | "head";
	/** Breaks the vault that way; answers how many expenses the export of a phone has, or why there is none. */
	async function brokenVault(broken: Broken) {
		const w = await on();
		const exportOf = async (phone: typeof w.phone) => {
			for (let i = 0; i < 4; i++)
				if ((await phone.store.sync()).status === "ok") break;
			const outcome = await phone.store.read({
				route: ["phone", "export"],
				input: undefined,
			});
			if (!outcome.ok) return outcome.error.code;
			const files = await textOf((outcome.value as { base64: string }).base64);
			const csv = files["expenses.csv"];
			return csv === undefined ? undefined : recordsIn(csv);
		};
		const whole = Number(await exportOf(w.phone));
		const vault = JSON.parse((await w.phone.actions.get("vault")) ?? "{}");
		const expense = (await w.phone.cache.entries("record:")).find(
			([, held]) => {
				const { table, row } = JSON.parse(held).p ?? {};
				return table === "Expense" && !row.isAmortizedChild;
			},
		);
		const id = broken === "head" ? vault.head : expense?.[0].slice(7);
		if (broken === "withheld")
			await adminDb.$executeRaw`DELETE FROM "vault_record" WHERE "userId" = ${w.userId} AND "id" = ${id}`;
		else
			await adminDb.$executeRaw`
				UPDATE "vault_record" SET "version" = "version" + 1,
					"ciphertext" = set_byte("ciphertext", length("ciphertext") - 1, 255 - get_byte("ciphertext", length("ciphertext") - 1))
				WHERE "id" = ${id} AND "userId" = ${w.userId}`;
		await openTransactionsEnded();
		return { ...w, whole, exportOf };
	}

	it.each(["record", "withheld", "head"] as const)(
		"the export of a phone that had everything still has everything: a broken vault (%s)",
		async (broken) => {
			const w = await brokenVault(broken);
			expect(w.whole).toBeGreaterThan(60);
			expect(await w.exportOf(w.phone)).toBe(w.whole);
		},
		300_000,
	);

	it.each(["record", "withheld"] as const)(
		"the export of a new phone has all but the one it never got: a broken vault (%s)",
		async (broken) => {
			const w = await brokenVault(broken);
			expect(await w.exportOf(await openPhone(w.input))).toBe(w.whole - 1);
		},
		300_000,
	);

	it("the export of a new phone that cannot read the head has the records it got", async () => {
		const w = await brokenVault("head");
		expect(await w.exportOf(await openPhone(w.input))).toBe(w.whole);
	}, 300_000);
});
