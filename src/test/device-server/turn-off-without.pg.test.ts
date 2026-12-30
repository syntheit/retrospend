/**
 * Turning protection off without the records that are lost, over the real
 * routes and real sealing: each way a record can be lost ends with the account
 * off, everything that can be opened back on the server, and no balance moved.
 * The person is the one of due-work.pg.test.ts, at home in ARS at the blue rate.
 */
import { randomUUID } from "node:crypto";
import { encodeSealed, sealRecord, VAULT_ENTITIES } from "@retrospend/crypto";
import JSZip from "jszip";
import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";
import {
	cleanUpKeys,
	secretOf,
} from "~/server/services/protection/switch-test-support";
import {
	markerOf,
	stagedMarkOf,
} from "../../../packages/device-account/src/durable-part";
import type { WithoutPreview } from "../../../packages/device-account/src/turn";
import { turnOff } from "../../../packages/device-account/src/turn-off";
import {
	previewWithout,
	turnOffWithout,
	type WithoutParts,
} from "../../../packages/device-account/src/turn-off-without";
import { protectedClient } from "../../../packages/device-server/src";
import {
	confirmedIn,
	type Keys,
	remainingIn,
} from "../../../packages/device-sync/src";
import { headId, recordId } from "../../../packages/device-sync/src/records";
import { adminDb, openTransactionsEnded } from "../pg-harness";
import { endsWithProtectionOff } from "../protected-accounts";
import { NOV_10, protectedPerson, rate, signedIn } from "./due-person";
import {
	type Net,
	openPhone,
	primitives,
	remote,
	stamps,
	timed,
} from "./phone-kit";

endsWithProtectionOff();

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
vi.setConfig({ testTimeout: 240_000, hookTimeout: 240_000 });

beforeAll(() => {
	vi.useFakeTimers({ toFake: ["Date"], now: NOV_10 });
});
afterAll(async () => {
	vi.useRealTimers();
	await adminDb.exchangeRate.deleteMany({ where: { currency: "ARS" } });
	await cleanUpKeys();
});
beforeEach(async () => {
	vi.setSystemTime(NOV_10);
	await rate("1600");
});

type World = Awaited<ReturnType<typeof protectedPerson>>;
type Opened = Awaited<ReturnType<typeof openPhone>>;

/** A person with 500,000 pesos and 1,000 dollars, of which 100 went into pesos for 150,000. */
async function world() {
	const w = await protectedPerson();
	const a = await w.phone();
	const [pesos, savings, move] = [randomUUID(), randomUUID(), randomUUID()];
	const client = protectedClient(w.api, a.store, {
		...stamps,
		now: () => new Date(),
	});
	const open = (id: string, name: string, currency: string, balance: string) =>
		client.accounts.create(
			{ id, name, type: "CASH", currency, balance },
			{ context: { idempotencyKey: randomUUID() } },
		);
	await open(pesos, "Pesos", "ARS", "500000");
	await open(savings, "Savings", "USD", "1000");
	await client.transfers.create(
		{
			id: move,
			fromAccountId: savings,
			toAccountId: pesos,
			fromAmount: "100",
			toAmount: "150000",
		},
		{ context: { idempotencyKey: randomUUID() } },
	);
	expect(await a.store.sync()).toMatchObject({ status: "ok", issues: 0 });
	await openTransactionsEnded();
	const keys = () => a.host.keys() as Keys;
	const idOf = (table: string, id: string) =>
		recordId(primitives, keys(), table, id);
	return {
		...w,
		a,
		move,
		keys,
		idOf,
		head: () => headId(primitives, keys()),
		/** The last byte of a record is another one: nobody can open it. */
		damage: (id: string) => adminDb.$executeRaw`
			UPDATE "vault_record" SET "ciphertext" =
				set_byte("ciphertext", length("ciphertext") - 1, 255 - get_byte("ciphertext", length("ciphertext") - 1))
			WHERE "userId" = ${w.userId} AND "id" = ${id}`,
		/** A phone that signs in only now, so it has no copy of anything. */
		async late(): Promise<Opened> {
			const headers = await signedIn(w.userId);
			const net: Net = { sent: [] };
			return openPhone({ ...w.input, api: remote(() => headers, net) });
		},
	};
}

