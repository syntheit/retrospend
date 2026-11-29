/**
 * The shown rule is stated twice in SQL: category_shown_on_split asks it of one
 * (category, split) pair (readers that bypass row level security, the public
 * totals), categories_shown_to as a set for the read policy (it reads the signed-in person from app.current_user_id). They may never
 * disagree. Every combination of who created the split and who is on it, with
 * a guest or shadow carrying the owner's id among them, gets its own category;
 * for the person on it, the pair answer must equal "the category is in their
 * set".
 */
import { describe, expect, it } from "vitest";
import { shownCategoryPairs } from "~/server/services/category/category-shown";
import {
	anonymousCaller,
	seedExpense,
	seedGuest,
	seedTrip,
	type TestUser,
} from "~/server/services/project/__tests__/trip-fixture";
import { adminDb, createTestUser, fixtureDb } from "~/test/pg-harness";

type Kind = "user" | "guest" | "shadow";

describe("category_shown_on_split and categories_shown_to", () => {
	it("agree on every combination of creator and people on the split", async () => {
		const owner = await createTestUser();
		const reader = await createTestUser();
		const other = await createTestUser();
		const creators = [
			{ type: "user" as Kind, id: owner.user.id, name: "creator is the owner" },
			{
				type: "user" as Kind,
				id: other.user.id,
				name: "creator is another user",
			},
			{
				type: "guest" as Kind,
				id: owner.user.id,
				name: "creator is a guest with the owner's id",
			},
		];
		const ownerOnSplit = [
			{ type: null, name: "owner not on it" },
			{ type: "user" as Kind, name: "owner on it" },
			{ type: "shadow" as Kind, name: "a shadow with the owner's id" },
			{ type: "guest" as Kind, name: "a guest with the owner's id" },
		];
		let shown = 0;
		let hidden = 0;
		for (const c of creators) {
			for (const o of ownerOnSplit) {
				const category = await fixtureDb.category.create({
					data: {
						name: `${c.name} / ${o.name}`,
						color: "blue",
						userId: owner.user.id,
					},
				});
				const split = await adminDb.sharedTransaction.create({
					data: {
						description: "x",
						amount: "10",
						currency: "USD",
						date: new Date("2026-10-01"),
						categoryId: category.id,
						paidByType: c.type,
						paidById: c.id,
						createdByType: c.type,
						createdById: c.id,
						splitParticipants: {
							create: [
								{
									participantType: "user",
									participantId: reader.user.id,
									shareAmount: "5",
								},
								...(o.type
									? [
											{
												participantType: o.type,
												participantId: owner.user.id,
												shareAmount: "5",
											},
										]
									: []),
							],
						},
					},
				});
				const [pair] = await adminDb.$queryRaw<{ shown: boolean }[]>`
					SELECT category_shown_on_split(${category.id}, ${split.id}) AS shown`;
				const set = await adminDb.$transaction(async (tx) => {
					await tx.$executeRaw`SELECT set_config('app.current_user_id', ${reader.user.id}, true)`;
					return tx.$queryRaw<
						{ id: string }[]
					>`SELECT categories_shown_to() AS id`;
				});
				const inSet = set.some((r) => r.id === category.id);
				expect(inSet, `${c.name} / ${o.name}`).toBe(pair?.shown);
				if (inSet) shown++;
				else hidden++;
			}
		}
		// Both answers are reached: shown when the owner (as a user) created it (4) or is on it (2), else hidden.
		expect({ shown, hidden }).toEqual({ shown: 6, hidden: 6 });
	});

	it("shows nothing when no person is signed in", async () => {
		const none = await adminDb.$queryRaw<{ id: string }[]>`
			SELECT categories_shown_to() AS id`;
		expect(none).toEqual([]);
	});
});

