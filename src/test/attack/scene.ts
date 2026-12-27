/**
 * The people of the races: Ana, who turns protection on or off, and Beto, who
 * at that very moment does something of his own to what they share. Ana has
 * filed her shares, so a race that loses a row or a choice of hers shows.
 */
import { randomUUID } from "node:crypto";
import type { WireRecord } from "@retrospend/api-contract/protection-rows";
import { recordKey } from "@retrospend/api-contract/protection-rows";
import { expect } from "vitest";
import { asMobile, call } from "~/server/api/v1/core/__tests__/harness";
import {
	digest,
	exportAll,
	newPhone,
	openVault,
	type Phone,
	protect,
	stage,
	turnOff,
	turnOn,
	upload,
} from "~/server/api/v1/protection/__tests__/switch-phone";
import { newCredential } from "~/server/services/auth/credential";
import { claimShadowProfile } from "~/server/services/claim.service";
import { migrateGuestDataForVerifiedUser } from "~/server/services/guest-migration.service";
import { contactHashFor } from "~/server/services/keys/contact-hash";
import { addKeys } from "~/server/services/protection/switch-test-support";
import { madeCredential } from "~/test/credentials";
import { adminDb, createTestUser, fixtureDb } from "~/test/pg-harness";
import type { Base } from "./changes";

const DAY = new Date("2026-12-01T12:00:00Z");

export async function scene() {
	const { user: ana } = await createTestUser();
	const { user: beto } = await createTestUser();
	await addKeys(ana.id);
	const password = madeCredential();
	await adminDb.account.create({
		data: {
			userId: beto.id,
			accountId: beto.id,
			providerId: "credential",
			password: newCredential(password.text),
		},
	});

	// What is Ana's alone.
	const category = await fixtureDb.category.create({
		data: { userId: ana.id, name: "Food", color: "teal" },
	});
	const expense = await fixtureDb.expense.create({
		data: {
			userId: ana.id,
			title: "Lunch",
			amount: "12.50",
			currency: "ARS",
			date: DAY,
			amountInUSD: "0.01",
			exchangeRate: "1250",
			pricingSource: "manual",
			categoryId: category.id,
		},
	});
	const book = await adminDb.budgetBook.create({
		data: {
			currency: "ARS",
			startDate: new Date("2026-01-01T00:00:00Z"),
			startMonth: 202601,
			createdById: ana.id,
			members: { create: { userId: ana.id } },
		},
	});
	const envelope = await fixtureDb.envelope.create({
		data: { bookId: book.id, name: "Eating out", sortOrder: 1 },
	});

	// What they share.
	const project = await fixtureDb.project.create({
		data: { name: "Trip", createdById: beto.id, primaryCurrency: "USD" },
	});
	await adminDb.projectParticipant.createMany({
		data: [
			{
				projectId: project.id,
				participantType: "user",
				participantId: ana.id,
				role: "EDITOR",
				budgetRouting: "ENVELOPE",
				budgetEnvelopeId: envelope.id,
			},
			{
				projectId: project.id,
				participantType: "user",
				participantId: beto.id,
				role: "ORGANIZER",
			},
		],
	});
	const cost = async (
		paidById: string,
		other: { type: "user" | "guest" | "shadow"; id: string },
		projectId: string | null = null,
	) => {
		const share = (
			participantType: "user" | "guest" | "shadow",
			participantId: string,
		) => ({
			id: randomUUID(),
			participantType,
			participantId,
			shareAmount: "20",
			verificationStatus: "ACCEPTED" as const,
			// Ana files her share of every one.
			...(participantId === ana.id && {
				categoryId: category.id,
				categorySource: "USER" as const,
			}),
		});
		return fixtureDb.sharedTransaction.create({
			data: {
				description: "Dinner",
				amount: "40",
				currency: "USD",
				date: DAY,
				paidByType: "user",
				paidById,
				createdByType: "user",
				createdById: paidById,
				projectId,
				splitParticipants: {
					create: [share("user", ana.id), share(other.type, other.id)],
				},
			},
		});
	};
	const betoRef = { type: "user", id: beto.id } as const;
	const dinner = await cost(beto.id, betoRef);
	const inProject = await cost(beto.id, betoRef, project.id);
	const hers = await cost(ana.id, betoRef);
	const ghost = await fixtureDb.shadowProfile.create({
		data: { createdById: ana.id, name: "Beto" },
	});
	await cost(ana.id, { type: "shadow", id: ghost.id });
	const link = await adminDb.magicLink.create({
		data: { projectId: project.id, createdById: beto.id },
	});
	const guest = await fixtureDb.guestSession.create({
		data: {
			name: "Beto",
			email: beto.email,
			emailHash: await contactHashFor("guest_session", beto.email),
			magicLinkId: link.id,
			projectId: project.id,
			sessionToken: randomUUID(),
		},
	});
	await adminDb.projectParticipant.create({
		data: {
			projectId: project.id,
			participantType: "guest",
			participantId: guest.id,
		},
	});
	await cost(ana.id, { type: "guest", id: guest.id }, project.id);
	// The history of an edit Beto made once she had filed the cost.
	await adminDb.auditLogEntry.create({
		data: {
			actorType: "user",
			actorId: beto.id,
			action: "EDITED",
			targetType: "SHARED_TRANSACTION",
			targetId: dinner.id,
			changes: { categoryId: category.id, amount: "40" },
		},
	});
	await adminDb.user.update({
		where: { id: beto.id },
		data: { emailVerified: true },
	});
	return {
		ana: ana.id,
		beto: beto.id,
		password: password.secret,
		betoHeaders: await asMobile(beto.id),
		project: project.id,
		/** One he paid and one she did. */
		dinner: dinner.id,
		hers: hers.id,
		inProject: inProject.id,
		ghost: ghost.id,
		guest: guest.id,
		/** Ids no row of the server names while Ana is protected. */
		personal: [category.id, expense.id, book.id, envelope.id],
	};
}
export type Scene = Awaited<ReturnType<typeof scene>>;

