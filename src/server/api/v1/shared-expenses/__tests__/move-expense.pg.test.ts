/**
 * Who may move a split expense out of its project or to another one, on
 * Postgres (F8 of the review of 2026-12-27). `was` is what each of them got
 * before the server checked it itself: 500 is the database refusing. A move
 * alone that the database let through still goes through. A payer without a say
 * over the shares where the cost goes could change a debt in the same edit
 * while the others' yes stayed under it (row-level security hid their shares
 * from the write): that is refused now.
 *
 * Whatever goes through, everybody else sees it, nobody's old yes stands under
 * a changed debt, and the undo its preview promises works.
 *
 * Every trip has the same three members. Mia added the cost; the mover's role
 * and who paid change by row. `edits` is a trip where the mover is an editor,
 * `adds` one where they are a contributor.
 */
import { beforeAll, describe, expect, it, vi } from "vitest";
import { db } from "~/server/db";
import { userTransaction } from "~/server/db-tx";
import {
	askAgain,
	markUnseen,
	replaceShares,
	ShortShareWriteError,
} from "~/server/services/shared-expenses/edit-shares";
import { adminDb } from "~/test/pg-harness";
import type { Prisma } from "~prisma";
import {
	arsUser,
	seedProject,
	seedRates,
	type TestUser,
} from "../../__tests__/g3-fixtures";
import { asMobile, call } from "../../core/__tests__/harness";

vi.mock("next/headers", () => ({
	headers: async () => new Headers(),
	cookies: async () => ({ get: () => undefined }),
}));

type Tx = Prisma.TransactionClient;
type Role = "EDITOR" | "CONTRIBUTOR" | "VIEWER";
type To = "out" | "edits" | "adds";
interface Move {
	who: string;
	role: Role | "OWNER";
	added?: true;
	paid?: true;
	/** What else the same edit changes. */
	also?: {
		payer?: "mover" | "mia";
		amount?: string;
		currency?: string;
		date?: string;
		description?: string;
	};
	/** Before and now, by where the cost goes. */
	was: Record<To, number>;
	now: Record<To, number>;
}

const all = (out: number, edits: number, adds: number) => ({
	out,
	edits,
	adds,
});
const MOVES: Move[] = [
	{
		who: "who added it, a contributor",
		role: "CONTRIBUTOR",
		added: true,
		was: all(200, 200, 200),
		now: all(200, 200, 200),
	},
	{
		who: "who added it, now a viewer",
		role: "VIEWER",
		added: true,
		was: all(403, 403, 403),
		now: all(403, 403, 403),
	},
	{
		who: "an editor who paid",
		role: "EDITOR",
		paid: true,
		was: all(200, 200, 200),
		now: all(200, 200, 200),
	},
	{
		who: "an editor who says in the same edit that they paid",
		role: "EDITOR",
		also: { payer: "mover" },
		was: all(200, 200, 200),
		now: all(403, 200, 403),
	},
	{
		who: "an editor who paid and says in the same edit that Mia did",
		role: "EDITOR",
		paid: true,
		also: { payer: "mia" },
		was: all(500, 200, 500),
		now: all(403, 200, 403),
	},
	{
		who: "an editor who paid and changes the amount, so every share",
		role: "EDITOR",
		paid: true,
		also: { amount: "1200" },
		was: all(500, 200, 500),
		now: all(403, 200, 403),
	},
	{
		who: "an editor who paid and changes the currency",
		role: "EDITOR",
		paid: true,
		also: { currency: "USD" },
		was: all(200, 200, 200),
		now: all(403, 200, 403),
	},
	{
		who: "an editor who paid and changes the date",
		role: "EDITOR",
		paid: true,
		also: { date: "2026-10-12" },
		was: all(200, 200, 200),
		now: all(403, 200, 403),
	},
	{
		who: "an editor who paid and renames it",
		role: "EDITOR",
		paid: true,
		also: { description: "Supper" },
		was: all(200, 200, 200),
		now: all(200, 200, 200),
	},
	{
		who: "an editor",
		role: "EDITOR",
		was: all(500, 200, 500),
		now: all(403, 200, 403),
	},
	{
		who: "the project's owner",
		role: "OWNER",
		was: all(500, 200, 500),
		now: all(403, 200, 403),
	},
	{
		who: "a contributor who paid",
		role: "CONTRIBUTOR",
		paid: true,
		was: all(403, 403, 403),
		now: all(403, 403, 403),
	},
	{
		who: "a contributor",
		role: "CONTRIBUTOR",
		was: all(403, 403, 403),
		now: all(403, 403, 403),
	},
	{
		who: "a viewer",
		role: "VIEWER",
		was: all(403, 403, 403),
		now: all(403, 403, 403),
	},
];