describe("who sees a category: the viewer scope", () => {
	it("a project member, a person on the split, a guest of the project and an outsider each get the hand-derived answer in every form", async () => {
		const trip = await seedTrip();
		const { token } = await seedGuest(trip);
		const dan = await createTestUser();
		const pid = trip.project.id;
		const { A, B, C } = trip.refs;
		const mine = (name: string) =>
			fixtureDb.category.create({
				data: { name, color: "blue", userId: trip.ana.user.id },
			});
		const [onlyBen, hiddenOne, annaIn, loose] = await Promise.all([
			mine("Ana paid for Ben"),
			mine("Ben's, Ana not on it"),
			mine("Ana is on it"),
			mine("No project"),
		]);
		const make = (
			createdBy: typeof A,
			people: { type: "user"; id: string }[],
			categoryId: string,
			projectId: string | null,
		) =>
			projectId
				? seedExpense(projectId, {
						description: "x",
						amount: "10",
						currency: "BRL",
						date: "2026-10-15",
						paidBy: createdBy,
						createdBy,
						categoryId,
						splits: people.map((p) => ({ ...p, share: "5" })),
					})
				: adminDb.sharedTransaction.create({
						data: {
							description: "x",
							amount: "10",
							currency: "BRL",
							date: new Date("2026-10-15"),
							categoryId,
							paidByType: "user",
							paidById: createdBy.id,
							createdByType: "user",
							createdById: createdBy.id,
							splitParticipants: {
								create: people.map((p) => ({
									participantType: "user",
									participantId: p.id,
									shareAmount: "5",
								})),
							},
						},
					});
		const dane = { type: "user" as const, id: dan.user.id };
		// Ana created it and is not on it; Ben and Dan are (Dan is not a member).
		const s1 = await make(A, [B, dane], onlyBen.id, pid);
		// Ben created it; Ben and Cam are on it; Ana (the owner) is not.
		const s2 = await make(B, [B, C], hiddenOne.id, pid);
		// Ben created it; Ana is on it.
		const s3 = await make(B, [B, A], annaIn.id, pid);
		// Ana created it, in no project; Ben is on it.
		const s4 = await make(A, [B], loose.id, null);

		const cats = [onlyBen, hiddenOne, annaIn, loose];
		// Owner rule, by hand: s1 (owner created), s2 (neither), s3 (owner on it), s4 (owner created).
		const pairs = [
			{ cat: onlyBen, split: s1, rule: true },
			{ cat: hiddenOne, split: s2, rule: false },
			{ cat: annaIn, split: s3, rule: true },
			{ cat: loose, split: s4, rule: true },
		];
		// Who sees which category (indexes into cats), by hand: the rule decides the
		// category; the scope decides the person. Ana owns them all and created s1 and s4.
		const expected: { who: string; user: TestUser; ids: string[] }[] = [
			// Ana: a member of the project (s1, s3) and the owner; not on s4 as a participant.
			{
				who: "Ana, the owner and a member",
				user: trip.ana,
				ids: [onlyBen.id, annaIn.id],
			},
			// Cam: a member who is not on s1 or s3 (project scope), on s2 (hidden by the rule); not on s4.
			{
				who: "Cam, a member not on the split",
				user: trip.cam,
				ids: [onlyBen.id, annaIn.id],
			},
			// Ben: on every split; s2 stays hidden by the rule.
			{
				who: "Ben, on the splits",
				user: trip.ben,
				ids: [onlyBen.id, annaIn.id, loose.id],
			},
			// Dan: on s1 only, not a member of the project.
			{ who: "Dan, on a split but not a member", user: dan, ids: [onlyBen.id] },
			// Olga: an outsider.
			{ who: "Olga, an outsider", user: trip.outsider, ids: [] },
		];
		for (const e of expected) {
			const set = await adminDb.$transaction(async (tx) => {
				await tx.$executeRaw`SELECT set_config('app.current_user_id', ${e.user.user.id}, true)`;
				return tx.$queryRaw<
					{ id: string }[]
				>`SELECT categories_shown_to() AS id`;
			});
			const inSet = cats
				.map((c) => c.id)
				.filter((id) => set.some((r) => r.id === id));
			expect(inSet.sort(), `${e.who}: the set`).toEqual([...e.ids].sort());
			// The real policy, as that person.
			const read = await e.user.db.category.findMany({
				where: { id: { in: cats.map((c) => c.id) }, userId: trip.ana.user.id },
				select: { id: true },
			});
			const readIds = read.map((r) => r.id);
			// Ana reads her own categories whatever the rule says; everyone else only what is shown.
			const policy = e.user === trip.ana ? cats.map((c) => c.id) : e.ids;
			expect(readIds.sort(), `${e.who}: the read policy`).toEqual(
				[...policy].sort(),
			);
		}

		// The pair form, as asked by the readers that bypass row level security.
		for (const p of pairs) {
			const [r] = await adminDb.$queryRaw<{ shown: boolean }[]>`
				SELECT category_shown_on_split(${p.cat.id}, ${p.split.id}) AS shown`;
			expect(r?.shown, p.cat.name).toBe(p.rule);
		}

		// A guest of the project, through its own readers: the pair function on the
		// project's rows (the helper every such reader asks), and the guest's real
		// page. Both give what a member who is not on those rows sees (Cam, minus
		// the category of s4, which is in no project).
		const projectPairs = pairs.filter((p) => p.split !== s4);
		const shown = await shownCategoryPairs(
			projectPairs.map((p) => ({ splitId: p.split.id, categoryId: p.cat.id })),
		);
		const viaHelper = projectPairs
			.filter((p) => shown(p.split.id, p.cat.id))
			.map((p) => p.cat.id);
		const camProject = (expected[1]?.ids ?? []).filter((id) => id !== loose.id);
		expect(viaHelper.sort()).toEqual([...camProject].sort());
		const page = await anonymousCaller({
			"x-guest-token": token,
		}).sharedPageView({
			id: pid,
		});
		const onPage = (id: string) =>
			page?.expenses.find((x) => x.id === id)?.category?.id ?? null;
		expect(onPage(s1.id)).toBe(onlyBen.id);
		expect(onPage(s2.id)).toBeNull();
		expect(onPage(s3.id)).toBe(annaIn.id);
	});
});