export interface Deed {
	/** Whose transaction it is; '' for a write of the server's own. */
	as: (s: Scene) => string;
	run: (s: Scene) => Promise<Response | null>;
	/** What is there once it is done, however the race went. */
	done: (s: Scene) => Promise<unknown>;
	/** Found by these tests and reported, not mended yet: the deed that comes while her turn-on is not committed is skipped. */
	failsDuringTurnOn?: string;
	/** The same, for a turn-off that comes while the deed is not committed. */
	losesDuringTurnOff?: string;
}

const send = (s: Scene, method: string, path: string, body?: object) =>
	call(path, { method, headers: s.betoHeaders, body, idempotent: true });
const people = (s: Scene) =>
	[s.ana, s.beto].map((id) => ({ type: "user", id }));
const asBeto = (s: Scene) => s.beto;
const theServer = () => "";
const costOf = (s: Scene, more: object = {}) => ({
	amount: "50.00",
	currency: "USD",
	description: "Dinner again",
	date: "2026-12-02",
	paidBy: { type: "user", id: s.beto },
	splitMode: "EQUAL",
	splitWith: people(s),
	...more,
});
const sharesOf = (s: Scene, transactionId: string) =>
	adminDb.splitParticipant.findMany({
		where: { transactionId, participantId: s.ana },
	});