describe("moving a split expense", () => {
	let owner: TestUser;
	let mia: TestUser;
	let mover: TestUser;
	const headers = new Map<TestUser, Record<string, string>>();
	const targets = {} as Record<To, string | undefined>;

	beforeAll(async () => {
		await seedRates();
		[owner, mia, mover] = [await arsUser(), await arsUser(), await arsUser()];
		for (const u of [owner, mia, mover])
			headers.set(u, await asMobile(u.user.id));
		targets.edits = await trip("EDITOR");
		targets.adds = await trip("CONTRIBUTOR");
	});

	/** A trip of the three, the mover in it as `role`. */
	const trip = async (role: Move["role"]) =>
		role === "OWNER"
			? seedProject(mover, [
					{ user: mia, role: "CONTRIBUTOR" },
					{ user: owner, role: "CONTRIBUTOR" },
				])
			: seedProject(owner, [
					{ user: mia, role: "CONTRIBUTOR" },
					{ user: mover, role },
				]);
	const send = (as: TestUser, method: string, path: string, body: unknown) =>
		call(path, {
			method,
			headers: headers.get(as) as Record<string, string>,
			body,
			idempotent: true,
		});
	const cost = (
		paidBy: TestUser,
		projectId?: string,
		also: Move["also"] = {},
	) => ({
		amount: also.amount ?? "900",
		currency: also.currency ?? "ARS",
		description: also.description ?? "Dinner",
		date: also.date ?? "2026-10-10",
		paidBy: { type: "user", id: paidBy.user.id },
		splitMode: "EQUAL",
		...(projectId && { projectId }),
	});
	/** Everybody's share but the mover's. */
	const others = (transactionId: string) =>
		adminDb.splitParticipant.findMany({
			where: { transactionId, NOT: { participantId: mover.user.id } },
			select: { verificationStatus: true, hasUnseenChanges: true },
		});
	const projectOf = async (id: string) =>
		(await adminDb.sharedTransaction.findUniqueOrThrow({ where: { id } }))
			.projectId;

	for (const m of MOVES)
		for (const to of ["out", "edits", "adds"] as const)
			it(`${m.who}, ${to}: was ${m.was[to]}, now ${m.now[to]}`, async () => {
				const from = await trip(m.role === "VIEWER" ? "CONTRIBUTOR" : m.role);
				const payer = m.paid ? mover : mia;
				const made = await send(
					m.added ? mover : mia,
					"POST",
					"/shared-expenses",
					{
						...cost(payer, from),
						splitWith: [mia, owner, mover].map((u) => ({
							type: "user",
							id: u.user.id,
						})),
					},
				);
				expect(made.status, await made.clone().text()).toBeLessThan(300);
				const { id } = await made.json();
				if (m.role === "VIEWER")
					await adminDb.projectParticipant.updateMany({
						where: { projectId: from, participantId: mover.user.id },
						data: { role: "VIEWER" },
					});
				// Everybody has said yes to it as it is.
				await adminDb.splitParticipant.updateMany({
					where: { transactionId: id },
					data: { verificationStatus: "ACCEPTED", hasUnseenChanges: false },
				});
				const paysAfter = { mover, mia }[m.also?.payer ?? "mia"];
				const res = await send(
					mover,
					"PUT",
					`/shared-expenses/${id}`,
					cost(m.also?.payer ? paysAfter : payer, targets[to], m.also),
				);
				const text = await res.text();
				expect(res.status, text).toBe(m.now[to]);
				if (res.status !== 200) {
					expect(await projectOf(id)).toBe(from);
					for (const share of await others(id))
						expect(share).toEqual({
							verificationStatus: "ACCEPTED",
							hasUnseenChanges: false,
						});
					return;
				}
				expect(await projectOf(id)).toBe(targets[to] ?? null);
				const after = await others(id);
				expect(after).toHaveLength(2);
				for (const share of after) {
					expect(share.hasUnseenChanges).toBe(true);
					expect(share.verificationStatus).not.toBe("ACCEPTED");
				}
				const { undo } = JSON.parse(text) as { undo: string };
				const preview = await send(
					mover,
					"POST",
					"/shared-expenses/undo/preview",
					{ token: undo },
				);
				expect(preview.status, await preview.text()).toBe(200);
				const back = await send(mover, "POST", "/shared-expenses/undo", {
					token: undo,
				});
				expect(back.status, await back.text()).toBe(200);
				expect(await projectOf(id)).toBe(from);
				expect(
					(await others(id)).every((share) => share.hasUnseenChanges),
				).toBe(true);
			});

	it("puts back only what one moved away oneself, while it is still the last edit", async () => {
		const from = await trip("EDITOR");
		const made = await send(mia, "POST", "/shared-expenses", {
			...cost(mover, from),
			splitWith: [mia, mover].map((u) => ({ type: "user", id: u.user.id })),
		});
		const { id } = await made.json();
		const path = `/shared-expenses/${id}`;
		// Mia takes it out: that is not the payer's to put back.
		expect((await send(mia, "PUT", path, cost(mover))).status).toBe(200);
		expect((await send(mover, "PUT", path, cost(mover, from))).status).toBe(
			403,
		);
		expect((await send(mia, "PUT", path, cost(mover, from))).status).toBe(200);
		// The payer takes it out: back to where it was, and nowhere else.
		expect((await send(mover, "PUT", path, cost(mover))).status).toBe(200);
		expect(
			(await send(mover, "PUT", path, cost(mover, targets.edits))).status,
		).toBe(403);
		const renamed = { ...cost(mover), description: "Supper" };
		expect((await send(mover, "PUT", path, renamed)).status).toBe(403);
		// Mia has edited it since.
		expect((await send(mia, "PUT", path, renamed)).status).toBe(200);
		expect((await send(mover, "PUT", path, cost(mover, from))).status).toBe(
			403,
		);
	});

	it("a write that row-level security cuts short fails, instead of leaving people out", async () => {
		const made = await send(mia, "POST", "/shared-expenses", {
			...cost(mover),
			splitWith: [mia, mover].map((u) => ({ type: "user", id: u.user.id })),
		});
		const { id } = await made.json();
		// The mover paid, and has no say over Mia's share.
		const edit = {
			transactionId: id as string,
			actor: { participantType: "user" as const, participantId: mover.user.id },
			shares: await adminDb.splitParticipant.findMany({
				where: { transactionId: id },
			}),
			autoAccept: true,
		};
		const before = await others(id);
		for (const write of [
			(tx: Tx) => askAgain(tx, edit),
			(tx: Tx) => markUnseen(tx, edit, edit.shares),
			(tx: Tx) => replaceShares(tx, edit, []),
		])
			await expect(
				userTransaction(db, mover.user.id, write),
			).rejects.toMatchObject({
				name: "TransactionTimeoutError",
				cause: expect.any(ShortShareWriteError),
			});
		expect(await others(id)).toEqual(before);
		expect(before).toHaveLength(1);
	});
});