/** What the app hands the flow. */
function partsOf(
	w: World,
	phone: Opened,
	over: Partial<WithoutParts> = {},
): WithoutParts {
	return {
		api: protectedClient(w.api, phone.store, {
			...stamps,
			now: () => new Date(),
		}),
		timed: { short: timed, long: timed },
		host: phone.host as never,
		authKey: secretOf(w.userId),
		unsent: async () => 0,
		marker: markerOf(phone.actions),
		newKey: () => randomUUID(),
		onProgress: () => {},
		signal: new AbortController().signal,
		store: phone.store,
		scope: w.userId,
		staged: stagedMarkOf(phone.actions),
		isAppCurrent: async () => true,
		remaining: () => remainingIn(phone.host, phone.cache),
		defaultName: "Everything else",
		...over,
	};
}
const ordinary = (w: World, phone: Opened, over: Partial<WithoutParts> = {}) =>
	turnOff({
		...partsOf(w, phone, over),
		confirmed: () => confirmedIn(phone.host, phone.cache),
	});
async function look(w: World, phone: Opened): Promise<WithoutPreview> {
	const seen = await previewWithout(partsOf(w, phone));
	if (!seen.ok) throw new Error(seen.reason);
	return seen.preview;
}
/** The balances that are asked about are right as they are; answers how many. */
async function sayRight({ store }: Opened): Promise<number> {
	let asked = 0;
	for (const issue of await store.issues()) {
		if (issue.kind !== "check_balance") continue;
		expect(await store.discard(issue.id, issue.kind, issue.seen)).toBe("done");
		asked++;
	}
	await store.sync();
	return asked;
}
const stateOf = async (userId: string) =>
	(
		await adminDb.user.findUniqueOrThrow({
			where: { id: userId },
			select: { protectionState: true },
		})
	).protectionState;
const receiptsOf = async (w: World) =>
	(await w.api.protection.state()).receipts;
const figuresOf = async (w: World) =>
	Object.fromEntries(
		(
			await w.api.figures.read({ ids: "netWorth,budget.notPlannedYet,spent" })
		).figures.map(({ id, lines }) => [id, lines]),
	);
const ars = (minor: number) => [{ minor, currency: "ARS" }];

/** 650,000 pesos and 900 dollars at 1,600. */
const WORTH = ars(209_000_000);

/** Says yes to what it shows, and holds the server's figures against it. */
async function endWithout(w: World, phone: Opened): Promise<WithoutPreview> {
	const seen = await look(w, phone);
	expect(await turnOffWithout(partsOf(w, phone), seen.digest)).toEqual({
		ok: true,
	});
	expect(await stateOf(w.userId)).toBe("OFF");
	expect(await adminDb.vaultRecord.count({ where: { userId: w.userId } })).toBe(
		0,
	);
	const shown = Object.fromEntries([
		...seen.diff.unchanged.map(({ id, lines }) => [id, lines]),
		...seen.diff.changes.map(({ id, figureAfter }) => [id, figureAfter]),
	]);
	expect(await figuresOf(w)).toEqual(shown);
	return seen;
}

