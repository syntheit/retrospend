/**
 * Every type of record there is, taken from the inventory, through the whole of
 * protection on a phone's real store and database: a type the phone cannot hold
 * stops every account that has one from turning protection on.
 */
import { randomUUID } from "node:crypto";
import { RECORD_MODELS } from "@retrospend/api-contract/protection-inventory";
import {
	recordKey,
	type WireRecord,
} from "@retrospend/api-contract/protection-rows";
import sharp from "sharp";
import { expect, it, vi } from "vitest";
import { confirmedIn } from "../../../packages/device-sync/src";
import { openTransactionsEnded } from "../pg-harness";
import { stamps } from "./phone-kit";
import {
	on,
	rowsOnServer,
	stateOf,
	switchSuite,
} from "./protection-switch-support";

switchSuite();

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

/** By key, so the order rows are read in says nothing. */
const byKey = (rows: readonly WireRecord[]) =>
	Object.fromEntries(
		rows.map((r) => [JSON.stringify(recordKey(r)), r.row] as const),
	);
const isPicture = (r: WireRecord) => r.table === "AccountPicture";
const bytesOf = (rows: readonly WireRecord[]) =>
	Buffer.from(String(rows.find(isPicture)?.row.image), "base64");
const pixels = (image: Buffer) => sharp(image).ensureAlpha().raw().toBuffer();

it("every type goes up, is read back by the phone's store and database, and comes back at turn-off", async () => {
	const w = await on();
	const before = w.before.rows as WireRecord[];
	expect(
		RECORD_MODELS.filter((table) => !before.some((r) => r.table === table)),
	).toEqual([]);
	expect(await stateOf(w.userId)).toBe("ON");
	expect(await w.phone.store.issues()).toEqual([]);
	const held = await confirmedIn(w.phone.host, w.phone.cache);
	expect(byKey(held.rows)).toEqual(byKey(before));
	// As large as a stored picture gets.
	const sealed = bytesOf(held.rows);
	expect(sealed.length).toBeGreaterThan(20_000);
	expect(sealed.equals(bytesOf(before))).toBe(true);

	// The server takes a picture back only in the form it stores: byte for byte what it gave.
	const staged: string[] = [];
	w.net.before = async (request) => {
		if (request.url.endsWith("/off/rows") && request.method !== "DELETE")
			staged.push(await request.clone().text());
	};
	expect(await w.off()).toEqual({ ok: true });
	w.net.before = undefined;
	const image = bytesOf(before).toString("base64");
	expect(staged.filter((body) => body.includes(image))).toHaveLength(1);
	const after = (await rowsOnServer(w)) as WireRecord[];
	const rows = (all: readonly WireRecord[]) =>
		byKey(all.filter((r) => !isPicture(r)));
	expect(rows(after)).toEqual(rows(before));
	// The server encodes what a phone sends once more: the same picture, in other bytes.
	const [was, is] = await Promise.all(
		[before, after].map((all) => pixels(bytesOf(all))),
	);
	expect(is?.length).toBe(was?.length);
	const apart = was?.reduce(
		(sum, value, i) => sum + Math.abs(value - Number(is?.[i])),
		0,
	);
	expect(Number(apart) / Number(was?.length)).toBeLessThan(25);
}, 240_000);

it("an account with a picture that is deleted on the phone does not keep protection on, and its undo brings the picture back", async () => {
	for (const isUndone of [false, true]) {
		const w = await on();
		const before = w.before.rows as WireRecord[];
		const accountId = String(before.find(isPicture)?.row.accountId);
		const write = async (route: string[], input: unknown) => {
			const outcome = await w.phone.store.write({
				key: randomUUID(),
				route,
				input,
				at: new Date().toISOString(),
				seed: await stamps.seed(),
			});
			if (!outcome.ok) throw new Error(outcome.error.code);
			return outcome.value as { undo: string };
		};
		const { undo } = await write(["accounts", "delete"], { id: accountId });
		if (isUndone) await write(["accounts", "undo"], { token: undo });
		await openTransactionsEnded();
		expect(await w.phone.store.sync()).toMatchObject({ status: "ok" });
		expect(await w.off()).toEqual({ ok: true });
		const after = (await rowsOnServer(w)) as WireRecord[];
		expect(after.filter(isPicture)).toHaveLength(isUndone ? 1 : 0);
		expect(
			after.some((r) => r.table === "AssetAccount" && r.row.id === accountId),
		).toBe(isUndone);
	}
}, 240_000);
