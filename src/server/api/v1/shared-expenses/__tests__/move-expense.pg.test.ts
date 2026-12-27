/**
 * Who may move a split expense out of its project or to another one, on
 * Postgres (F8 of the review of 2026-12-27). `was` is what each of them got
 * before the server checked it itself: 500 is the database refusing. What the
 * database let through still goes through, and only its refusals became a 403.
 *
 * Every trip has the same three members. Mia added the cost; the mover's role
 * and who paid change by row. `edits` is a trip where the mover is an editor,
 * `adds` one where they are a contributor.
 */
import { beforeAll, describe, expect, it, vi } from "vitest";
import { adminDb } from "~/test/pg-harness";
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

type Role = "EDITOR" | "CONTRIBUTOR" | "VIEWER";
type To = "out" | "edits" | "adds";
interface Move {
	who: string;
	role: Role | "OWNER";
	added?: true;
	paid?: true;
	/** What else the same edit changes. */
	also?: { payer?: "mover" | "mia"; amount?: string };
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
		now: all(200, 200, 200),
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
	const cost = (paidBy: TestUser, projectId?: string, amount = "900") => ({
		amount,
		currency: "ARS",
		description: "Dinner",
		date: "2026-10-10",
		paidBy: { type: "user", id: paidBy.user.id },
		splitMode: "EQUAL",
		...(projectId && { projectId }),
	});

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
						splitWith: [mia, mover].map((u) => ({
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
				const paysAfter = { mover, mia }[m.also?.payer ?? "mia"];
				const res = await send(
					mover,
					"PUT",
					`/shared-expenses/${id}`,
					cost(m.also?.payer ? paysAfter : payer, targets[to], m.also?.amount),
				);
				expect(res.status, await res.text()).toBe(m.now[to]);
				const { projectId } = await adminDb.sharedTransaction.findUniqueOrThrow(
					{
						where: { id },
					},
				);
				expect(projectId).toBe(
					m.now[to] === 200 ? (targets[to] ?? null) : from,
				);
			});
});