describe("a record nobody can open", () => {
	it("given up: the account turns off with the rows that are left, and the balances stay", async () => {
		const w = await world();
		const id = w.idOf("Transfer", w.move);
		await w.damage(id);
		const phone = await w.late();
		await phone.store.sync();
		// It can still be settled here, so that comes first.
		expect(await ordinary(w, phone)).toEqual({
			ok: false,
			nothingSent: true,
			reason: "sync_issues",
			detail: "altered",
		});
		expect(await previewWithout(partsOf(w, phone))).toMatchObject({
			ok: false,
			reason: "sync_issues",
		});
		await phone.store.discard(id, "altered");
		await phone.store.sync();
		// Its legs still count in two accounts, so those are asked about first.
		expect(await ordinary(w, phone)).toMatchObject({
			reason: "sync_issues",
			detail: "check_balance",
		});
		expect(await sayRight(phone)).toBe(2);
		await openTransactionsEnded();
		expect(await ordinary(w, phone)).toEqual({
			ok: false,
			nothingSent: true,
			reason: "records_lost",
			without: true,
		});
		expect(await stateOf(w.userId)).toBe("ON");

		const seen = await endWithout(w, phone);
		// Both legs of the move go with it.
		expect(seen).toMatchObject({
			lost: 1,
			along: 2,
			older: 0,
			isUnsure: false,
			losesBudget: false,
			losesSettings: false,
			knowsPeriod: true,
		});
		expect(seen.diff.unchanged).toContainEqual({
			id: "netWorth",
			lines: WORTH,
		});
		expect(
			await adminDb.assetAccount.findMany({
				where: { userId: w.userId },
				orderBy: { currency: "asc" },
				select: { currency: true, balance: true },
			}),
		).toMatchObject([
			{ currency: "ARS", balance: { d: [650_000] } },
			{ currency: "USD", balance: { d: [900] } },
		]);
		// The other phone knows that this was on purpose, and that it is not all.
		const receipts = await receiptsOf(w);
		expect(await w.a.store.period.read(receipts)).toBe("incomplete");
		expect(await w.a.store.period.fits(receipts)).toBe(false);
	});

	it("under a damaged head, on a phone that never read one: what it can open goes back, and it says that more may be lost", async () => {
		const w = await world();
		await w.damage(w.head());
		await w.damage(w.idOf("Transfer", w.move));
		const phone = await w.late();
		const refused = await ordinary(w, phone);
		expect(refused).toMatchObject({ ok: false, without: true });
		const seen = await endWithout(w, phone);
		expect(seen).toMatchObject({ lost: 1, isUnsure: true, knowsPeriod: false });
		// Nobody can read its receipt: the other phone keeps what it has.
		expect(await w.a.store.period.read(await receiptsOf(w))).toBeNull();
	});

	it("held back by the server: the phone cannot count it, and the account still turns off", async () => {
		const w = await world();
		await adminDb.vaultRecord.deleteMany({
			where: { userId: w.userId, id: w.idOf("Transfer", w.move) },
		});
		const phone = await w.late();
		expect(await ordinary(w, phone)).toEqual({
			ok: false,
			nothingSent: true,
			reason: "server_incomplete",
			detail: "withheld",
			without: true,
		});
		const seen = await endWithout(w, phone);
		expect(seen).toMatchObject({ lost: 0, along: 2, isUnsure: true });
	});

	it("in a form this app does not know: only an app that is as new as the server goes on without it", async () => {
		const w = await world();
		const id = w.idOf("Transfer", w.move);
		const { version } = await adminDb.vaultRecord.findFirstOrThrow({
			where: { userId: w.userId, id },
			select: { version: true },
		});
		const place = { userId: w.userId, recordId: id, version };
		const sealed = encodeSealed(
			sealRecord(
				primitives,
				w.keys().sealWith,
				{ ...place, ...VAULT_ENTITIES.row },
				3,
				{},
			),
		);
		await adminDb.vaultRecord.updateMany({
			where: { userId: w.userId, id },
			data: { ciphertext: Buffer.from(sealed, "base64url") },
		});
		const phone = await w.late();
		const old = { isAppCurrent: async () => false };
		expect(await ordinary(w, phone, old)).toEqual({
			ok: false,
			nothingSent: true,
			reason: "app_update",
			detail: "unreadable",
		});
		expect(await previewWithout(partsOf(w, phone, old))).toMatchObject({
			ok: false,
			reason: "app_update",
		});
		expect(await turnOffWithout(partsOf(w, phone, old), "any")).toMatchObject({
			ok: false,
			reason: "app_update",
		});
		expect(await stateOf(w.userId)).toBe("ON");
		expect(await ordinary(w, phone)).toMatchObject({ without: true });
		expect(await endWithout(w, phone)).toMatchObject({ lost: 1, along: 2 });
	});
});