/** What another person can do to what they share with Ana. */
export const DEEDS: Readonly<Record<string, Deed>> = {
	"a new cost she is on": {
		as: asBeto,
		run: (s) => send(s, "POST", "/shared-expenses", costOf(s)),
		done: async (s) =>
			expect(
				await adminDb.splitParticipant.count({
					where: {
						participantId: s.ana,
						shareAmount: "25",
						transaction: { createdById: s.beto, amount: "50" },
					},
				}),
			).toBe(1),
	},
	"an edit of a cost": {
		failsDuringTurnOn:
			"answered 500: the new shares copy her category, which her turn-on deletes meanwhile (split_participant_categoryId_fkey)",
		losesDuringTurnOff:
			"her category on her share does not come back: the edit writes the share anew under its old id, which the waiting UPDATE of the links does not see",
		as: asBeto,
		run: (s) => send(s, "PUT", `/shared-expenses/${s.dinner}`, costOf(s)),
		done: async (s) =>
			expect((await sharesOf(s, s.dinner)).map((r) => +r.shareAmount)).toEqual([
				25,
			]),
	},
	"a cost in another currency": {
		failsDuringTurnOn:
			"answered 500: the new shares copy her category, which her turn-on deletes meanwhile (split_participant_categoryId_fkey)",
		losesDuringTurnOff:
			"her category on her share does not come back: the edit writes the share anew under its old id, which the waiting UPDATE of the links does not see",
		as: asBeto,
		run: (s) =>
			send(
				s,
				"PUT",
				`/shared-expenses/${s.dinner}`,
				costOf(s, { currency: "EUR" }),
			),
		done: async (s) =>
			expect(
				await adminDb.sharedTransaction.findUnique({
					where: { id: s.dinner },
					select: { currency: true },
				}),
			).toEqual({ currency: "EUR" }),
	},
	"another currency for the project": {
		as: asBeto,
		run: (s) =>
			send(s, "PATCH", `/projects/${s.project}`, { primaryCurrency: "EUR" }),
		done: async (s) =>
			expect(
				await adminDb.project.findUnique({
					where: { id: s.project },
					select: { primaryCurrency: true },
				}),
			).toEqual({ primaryCurrency: "EUR" }),
	},
	"a delete of a cost": {
		as: asBeto,
		run: (s) =>
			send(s, "DELETE", `/shared-expenses/${s.dinner}`, {
				confirmUnsettled: true,
			}),
		done: async (s) => expect(await sharesOf(s, s.dinner)).toEqual([]),
	},
	"her removal from the project": {
		as: asBeto,
		run: (s) =>
			send(s, "DELETE", `/projects/${s.project}/members/user/${s.ana}`),
		done: async (s) =>
			expect(
				await adminDb.projectParticipant.count({
					where: { projectId: s.project, participantId: s.ana },
				}),
			).toBe(0),
	},
	"his leaving of a cost": {
		as: asBeto,
		run: (s) =>
			send(s, "POST", `/shared-expenses/${s.hers}/remove-me`, {
				confirmBalanceChange: true,
			}),
		done: async (s) =>
			expect(
				await adminDb.splitParticipant.count({
					where: { transactionId: s.hers, participantId: s.beto },
				}),
			).toBe(0),
	},
	"a payment to settle up": {
		as: asBeto,
		run: (s) =>
			send(s, "POST", "/payments", {
				person: { type: "user", id: s.ana },
				direction: "incoming",
				currency: "USD",
				amount: "10",
			}),
		done: async (s) =>
			expect(
				await adminDb.payment.count({
					where: { payerId: s.ana, payeeId: s.beto, amount: "10" },
				}),
			).toBe(1),
	},
	"his claim of the person she made for him": {
		as: theServer,
		run: async (s) => {
			await claimShadowProfile(adminDb, s.ghost, s.beto);
			return null;
		},
		done: async (s) =>
			expect(
				await adminDb.splitParticipant.count({
					where: { participantType: "shadow", participantId: s.ghost },
				}),
			).toBe(0),
	},
	"his account taking over the guest he was": {
		as: theServer,
		run: async (s) => {
			await migrateGuestDataForVerifiedUser(adminDb, s.beto);
			return null;
		},
		done: async (s) =>
			expect(
				await adminDb.splitParticipant.count({
					where: { participantType: "guest", participantId: s.guest },
				}),
			).toBe(0),
	},
	"the deletion of his account": {
		as: theServer,
		run: (s) => send(s, "POST", "/me/deletion", { password: s.password }),
		done: async (s) =>
			expect(await adminDb.user.count({ where: { id: s.beto } })).toBe(0),
	},
};

export const stateOf = async (userId: string) =>
	(
		await adminDb.user.findUniqueOrThrow({
			where: { id: userId },
			select: { protectionState: true },
		})
	).protectionState;

/** The log that tells a phone a row is gone: the id of what was deleted, and nothing of it. */
const isTombstone = (r: { table: string; text: string }) =>
	r.table === '"public"."sync_change"' && JSON.parse(r.text).op === "D";

/**
 * Found by these tests and reported, not mended yet: a deleted cost waits for
 * its undo in a row of the person who deleted it, with her category's id on her
 * share. It goes after a day; the category itself is not in it.
 */
