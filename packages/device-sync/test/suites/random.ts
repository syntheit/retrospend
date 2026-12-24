/**
 * Many random days of two phones: writes, edits, deletes, undos and jobs mixed
 * with syncs, crashes, lost answers and offline spells. At the end both phones
 * and the vault hold the same rows, and those rows are what the actions give
 * when they run once each, one after another, in the order the server took them.
 */
import { expect, it } from "vitest";
import type { PrismaClient } from "~prisma";
import { headId, openWire } from "../../src/records";
import type {
	Action,
	DeviceDb,
	Outcome,
	ProtectedStore,
} from "../../src/types";
import { fullRow, newDeviceDb } from "../fake-db";
import { fakeHandlers } from "../fake-handlers";
import { Crash, type NewWorld, ok, type Phone, p, type World } from "../world";

/** mulberry32: a round is made again from its number. */
function dice(seed: number) {
	let a = seed;
	const next = () => {
		a = (a + 0x6d2b79f5) | 0;
		let t = Math.imul(a ^ (a >>> 15), 1 | a);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
	return {
		chance: (odds: number) => next() < odds,
		below: (n: number) => Math.floor(next() * n),
		pick: <T>(list: readonly T[]): T =>
			list[Math.floor(next() * list.length)] as T,
	};
}

/** What the test knows about an action beyond its input. */
interface Told {
	action: Action;
	/** An edit of one field: what the person saw there before. */
	edit?: { field: "title" | "amount" | "location"; was: unknown };
	/** An undo: the action whose token it carries. */
	undoes?: string;
}
type Expense = Record<"title" | "amount" | "location" | "date", unknown> & {
	id: string;
};

const input = (row: Expense) => ({
	id: row.id,
	title: row.title,
	amount: row.amount,
	currency: "ARS",
	date: String(row.date).slice(0, 10),
	...(row.location ? { location: row.location } : {}),
});

/** The model: the actions one by one on one database, with the edit rule written out for one field. */
async function serial(w: World, order: readonly Told[]) {
	const db: DeviceDb = newDeviceDb();
	db.load(w.shared);
	const start = db.begin();
	db.load(w.rows.map((r) => ({ table: r.table, id: "", row: r.row })));
	const client = db.client as PrismaClient;
	const came = new Map<string, Outcome>();
	/** When each field of each expense was last changed, by anything. */
	const changed = new Map<string, string>();
	for (const { action, edit, undoes } of order) {
		let given = action.input;
		if (edit) {
			const { id } = action.input as { id: string };
			const stored = await client.expense.findUniqueOrThrow({ where: { id } });
			const row = fullRow("Expense", stored) as unknown as Expense;
			const mine = (action.input as Expense)[edit.field];
			const theirsIsLater =
				row[edit.field] !== edit.was &&
				(changed.get(`${id}:${edit.field}`) ?? "") > action.at;
			given = input(theirsIsLater ? row : { ...row, [edit.field]: mine });
		}
		if (undoes) {
			const target = came.get(undoes);
			given = { token: target?.ok && (target.value as { undo: string }).undo };
		}
		const tx = db.begin();
		const out = await fakeHandlers.run(db, {
			...action,
			input: given,
			userId: w.userId,
			timeZone: "America/Argentina/Buenos_Aires",
		});
		ok(out);
		came.set(action.key, out);
		for (const { table, id, before, after } of db.changesSince(tx)) {
			if (table !== "Expense") continue;
			for (const field of ["title", "amount", "location"])
				if (before && after && before[field] !== after[field])
					changed.set(`${id}:${field}`, action.at);
				else if (!before || !after) changed.delete(`${id}:${field}`);
		}
		tx.commit();
	}
	return db
		.changesSince(start)
		.filter(
			(c) => c.after && !["BudgetDirty", "IdempotencyKey"].includes(c.table),
		)
		.map(({ table, after }) => ({ table, row: after }));
}

const byId = (rows: readonly { table: string; row: unknown }[]) =>
	Object.fromEntries(
		rows.map(({ table, row }) => [`${table}:${(row as Expense).id}`, row]),
	);

/** What may go wrong around the phones, beside crashes and lost answers. */
interface Weather {
	/** The feed held back, caches cleared, a second opener, new rates. */
	storms: boolean;
	/** The server restored from an older copy: rows are lost, and the person decides. */
	restores: boolean;
}

async function round(
	w: World,
	seed: number,
	{ storms, restores }: Weather,
): Promise<void> {
	const { chance, below, pick } = dice(seed);
	const phones = await w.phones(2);
	const told = new Map<string, Told>();
	const answered = new Set<string>();
	/** Expenses made, by the action's key. */
	const created = new Map<string, string>();
	/** What the server took, in its order. */
	const order: string[] = [];
	const head = headId(p, w.keys);
	let serialNumber = 0;
	let calm = false;

	for (const phone of phones)
		phone.faults.writes = async (batch) => {
			if (!calm && chance(0.1)) throw new Error("offline");
			await w.vault.writes(batch);
			const sealed = batch.writes.find((x) => x.id === head);
			const opened = openWire(p, w.keys, {
				id: head,
				collectionId: "",
				entity: 0,
				version: (sealed?.baseVersion ?? 0) + 1,
				ciphertext: sealed?.ciphertext ?? null,
				deletedAt: null,
			});
			const name = (await phone.actions.get("phone")) as string;
			const id =
				"payload" in opened &&
				(opened.payload.phones as Record<string, string>)[name];
			const { settles } = JSON.parse(
				(await phone.actions.get(`batch:${id}`)) as string,
			) as {
				settles: { key: string; outcome?: Outcome }[];
			};
			order.push(...settles.flatMap((s) => (s.outcome ? [s.key] : [])));
			if (!calm && chance(0.15)) throw new Error("the connection dropped");
			return {};
		};

	/** Runs a step the app may die in, then starts the app again. */
	const step = async <T>(
		phone: Phone,
		work: () => Promise<T>,
	): Promise<T | undefined> => {
		phone.faults.crashIn = chance(0.15) ? below(9) : undefined;
		let result: T | undefined;
		const armed = phone.faults.crashIn !== undefined;
		try {
			result = await work();
		} catch (error) {
			if (!(error instanceof Crash)) throw error;
		}
		if (armed && phone.faults.crashIn === undefined) {
			await phone.restart();
			return undefined;
		}
		phone.faults.crashIn = undefined;
		return result;
	};
	const undos = new Map<Phone, { key: string; undo: string }[]>(
		phones.map((x) => [x, []]),
	);

	const act = async (phone: Phone, through?: ProtectedStore) => {
		const n = ++serialNumber;
		const expenses = Object.values(await phone.rows())
			.filter((r) => r.table === "Expense")
			.map((r) => (r.row as Expense).id);
		const kind = pick([
			"create",
			"create",
			"edit",
			"edit",
			"edit",
			"delete",
			"move",
			"transfer",
			"undo",
			"post",
		]);
		const last = kind === "undo" ? undos.get(phone)?.pop() : undefined;
		let made: Told;
		if (kind === "edit" && expenses.length > 0) {
			const id = pick(expenses);
			const seen = await phone.store.read({
				route: ["test", "expense"],
				input: { id },
			});
			if (!seen.ok) return;
			const row = seen.value as Expense;
			const field = pick(["title", "amount", "location"] as const);
			const value = field === "amount" ? String(1000 + n) : `${field} ${n}`;
			made = {
				action: w.action("expenses.update", input({ ...row, [field]: value })),
				edit: { field, was: row[field] },
			};
		} else if (kind === "delete" && expenses.length > 0)
			made = {
				action: w.action("expenses.delete", { params: { id: pick(expenses) } }),
			};
		else if (kind === "move")
			made = {
				action: w.action("budget.move", {
					id: `move-${n}`,
					fromEnvelopeId: pick([w.id.food, w.id.fun]),
					toEnvelopeId: pick([w.id.food, w.id.fun]),
					amount: String(10 + below(60)),
				}),
			};
		else if (kind === "transfer")
			made = {
				action: w.action("transfers.create", {
					from: w.id.cash,
					to: w.id.bank,
					amount: `${n}.25`,
				}),
			};
		else if (kind === "post")
			made = {
				action: w.action(
					"recurring.post",
					{ templateId: w.id.rent, due: "2026-12-24" },
					{ job: "post" },
				),
			};
		else if (last) {
			const { key, undo } = last;
			made = {
				action: w.action("expenses.undo", { token: undo }),
				undoes: key,
			};
		} else
			made = {
				action: w.action("expenses.create", {
					title: `new ${n}`,
					amount: `${n}.5`,
					currency: "ARS",
					date: "2026-12-24",
					accountId: pick([w.id.cash, w.id.bank]),
				}),
			};
		told.set(made.action.key, made);
		// The outbox asks again with the same key until it has an answer.
		let out: Outcome | undefined;
		while (!out)
			out = through
				? await through.write(made.action)
				: await step(phone, () => phone.store.write(made.action));
		if (!out.ok) return;
		answered.add(made.action.key);
		if (
			made.action.route[1] === "create" &&
			made.action.route[0] === "expenses"
		)
			created.set(
				made.action.key,
				(out.value as { expense: { id: string } }).expense.id,
			);
		const { undo } = out.value as { undo?: string };
		if (undo && !made.undoes)
			undos.get(phone)?.push({ key: made.action.key, undo });
	};

	/** What is on no phone and not on the server any more cannot come back: a restore, then a cleared cache. */
	const forgetLost = async () => {
		const wires = await w.pulled();
		const held = JSON.stringify([
			wires.map((wire) => openWire(p, w.keys, wire)),
			await Promise.all(phones.map((x) => x.rows())),
		]);
		const waiting = JSON.stringify(await Promise.all(phones.map(unsent)));
		for (const [key, id] of created)
			if (!held.includes(id) && !waiting.includes(key)) created.delete(key);
	};
	let release: (() => Promise<void>) | null = null as
		| (() => Promise<void>)
		| null;
	let backup = await w.pulled();
	const events = [
		async () => {
			release ??= await w.backend.hold();
		},
		async () => {
			await release?.();
			release = null;
		},
		async (phone: Phone) => {
			await phone.wipeCache();
			if (restores) await forgetLost();
		},
		async () => w.rate(String(1000 + below(500))),
		// The background task, beside the app: it writes, and tries to sync too.
		async (phone: Phone) => {
			const task = await phone.second();
			await Promise.all([act(phone, task), task.sync(), phone.sync()]);
			await act(phone);
			await task.sync();
		},
		async () => {
			if (!restores) return;
			// A restored server has no transaction open.
			await release?.();
			release = null;
			if (chance(0.5)) backup = await w.pulled();
			else {
				await w.restore(backup);
				await forgetLost();
			}
		},
	];

	for (let n = 0; n < 24; n++) {
		const [phone, other] = chance(0.5) ? phones : [phones[1], phones[0]];
		if (storms && chance(0.25)) await pick(events)(phone);
		else if (chance(0.6)) await act(phone);
		else if (chance(0.3)) {
			// The app may die in the write while its sync is under way.
			const syncing = phone.sync().catch((error) => {
				if (!(error instanceof Crash)) throw error;
			});
			await Promise.all([syncing, other.sync(), act(phone)]);
		} else await step(phone, () => phone.sync());
		if (restores) continue;
		// Never a word against the server: only what the two phones did to each other.
		for (const one of phones)
			for (const { kind } of await one.issues())
				expect(["refused", "overwritten"]).toContain(kind);
	}
	calm = true;
	await release?.();
	if (restores) await decide(phones);
	for (const phone of [...phones, ...phones, ...phones])
		expect(await phone.sync()).toMatchObject({ status: "ok" });

	const vault = await (await w.fresh()).rows();
	for (const phone of phones) expect(await phone.rows()).toEqual(vault);
	if (restores) {
		// What the server lost comes back from the phones, or is listed.
		const here = JSON.stringify(vault);
		const kept = JSON.stringify(
			(await Promise.all(phones.map((x) => x.issues()))).flat(),
		);
		const gone = new Set(
			[...told.values()].flatMap(({ action, undoes }) =>
				action.route[1] === "delete"
					? [(action.input as { params: { id: string } }).params.id]
					: undoes
						? [undoes]
						: [],
			),
		);
		for (const [key, id] of created)
			if (!gone.has(key) && !gone.has(id))
				expect(here.includes(id) || kept.includes(key), key).toBe(true);
		return;
	}
	// Each action once, and none lost: sent, listed, undone or a job another phone did.
	expect(new Set(order).size).toBe(order.length);
	const listed = (await Promise.all(phones.map((x) => x.issues())))
		.flat()
		.flatMap((i) => (i.kind === "refused" ? [i.id] : []));
	const undone = [...told.values()].flatMap(({ undoes, action }) =>
		undoes && answered.has(action.key) ? [undoes, action.key] : [],
	);
	const jobs = [...told.values()].flatMap(({ action }) =>
		action.job ? [action.key] : [],
	);
	const known = new Set([...order, ...listed, ...undone, ...jobs]);
	expect([...answered].filter((key) => !known.has(key))).toEqual([]);
	for (const key of listed) expect(order).not.toContain(key);
	const model = await serial(
		w,
		order.map((key) => told.get(key) as Told),
	);
	expect(byId(Object.values(vault))).toEqual(byId(model));
}

/** The actions a phone has not sent, or keeps as refused, as they are stored. */
async function unsent(phone: Phone): Promise<string[]> {
	const keys = [
		...(await phone.actions.keys("action:")),
		...(await phone.actions.keys("issue:")),
	];
	const all = await Promise.all(keys.map((key) => phone.actions.get(key)));
	return all.filter((v): v is string => v !== null && !v.includes('"sentAt"'));
}

/** After a restore: the first phone sends back all it has, then the other what is still missing. */
async function decide(phones: readonly Phone[]) {
	for (let n = 0; n < 4; n++)
		for (const phone of phones) {
			await phone.sync();
			// After a cleared cache there may be no copy to send: then the server's.
			const sends = phone === phones[0] && n < 2;
			for (const { id, kind } of await phone.issues())
				if (kind === "missing" || (kind === "older" && sends))
					await phone.store.retry(id);
				else if (kind !== "refused" && kind !== "overwritten")
					await phone.store.discard(id);
			await phone.sync();
		}
}

export function randomSuite(newWorld: NewWorld, rounds: number) {
	const run = async (weather: Weather) => {
		for (let seed = 1; seed <= rounds; seed++) {
			const w = await newWorld();
			try {
				await round(w, seed, weather);
			} catch (error) {
				throw new Error(`Round ${seed} failed`, { cause: error });
			}
		}
	};
	const once =
		"end with the same rows, equal to one serial order of the actions";
	it(
		`random runs of two phones ${once}`,
		() => run({ storms: false, restores: false }),
		600_000,
	);
	it(
		`random runs with a feed held back, cleared caches, a second opener and new rates ${once}`,
		() => run({ storms: true, restores: false }),
		600_000,
	);
	it(
		"random runs with restores end with the same rows on every phone, and no expense lost without a word",
		() => run({ storms: true, restores: true }),
		600_000,
	);
}
