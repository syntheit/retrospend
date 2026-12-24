/**
 * The web's undo of a shared edit carries the stamp that edit left. A newer
 * edit (a split-only one too), or an answer from a person on it, makes the
 * undo refused on apply and on preview: the row keeps what it has and nothing
 * is queued to tell anyone. An allowed one puts a removed person's share back
 * as it was, from what the server recorded. ARS home, a split with Bob.
 */
import { randomUUID } from "node:crypto";
import { contract } from "@retrospend/api-contract";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { call, expectBody } from "~/server/api/v1/core/__tests__/harness";
import { seedArsRates } from "~/server/services/accounts/test-fixtures";
import { revertSharedExpense } from "~/server/services/entry/guarded.mutation";
import { updateSharedExpense } from "~/server/services/entry/shared.mutation";
import { forUser } from "~/server/services/preview";
import { answerShareMutation } from "~/server/services/shared-expenses/answer-share.mutation";
import { adminDb, fixtureDb } from "~/test/pg-harness";
import { DAY, makeWorld, type World } from "./expense-write-kit";

vi.mock("next/headers", () => ({
	headers: async () => new Headers(),
	cookies: async () => ({ get: () => undefined }),
}));

const c = contract["shared-expenses"];

beforeAll(seedArsRates);

let w: World;
beforeAll(async () => {
	w = await makeWorld();
});

const REFUSED = {
	code: "CONFLICT",
	message: "This expense changed since. Undo is no longer safe.",
};
const who = (id: string) => ({
	participantType: "user" as const,
	participantId: id,
});

/** Mine and Bob's shares of an EXACT split; omitted for an even one. */
type Shares = readonly [number, number];
const people = (shares?: Shares) => [
	{ ...who(w.userId), ...(shares ? { shareAmount: shares[0] } : {}) },
	{ ...who(w.otherId), ...(shares ? { shareAmount: shares[1] } : {}) },
];

/** The form the Add sheet sends for an edit of a shared expense. */
const form = (
	id: string,
	description: string,
	amount = "9000",
	shares?: Shares,
) => ({
	id,
	amount,
	currency: "ARS",
	description,
	date: DAY,
	notes: null,
	projectId: null,
	paidBy: who(w.userId),
	splitWith: people(shares),
	splitMode: shares ? ("EXACT" as const) : ("EQUAL" as const),
});

async function addShared(description: string, shares?: Shares) {
	const {
		id: _id,
		notes: _n,
		projectId: _p,
		...rest
	} = form("unused", description, "9000", shares);
	const created = await w.callers.entry.shared.create.save({
		...rest,
		id: randomUUID(),
	} as never);
	return created.value.id;
}

const stored = (id: string) =>
	adminDb.sharedTransaction.findUniqueOrThrow({ where: { id } });

const undoOf = (saved: {
	value: { restore: object; updatedAt: string | null };
}) =>
	({
		...saved.value.restore,
		expectedUpdatedAt: saved.value.updatedAt,
	}) as never;

