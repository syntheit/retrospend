/**
 * A phone of an account that is full, against the real server: the change it
 * made waits and holds up a turn-off, which says so, and once the person
 * deletes something both go through. The limit is set to what the vault holds;
 * vault-room.pg.test.ts has the real numbers.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { countUnsent } from "../../../packages/device-sync/src/action-log";
import { adminDb, openTransactionsEnded } from "../pg-harness";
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
const most = vi.hoisted(() => ({ bytes: undefined as number | undefined }));
vi.mock("~/server/services/vault/room", async (importOriginal) => {
	const real =
		await importOriginal<typeof import("~/server/services/vault/room")>();
	const requireRoom: typeof real.requireRoom = (tx, userId, writes) =>
		real.requireRoom(tx, userId, writes, {
			...real.VAULT_ROOM,
			bytes: most.bytes ?? real.VAULT_ROOM.bytes,
		});
	return { ...real, requireRoom };
});

type Row = { table: string; row: Record<string, unknown> };

it("an unsent change holds up the turn-off of a full account until something is deleted", async () => {
	const w = await on();
	const { store, actions } = w.phone;
	const write = async (route: string[], input: object) => {
		const outcome = await store.write({
			key: randomUUID(),
			route,
			input,
			at: new Date().toISOString(),
			seed: randomBytes(32).toString("base64url"),
		});
		expect(outcome, JSON.stringify(outcome)).toMatchObject({ ok: true });
	};
	const unsent = () => countUnsent(actions);
	const bytes = async () => {
		const [held] = await adminDb.$queryRaw<{ n: number }[]>`
			SELECT sum(octet_length("ciphertext"))::int AS "n"
			FROM "vault_record" WHERE "userId" = ${w.userId}`;
		return held?.n;
	};

	const spend = (title: string, description?: string) =>
		write(["expenses", "create"], {
			title,
			amount: "10",
			currency: "ARS",
			date: "2026-12-01",
			description,
		});
	await spend("Old", "x".repeat(1_000));
	await openTransactionsEnded();
	expect(await store.sync()).toMatchObject({ status: "ok", sent: 1 });

	most.bytes = await bytes();
	await spend("Made while full");
	expect(await store.sync()).toMatchObject({ status: "full", sent: 0 });
	expect(await unsent()).toBe(1);
	expect(await w.off({ unsent })).toEqual({
		ok: false,
		nothingSent: true,
		reason: "unsent_changes",
	});
	expect(await stateOf(w.userId)).toBe("ON");
	expect(await bytes()).toBe(most.bytes);

	const listed = await store.read({
		route: ["expenses", "list"],
		input: { search: "Old" },
	});
	const { items } = (
		listed as { value: { items: { id: string; title: string }[] } }
	).value;
	const old = items.find((e) => e.title === "Old");
	await write(["expenses", "delete"], { params: { id: old?.id }, query: {} });
	expect(await store.sync()).toMatchObject({ status: "ok", issues: 0 });
	expect(await unsent()).toBe(0);
	await openTransactionsEnded();
	await adminDb.$executeRaw`DELETE FROM "api_rate_limit"`;
	expect(await w.off({ unsent })).toEqual({ ok: true });

	const rows = (await rowsOnServer(w)) as Row[];
	const titled = (title: string) =>
		rows.filter(({ row }) => row.title === title);
	expect(titled("Made while full")).toHaveLength(1);
	expect(titled("Old")).toEqual([]);
}, 240_000);