/** A vault that lost one record, and a phone that gave it up. */
async function gaveUp() {
	const w = await world();
	const id = w.idOf("Transfer", w.move);
	await w.damage(id);
	const phone = await w.late();
	await phone.store.sync();
	await phone.store.discard(id, "altered");
	await phone.store.sync();
	await sayRight(phone);
	await openTransactionsEnded();
	return { w, phone };
}

it("the export holds what is left as files, and every row as it is beside them", async () => {
	const { phone } = await gaveUp();
	const { rows } = await remainingIn(phone.host, phone.cache);
	const outcome = await phone.store.read({
		route: ["phone", "export"],
		input: { records: JSON.stringify(rows) },
	});
	if (!outcome.ok) throw new Error(outcome.error.code);
	const { base64 } = outcome.value as { base64: string };
	const zip = await JSZip.loadAsync(base64, { base64: true });
	// Legs of the lost move are in no file made for reading.
	expect(
		JSON.parse((await zip.file("records.json")?.async("string")) ?? ""),
	).toEqual(JSON.parse(JSON.stringify(rows)));
	expect(await zip.file("expenses.csv")?.async("string")).toContain("Lunch");
});

describe("only what the person saw is sent", () => {
	it("a change made since then stops it, and the vault stays", async () => {
		const { w, phone } = await gaveUp();
		const seen = await look(w, phone);
		// The lost record stays lost: only what goes back is not the same.
		const client = protectedClient(w.api, phone.store, {
			...stamps,
			now: () => new Date(),
		});
		await client.accounts.create(
			{ name: "New", type: "CASH", currency: "ARS", balance: "5" },
			{ context: { idempotencyKey: randomUUID() } },
		);
		expect(await turnOffWithout(partsOf(w, phone), seen.digest)).toEqual({
			ok: false,
			nothingSent: true,
			reason: "changed",
		});
		expect(await phone.store.period.owed()).toHaveLength(1);
		expect(await stateOf(w.userId)).toBe("ON");
		expect(
			await adminDb.protectionRestoreRow.count({ where: { userId: w.userId } }),
		).toBe(0);
	});

	it("once the lost record is back there is nothing to leave out, and the ordinary turn-off works", async () => {
		const { w, phone } = await gaveUp();
		// The phone that has a copy wakes up and puts it back.
		for (let n = 0; n < 2; n++) await w.a.store.sync();
		await openTransactionsEnded();
		expect(await previewWithout(partsOf(w, phone))).toEqual({
			ok: false,
			reason: "changed",
		});
		expect(await ordinary(w, phone)).toEqual({ ok: true });
		expect(await figuresOf(w)).toMatchObject({ netWorth: WORTH });
	});
});

describe("the rows that hold the budget together", () => {
	/** The records of these tables are lost, and the person gave them up. */
	async function losing(...tables: string[]) {
		const w = await world();
		const { rows } = await remainingIn(w.a.host, w.a.cache);
		const ids = rows.flatMap(({ table, row }) =>
			tables.includes(table) ? [w.idOf(table, String(row.id))] : [],
		);
		for (const id of ids) await w.damage(id);
		const phone = await w.late();
		await phone.store.sync();
		for (const id of ids) await phone.store.discard(id, "altered");
		await phone.store.sync();
		await openTransactionsEnded();
		return { w, phone, lost: ids.length };
	}

	it("a lost first period is made again in the person's own rate type, and no figure moves", async () => {
		const { w, phone } = await losing("BookPeriod", "BudgetMember");
		const seen = await endWithout(w, phone);
		expect(seen.diff.changes).toEqual([]);
		expect(seen.diff.unchanged).toHaveLength(3);
		expect(
			await adminDb.bookPeriod.findMany({
				where: { book: { createdById: w.userId } },
				select: { rateType: true },
			}),
		).toEqual([{ rateType: "blue" }]);
	});

	it("a lost budget is named, and nothing is said of what Budget will show", async () => {
		const { w, phone, lost } = await losing("BudgetBook", "User");
		expect(lost).toBe(2);
		const seen = await look(w, phone);
		expect(seen).toMatchObject({ losesBudget: true, losesSettings: true });
		const ids = [
			...seen.diff.changes,
			...seen.diff.unchanged,
			...seen.diff.unavailable,
		].map(({ id }) => id);
		expect(ids.sort()).toEqual(["netWorth", "spent"]);
		expect(await turnOffWithout(partsOf(w, phone), seen.digest)).toEqual({
			ok: true,
		});
		expect(await figuresOf(w)).toMatchObject({ netWorth: WORTH });
		expect(
			await adminDb.budgetBook.count({ where: { createdById: w.userId } }),
		).toBe(0);
	});
});

