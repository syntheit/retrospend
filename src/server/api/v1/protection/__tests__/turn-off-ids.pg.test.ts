/**
 * What a row sent back may name outside its foreign keys. The cases are the
 * list itself (api-contract, protection/row-ids.ts, held to the inventory by
 * row-ids.test.ts): another person's id at every path of every column, each
 * refused, with protection still on. An id nobody has anymore is history and
 * comes back.
 */
import { randomUUID } from "node:crypto";
import {
	recordSpec,
	SEALED_COLUMNS,
	SEALED_TABLES,
	type SealedTable,
} from "@retrospend/api-contract/protection-inventory";
import {
	type IdTarget,
	ROW_IDS,
} from "@retrospend/api-contract/protection-row-ids";
import type {
	WireRecord,
	WireValue,
} from "@retrospend/api-contract/protection-rows";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import {
	addKeys,
	cleanUpKeys,
	type FullAccount,
	fullAccount,
} from "~/server/services/protection/switch-test-support";
import {
	dropParityRates,
	type RateSeed,
	seedParityRates,
} from "~/test/parity/rates";
import { adminDb, call } from "../../core/__tests__/harness";
import { newPhone, type Phone, protect, stage, turnOff } from "./switch-phone";

vi.setConfig({ testTimeout: 240_000, hookTimeout: 240_000 });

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

/** The smallest value with `id` at `path`. */
function valueWith(path: string, id: string): WireValue {
	return (path.match(/[^.[\]]+|\[\]/g) ?? []).reduceRight<WireValue>(
		(inner, step) =>
			step === "[]"
				? [inner]
				: step === "{}"
					? { [id]: id }
					: { [step === "*" ? "some-key" : step]: inner },
		id,
	);
}

let rates: RateSeed;
let account: FullAccount;
let other: FullAccount;
let phone: Phone;
let rows: WireRecord[];

beforeAll(async () => {
	rates = await seedParityRates(30);
	other = await fullAccount(21);
	account = await fullAccount(22);
	const { userId } = account.ledger;
	await addKeys(userId);
	phone = await newPhone(userId);
	rows = await protect(phone);
	await stage(phone, rows);
});
afterAll(async () => {
	await dropParityRates(rates);
	await cleanUpKeys();
});

/** An id of the other person in the target's table. */
async function foreignId(target: IdTarget): Promise<string> {
	const { userId, bookId } = other.ledger;
	if (target === "ProjectParticipant") return other.links.bobMembershipId;
	const spec: SealedTable = SEALED_TABLES[target];
	const [row] = await adminDb.$queryRawUnsafe<{ id: string }[]>(
		`SELECT "id" FROM "${spec.table}" WHERE "${spec.owner === "book" ? "bookId" : "userId"}" = $1 ORDER BY "id" LIMIT 1`,
		spec.owner === "book" ? bookId : userId,
	);
	if (!row) throw new Error(`the other account has no ${target}`);
	return row.id;
}

const drop = () =>
	call("/me/protection/off/rows", {
		method: "DELETE",
		headers: phone.headers,
		idempotent: true,
	});

/** Turns off with one column of one row changed, then stages that row as it was. */
async function withValue(column: string, value: WireValue) {
	const [model, name = ""] = column.split(".");
	const was = rows.find((r) => r.table === model) as WireRecord;
	const now = { ...was, row: { ...was.row, [name]: value } };
	const sent = rows.map((r) => (r === was ? now : r));
	// A row under another key does not replace the one it came from.
	const other = recordSpec(was.table).key.includes(name);
	if (other) await drop();
	await stage(phone, other ? sent : [now]);
	const res = await turnOff(phone, sent);
	const body = (await res.json()) as { code?: string; reason?: string };
	if (res.status !== 200) {
		if (other) await drop();
		await stage(phone, other ? rows : [was]);
	}
	return { status: res.status, reason: body.reason };
}

it("refuses another person's id at every path of a row a person can edit", async () => {
	const accepted: string[] = [];
	for (const [column, { paths, history }] of Object.entries(ROW_IDS)) {
		if (history) continue;
		for (const [path, named] of Object.entries(paths))
			for (const target of [named].flat()) {
				const value = valueWith(path, await foreignId(target as IdTarget));
				const answer = await withValue(column, value);
				if (answer.status !== 400 || answer.reason !== "rows_invalid")
					accepted.push(
						`${column} ${path} ${target}: ${answer.status} ${answer.reason}`,
					);
			}
	}
	expect(accepted).toEqual([]);
	const user = await adminDb.user.findUniqueOrThrow({
		where: { id: account.ledger.userId },
		select: { protectionState: true },
	});
	expect(user.protectionState).toBe("ON");
});