describe("the web's revert of a shared edit", () => {
	it("is refused once a newer edit landed, changes nothing and queues no notice", async () => {
		const { entry } = w.callers;
		const id = await addShared("Cena");
		const first = await entry.shared.update.save(form(id, "Cena B"));
		await entry.shared.update.save(form(id, "Cena C", "9500"));
		const before = await stored(id);

		// The refusal throws before the write, so nothing is ever queued to send.
		const queued: (() => Promise<void>)[] = [];
		await expect(
			forUser(w.userId).apply(revertSharedExpense, {
				...(undoOf(first) as object),
				notify: queued,
			} as never),
		).rejects.toMatchObject(REFUSED);
		expect(queued).toEqual([]);
		await expect(entry.shared.revert.save(undoOf(first))).rejects.toMatchObject(
			REFUSED,
		);
		await expect(
			entry.shared.revert.preview(undoOf(first)),
		).rejects.toMatchObject(REFUSED);

		expect(await stored(id)).toEqual(before);
		expect(before.description).toBe("Cena C");
		expect(Number(before.amount)).toBe(9500);
	});

	it("queues the notice when the revert is allowed", async () => {
		// The control for the test above: the same call queues when it goes through.
		const id = await addShared("Cena");
		const saved = await w.callers.entry.shared.update.save(
			form(id, "Cena B", "9600"),
		);
		const queued: (() => Promise<void>)[] = [];
		await forUser(w.userId).apply(revertSharedExpense, {
			...(undoOf(saved) as object),
			notify: queued,
		} as never);
		expect(queued.length).toBeGreaterThan(0);
	});

	it("is refused after a split-only edit, which changes no column of the row itself", async () => {
		const { entry } = w.callers;
		const id = await addShared("Cena", [4000, 5000]);
		const first = await entry.shared.update.save(
			form(id, "Cena B", "9000", [4000, 5000]),
		);
		const stamped = await stored(id);
		await new Promise((r) => setTimeout(r, 20));
		await entry.shared.update.save(form(id, "Cena B", "9000", [3000, 6000]));

		const after = await stored(id);
		expect(after.updatedAt.getTime()).toBeGreaterThan(
			stamped.updatedAt.getTime(),
		);
		await expect(entry.shared.revert.save(undoOf(first))).rejects.toMatchObject(
			REFUSED,
		);
		await expect(
			entry.shared.revert.preview(undoOf(first)),
		).rejects.toMatchObject(REFUSED);
		const shares = await adminDb.splitParticipant.findMany({
			where: { transactionId: id },
			orderBy: { shareAmount: "asc" },
		});
		expect(shares.map((p) => Number(p.shareAmount))).toEqual([3000, 6000]);
	});

	it("is refused when it would change the amount after a person on it answered, and their answer stays", async () => {
		const { entry } = w.callers;
		const id = await addShared("Cena");
		const saved = await entry.shared.update.save(form(id, "Cena B", "9600"));
		// A project that asks for approval leaves Bob's share pending; a standalone
		// expense auto-accepts it, which is not an answer.
		await adminDb.splitParticipant.updateMany({
			where: { transactionId: id, participantId: w.otherId },
			data: { verificationStatus: "PENDING", verifiedAt: null },
		});
		// A project that asks for approval leaves Bob's share pending; a standalone
		// expense auto-accepts it, which is not an answer.
		await adminDb.splitParticipant.updateMany({
			where: { transactionId: id, participantId: w.otherId },
			data: { verificationStatus: "PENDING", verifiedAt: null },
		});
		await forUser(w.otherId).apply(answerShareMutation, {
			transactionId: id,
			answer: "accept",
		});
		const answered = await stored(id);
		const refusal = {
			code: "CONFLICT",
			message:
				"Someone already answered this expense, so this edit cannot be undone.",
		};

		await expect(entry.shared.revert.save(undoOf(saved))).rejects.toMatchObject(
			refusal,
		);
		await expect(
			entry.shared.revert.preview(undoOf(saved)),
		).rejects.toMatchObject(refusal);

		expect(await stored(id)).toEqual(answered);
		expect(answered.description).toBe("Cena B");
		const bob = await adminDb.splitParticipant.findFirstOrThrow({
			where: { transactionId: id, participantId: w.otherId },
		});
		expect(bob.verificationStatus).toBe("ACCEPTED");
	});

	const bobsStatus = async (id: string) =>
		(
			await adminDb.splitParticipant.findFirstOrThrow({
				where: { transactionId: id, participantId: w.otherId },
			})
		).verificationStatus;
	/** Bob's share waits for an answer (a project that asks), then he accepts. */
	async function bobAccepts(id: string) {
		await adminDb.splitParticipant.updateMany({
			where: { transactionId: id, participantId: w.otherId },
			data: { verificationStatus: "PENDING", verifiedAt: null },
		});
		await forUser(w.otherId).apply(answerShareMutation, {
			transactionId: id,
			answer: "accept",
		});
	}

	it("undoes a text-only edit after a person answered, and leaves their answer", async () => {
		const { entry } = w.callers;
		const id = await addShared("Cena");
		await bobAccepts(id);
		const saved = await entry.shared.update.save(form(id, "Cenaa typo"));
		expect(await bobsStatus(id)).toBe("ACCEPTED");

		await entry.shared.revert.preview(undoOf(saved));
		await entry.shared.revert.save(undoOf(saved));
		expect((await stored(id)).description).toBe("Cena");
		expect(await bobsStatus(id)).toBe("ACCEPTED");
	});

	it("undoes an amount edit nobody has answered yet", async () => {
		const { entry } = w.callers;
		const id = await addShared("Cena");
		const saved = await entry.shared.update.save(form(id, "Cena", "9600"));
		await entry.shared.revert.save(undoOf(saved));
		const back = await stored(id);
		expect(Number(back.amount)).toBe(9000);
	});

	it("puts the old values back for the latest edit, and its preview writes nothing", async () => {
		const { entry } = w.callers;
		const id = await addShared("Cena");
		const saved = await entry.shared.update.save(form(id, "Cena B", "9600"));
		const undo = undoOf(saved);

		const preview = await entry.shared.revert.preview(undo);
		expect(preview.value.id).toBe(id);
		expect((await stored(id)).description).toBe("Cena B");

		const done = await entry.shared.revert.save(undo);
		const back = await stored(id);
		expect(back.description).toBe("Cena");
		expect(Number(back.amount)).toBe(9000);
		// The undo leaves its own stamp, for a client that watches the row.
		expect(done.value.updatedAt).toBe(back.updatedAt.toISOString());
	});

	it("is not accepted without a stamp", async () => {
		const { entry } = w.callers;
		const id = await addShared("Cena");
		const saved = await entry.shared.update.save(form(id, "Cena B"));
		await expect(
			entry.shared.revert.save(saved.value.restore as never),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		expect((await stored(id)).description).toBe("Cena B");
	});

	it("the edit hands back the stamp the row now has", async () => {
		const id = await addShared("Cena");
		const saved = await w.callers.entry.shared.update.save(form(id, "Cena B"));
		expect(saved.value.updatedAt).toBe(
			(await stored(id)).updatedAt.toISOString(),
		);
	});
});

/** The form for an edit that leaves only me on the split. */
const alone = (id: string) => ({
	...form(id, "Cena"),
	splitWith: [who(w.userId)],
});

/** Bob's share row as it is kept: what is Bob's own, and the amount. */
const bobsShare = async (id: string) => {
	const row = await adminDb.splitParticipant.findFirst({
		where: { transactionId: id, participantId: w.otherId },
	});
	return (
		row && {
			id: row.id,
			share: Number(row.shareAmount),
			categoryId: row.categoryId,
			categorySource: row.categorySource,
		}
	);
};

/** A split with Bob, who filed their share under their own category. */
async function addFiled() {
	const id = await addShared("Cena");
	await adminDb.splitParticipant.updateMany({
		where: { transactionId: id, participantId: w.otherId },
		data: { categoryId: w.other, categorySource: "USER" },
	});
	const before = await bobsShare(id);
	expect(before).toMatchObject({ share: 4500, categoryId: w.other });
	return { id, before };
}

describe("the undo of an edit that removed a person", () => {
	it("puts their share back with the same id, category and source, and shows the editor neither", async () => {
		const { entry } = w.callers;
		const { id, before } = await addFiled();
		const saved = await entry.shared.update.save(alone(id));
		expect(await bobsShare(id)).toBeNull();
		expect(JSON.stringify(saved)).not.toContain(w.other);
		expect(JSON.stringify(saved)).not.toContain(before?.id);

		await entry.shared.revert.preview(undoOf(saved));
		expect(await bobsShare(id)).toBeNull();
		await entry.shared.revert.save(undoOf(saved));
		expect(await bobsShare(id)).toEqual(before);
	});

	it("does the same through the API's undo token", async () => {
		const { id, before } = await addFiled();
		const headers = w.http;
		const edited = await call(`/shared-expenses/${id}`, {
			method: "PUT",
			headers,
			idempotent: true,
			body: {
				amount: "9000",
				currency: "ARS",
				description: "Cena",
				date: DAY,
				paidBy: { type: "user", id: w.userId },
				splitWith: [{ type: "user", id: w.userId }],
				splitMode: "EQUAL",
			},
		});
		const { undo } = await expectBody<{ undo: string }>(edited, c.update);
		expect(await bobsShare(id)).toBeNull();
		await expectBody(
			await call("/shared-expenses/undo", {
				method: "POST",
				headers,
				idempotent: true,
				body: { token: undo },
			}),
			c.undo,
		);
		expect(await bobsShare(id)).toEqual(before);
	});

	it("leaves a category deleted since off the share it puts back", async () => {
		const { entry } = w.callers;
		const id = await addShared("Cena");
		const gone = await fixtureDb.category.create({
			data: { userId: w.otherId, name: "Gone", color: "sky" },
		});
		await adminDb.splitParticipant.updateMany({
			where: { transactionId: id, participantId: w.otherId },
			data: { categoryId: gone.id, categorySource: "USER" },
		});
		const before = await bobsShare(id);
		const saved = await entry.shared.update.save(alone(id));
		await adminDb.category.delete({ where: { id: gone.id } });
		await entry.shared.revert.save(undoOf(saved));
		expect(await bobsShare(id)).toEqual({
			...before,
			categoryId: null,
			categorySource: null,
		});
	});

	it("takes the old rows only from the server's record of that expense", async () => {
		const first = await addFiled();
		const second = await addFiled();
		const { entry } = w.callers;
		const savedFirst = await entry.shared.update.save(alone(first.id));
		const savedSecond = await entry.shared.update.save(alone(second.id));
		// Another expense's record, and one that does not exist.
		for (const removedShares of [
			savedFirst.value.restore.removedShares,
			randomUUID(),
		])
			await expect(
				entry.shared.revert.save({
					...(undoOf(savedSecond) as object),
					removedShares,
				} as never),
			).rejects.toMatchObject({ code: "BAD_REQUEST" });
		expect(await bobsShare(second.id)).toBeNull();

		// Rows named by the caller of an edit are dropped, never written.
		await forUser(w.userId).apply(updateSharedExpense, {
			...alone(second.id),
			amount: 9000,
			date: new Date(`${DAY}T12:00:00.000Z`),
			splitWith: [who(w.userId), who(w.otherId)],
			keptShares: [
				{
					...who(w.otherId),
					id: randomUUID(),
					categoryId: w.other,
					categorySource: "USER",
				},
			],
			notify: [],
		} as never);
		expect(await bobsShare(second.id)).toMatchObject({
			categoryId: null,
			categorySource: null,
		});
	});
});

describe("the web's revert after the expense's category was deleted", () => {
	it("goes through without the category, preview and save", async () => {
		const { entry } = w.callers;
		const id = await addShared("Cena");
		const gone = await fixtureDb.category.create({
			data: { userId: w.userId, name: "Trips", color: "sky" },
		});
		await adminDb.sharedTransaction.update({
			where: { id },
			data: { categoryId: gone.id },
		});
		const saved = await entry.shared.update.save({
			...form(id, "Cena B"),
			categoryId: gone.id,
		});
		await adminDb.category.delete({ where: { id: gone.id } });

		await entry.shared.revert.preview(undoOf(saved));
		await entry.shared.revert.save(undoOf(saved));
		expect(await stored(id)).toMatchObject({
			description: "Cena",
			categoryId: null,
		});
	});
});