describe("nothing left to read", () => {
	it("is refused with the vault untouched, and the account can still be deleted", async () => {
		const w = await world();
		for (const { id } of await adminDb.vaultRecord.findMany({
			where: { userId: w.userId },
			select: { id: true },
		}))
			await w.damage(id);
		const phone = await w.late();
		const held = await adminDb.vaultRecord.count({
			where: { userId: w.userId },
		});
		expect(await ordinary(w, phone)).toMatchObject({ without: true });
		for (const refused of [
			await previewWithout(partsOf(w, phone)),
			await turnOffWithout(partsOf(w, phone), "any"),
		])
			expect(refused).toMatchObject({ ok: false, reason: "nothing_left" });
		expect(await stateOf(w.userId)).toBe("ON");
		expect(
			await adminDb.vaultRecord.count({ where: { userId: w.userId } }),
		).toBe(held);

		await w.api.account.delete(
			{ password: secretOf(w.userId) },
			{ context: { idempotencyKey: randomUUID() } },
		);
		expect(await adminDb.user.count({ where: { id: w.userId } })).toBe(0);
		expect(
			await adminDb.vaultRecord.count({ where: { userId: w.userId } }),
		).toBe(0);
	});
});

it("a turn-off another phone made without some records is not taken for this one's own", async () => {
	const { w, phone } = await gaveUp();
	const other = await w.late();
	await other.store.sync();
	const mine = await look(w, phone);
	const theirs = await look(w, other);
	expect(await turnOffWithout(partsOf(w, other), theirs.digest)).toEqual({
		ok: true,
	});
	// The person has not been told yet that this phone may have more.
	expect(await turnOffWithout(partsOf(w, phone), mine.digest)).toEqual({
		ok: false,
		reason: "server_incomplete",
	});
});

describe("a lost answer", () => {
	it("ends well: the phone reads its own receipt, in the same run and after a restart", async () => {
		for (const isCut of [false, true]) {
			const { w, phone } = await gaveUp();
			const { digest } = await look(w, phone);
			// What waits in the outbox goes to the server after: it stops nothing.
			const parts = () => partsOf(w, phone, { unsent: async () => 1 });
			// The commit arrives. Its answer does not, and with a cut nothing after it does.
			let gone = false;
			w.net.after = (request) => {
				if (request.url.endsWith("/protection/off")) gone = true;
				if (gone && (isCut || request.url.endsWith("/protection/off")))
					throw new TypeError("Network request failed");
			};
			const result = await turnOffWithout(parts(), digest);
			w.net.after = undefined;
			expect(await stateOf(w.userId)).toBe("OFF");
			expect(result).toEqual(
				isCut ? { ok: false, reason: "offline" } : { ok: true },
			);
			if (!isCut) continue;
			expect(await markerOf(phone.actions).get()).toMatchObject({
				flow: "off",
				sent: expect.any(String),
			});
			// By itself it follows nothing. The person's word ends it.
			expect(await ordinary(w, phone)).toMatchObject({
				ok: false,
				reason: "server_incomplete",
			});
			expect(await turnOffWithout(parts(), digest)).toEqual({
				ok: true,
			});
		}
	});
});