it("takes the person's own membership, an own row and an id nobody has anymore", async () => {
	const { table } = SEALED_COLUMNS.ProjectParticipant;
	// A membership with nothing chosen on it: it has no record of its own.
	const memberships = await adminDb.$queryRawUnsafe<{ id: string }[]>(
		`SELECT "id" FROM "${table}" WHERE "participantId" = $1`,
		account.ledger.userId,
	);
	const sent = rows.map((r) => r.row.id);
	const plain = memberships.find((m) => !sent.includes(m.id));
	expect(plain).toBeDefined();
	const before = {
		links: [
			{
				categoryId: account.ledger.categoryIds[0] as string,
				from: account.ledger.envelopeIds[0] as string,
				to: null,
			},
			{ categoryId: randomUUID(), from: null, to: null },
		],
		movementIds: [randomUUID()],
		routes: [plain?.id as string],
		groupMains: [],
	};
	expect(await withValue("EnvelopeChange.before", before)).toMatchObject({
		status: 200,
	});
	const stored = await adminDb.envelopeChange.findFirstOrThrow({
		where: { bookId: account.ledger.bookId },
		select: { before: true },
	});
	expect(stored.before).toEqual(before);
	expect((await call("/budget/month", { headers: phone.headers })).status).toBe(
		200,
	);
});

it("takes history that names another person's rows, and the undo of it changes none of them", async () => {
	const { ledger } = await fullAccount(23);
	const { userId, bobId, bobCategory, envelopeIds, bookId } = ledger;
	const [mine = ""] = envelopeIds.slice(1);
	await addKeys(userId);
	// The person may write Bob's membership here: only the undo stands before it.
	const project = await adminDb.project.create({
		data: {
			name: "Trip",
			createdById: userId,
			participants: {
				create: [
					{ participantType: "user", participantId: userId, role: "ORGANIZER" },
					{ participantType: "user", participantId: bobId, role: "EDITOR" },
				],
			},
		},
		include: { participants: true },
	});
	const bobs = project.participants.find((p) => p.participantId === bobId)
		?.id as string;
	const foreign = {
		envelope: await foreignId("Envelope"),
		group: await foreignId("EnvelopeGroup"),
		expense: await foreignId("Expense"),
	};
	const owner = await newPhone(userId);
	await call("/budget/month", { headers: owner.headers });
	const sealed = await protect(owner);

	const id = randomUUID();
	const change = sealed.find((r) => r.table === "EnvelopeChange") as WireRecord;
	const planted: WireRecord = {
		...change,
		row: {
			...change.row,
			id,
			kind: "ARCHIVE",
			envelopeId: mine,
			previousName: null,
			before: {
				links: [{ categoryId: bobCategory, from: mine, to: null }],
				movementIds: [],
				routes: [bobs],
				groupMains: [foreign.group],
			},
			createdAt: "2027-01-01T00:00:00.000Z",
			undoneAt: null,
		},
	};
	const sent = sealed
		.map((r): WireRecord => {
			if (r.table === "Envelope" && r.row.id === mine)
				return {
					...r,
					row: { ...r.row, archivedAt: "2026-12-01T00:00:00.000Z" },
				};
			if (r.table !== "MonthClose") return r;
			const summary = r.row.summary as { [key: string]: WireValue };
			return {
				...r,
				row: {
					...r.row,
					summary: {
						...summary,
						links: { [bobCategory]: foreign.envelope },
					},
					checkpoint: valueWith("approximate[].rowId", foreign.expense),
					recalc: valueWith("envelopes[].id", foreign.envelope),
				},
			};
		})
		.concat(planted);
	/** Everything of the two others that the planted ids could reach, as text. */
	const others = async () => {
		const rows = await Promise.all([
			adminDb.$queryRaw`SELECT p::text FROM "project_participant" p WHERE "id" = ${bobs}`,
			adminDb.$queryRaw`SELECT c::text FROM "category" c WHERE "id" = ${bobCategory}`,
			adminDb.$queryRaw`SELECT e::text FROM "envelope" e WHERE "id" = ${foreign.envelope}`,
			adminDb.$queryRaw`SELECT g::text FROM "envelope_group" g WHERE "id" = ${foreign.group}`,
			adminDb.$queryRaw`SELECT x::text FROM "expense" x WHERE "id" = ${foreign.expense}`,
			adminDb.$queryRaw`SELECT l::text FROM "envelope_category" l WHERE "categoryId" = ${bobCategory} ORDER BY 1`,
		]);
		return JSON.stringify(rows);
	};
	const before = await others();
	await stage(owner, sent);
	const off = await turnOff(owner, sent);
	expect(off.status, await off.text()).toBe(200);
	const undo = await call(`/budget/changes/${id}/undo`, {
		method: "POST",
		headers: owner.headers,
		idempotent: true,
		body: { id },
	});
	expect(undo.status, await undo.text()).toBe(200);
	// It did its work on the person's own envelope.
	expect(
		await adminDb.envelope.findUniqueOrThrow({
			where: { id: mine },
			select: { archivedAt: true, bookId: true },
		}),
	).toEqual({ archivedAt: null, bookId });
	expect(await others()).toBe(before);
});