const isUndoOfAnother = (s: Scene, r: { table: string; text: string }) => {
	if (r.table !== '"public"."idempotency_key"') return false;
	const row = JSON.parse(r.text);
	return row.requestHash === "undo-stash" && row.userId !== s.ana;
};

/**
 * Found by these tests and reported, not mended yet: the event of rows sent
 * back for a turn-off names the first of them, and stays when she is on again.
 */
const isStagedEvent = (r: { table: string; text: string }) =>
	r.table === '"public"."api_event"' &&
	JSON.parse(r.text).type === "user.protection_rows_staged";

/** Protected means protected: no row of any table names a thing of hers. */
export async function expectNothingPlain(base: Base, s: Scene): Promise<void> {
	expect(await stateOf(s.ana)).toBe("ON");
	const found = (await base.rows())
		.filter((r) => s.personal.some((id) => r.text.includes(id)))
		.filter(
			(r) => !isTombstone(r) && !isUndoOfAnother(s, r) && !isStagedEvent(r),
		)
		.map((r) => `${r.table} ${r.text}`);
	expect(found).toEqual([]);
	// Nor what she chose for a shared row, which is no id.
	const mine = { participantType: "user", participantId: s.ana } as const;
	const shares = await adminDb.splitParticipant.findMany({
		where: { ...mine, categorySource: { not: null } },
	});
	const memberships = await adminDb.projectParticipant.findMany({
		where: { ...mine, budgetRouting: { not: "CATEGORY" } },
	});
	expect([...shares, ...memberships]).toEqual([]);
}

const byKey = (rows: readonly WireRecord[]) =>
	new Map(rows.map((r) => [JSON.stringify(recordKey(r)), r.row]));

/**
 * What came back is what was there: every row of hers as it was. A choice of
 * hers on a shared row may be gone with that row, and only then.
 */
export async function expectNothingLost(
	before: readonly WireRecord[],
	after: readonly WireRecord[],
): Promise<void> {
	const [was, is] = [byKey(before), byKey(after)];
	const gone: string[] = [];
	for (const [key, row] of was) {
		const now = is.get(key);
		if (now) {
			expect(now, key).toEqual(row);
			continue;
		}
		const [table, id = ""] = JSON.parse(key) as string[];
		const shared = { where: { id }, select: { id: true } };
		const left =
			table === "SplitParticipant"
				? await adminDb.splitParticipant.findUnique(shared)
				: table === "ProjectParticipant"
					? await adminDb.projectParticipant.findUnique(shared)
					: true;
		if (left) gone.push(key);
	}
	expect(gone).toEqual([]);
	expect([...is.keys()].filter((key) => !was.has(key))).toEqual([]);
}

/** Every row of hers the server holds, as her phone reads it. */
export const rowsNow = exportAll;

/** Seals what there is now over what the phone uploaded before, and turns on: what a phone does when it is told that something changed. */
export async function sealAgain(phone: Phone): Promise<WireRecord[]> {
	const rows = await exportAll(phone);
	await upload(phone, rows);
	const res = await turnOn(phone, await digest(rows));
	expect(res.status, await res.text()).toBe(200);
	return rows;
}

/** Ana's phone with everything sealed, one request away from turning on. */
export async function readyToTurnOn(s: Scene) {
	const phone = await newPhone(s.ana);
	const before = await exportAll(phone);
	await upload(phone, before);
	const rows = await openVault(phone);
	return { phone, before, rows, sealed: await digest(rows) };
}

/** Off again: every row goes back and is read once more. */
export async function turnOffWhole(
	phone: Phone,
	rows: readonly WireRecord[],
): Promise<WireRecord[]> {
	await stage(phone, rows);
	const res = await turnOff(phone, rows);
	expect(res.status, await res.text()).toBe(200);
	expect(await stateOf(phone.userId)).toBe("OFF");
	return exportAll(phone);
}

/** She can go on again: sealed, uploaded, committed. */
export async function canSwitchAgain(userId: string): Promise<void> {
	// The vault went with the turn-off: a phone starts a new one.
	await protect(await newPhone(userId));
	expect(await stateOf(userId)).toBe("ON");
}
