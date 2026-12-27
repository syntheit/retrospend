/**
 * /api/v1/shared-expenses on Postgres: add, edit and delete a split through
 * the web's own mutations, previews that equal the result, undo and redo,
 * idempotent replay, accept and reject, and who may touch what. Sofia adds
 * ARS 90 split equally with Martin, so Martin owes her ARS 45. Lucia is not
 * on it and gets a 404; Martin is on it but is not its creator, so he gets
 * what the web gives him: accept, reject, a 403 on edit and delete.
 */
import { randomUUID } from "node:crypto";
import { contract } from "@retrospend/api-contract";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { adminDb } from "~/test/pg-harness";
import {
	ars,
	arsUser,
	seedProject,
	seedRates,
	type TestUser,
	today,
} from "../../__tests__/g3-fixtures";
import {
	asKey,
	asMobile,
	call,
	expectBody,
	expectProblem,
} from "../../core/__tests__/harness";

vi.mock("next/headers", () => ({
	headers: async () => new Headers(),
	cookies: async () => ({ get: () => undefined }),
}));

const c = contract["shared-expenses"];
type Money = { minor: number; currency: string };
type Write = { id: string; backdatedPeriod: string | null; undo: string };
type Preview = {
	changes: { id: string; delta: Money }[];
	unchanged: { id: string }[];
};
type Verification = {
	id: string;
	status: string;
	participants: { id: string; status: string }[];
};

describe("/api/v1/shared-expenses", () => {
	let sofia: TestUser;
	let martin: TestUser;
	let lucia: TestUser;
	let as: Record<string, string>;
	let asMartin: Record<string, string>;
	let asLucia: Record<string, string>;

	const post = (path: string, body: unknown, headers = as, key?: string) =>
		call(path, { method: "POST", headers, body, idempotent: key ?? true });
	const put = (path: string, body: unknown, headers = as) =>
		call(path, { method: "PUT", headers, body, idempotent: true });
	const del = (path: string, body: unknown = {}, headers = as) =>
		call(path, { method: "DELETE", headers, body, idempotent: true });

	const body = (over: Record<string, unknown> = {}) => ({
		amount: "90",
		currency: "ARS",
		description: "Dinner",
		date: "2026-10-10",
		paidBy: { type: "user", id: sofia.user.id },
		splitWith: [
			{ type: "user", id: sofia.user.id },
			{ type: "user", id: martin.user.id },
		],
		splitMode: "EQUAL",
		...over,
	});
	const add = async (over: Record<string, unknown> = {}) =>
		expectBody<Write>(
			await post("/shared-expenses", body(over)),
			c.create,
			201,
		);
	const owedToYou = async (headers = as) => {
		const list = await expectBody<{ owedToYou: Money | null }>(
			await call("/people", { headers }),
			contract.people.list,
		);
		return list.owedToYou?.minor ?? 0;
	};
	const row = (id: string) =>
		adminDb.sharedTransaction.findUnique({
			where: { id },
			include: { splitParticipants: true },
		});

	/** A split starts auto-accepted for a person on Retrospend; put it back to waiting. */
	const waiting = (id: string) =>
		adminDb.splitParticipant.updateMany({
			where: { transactionId: id, participantId: martin.user.id },
			data: { verificationStatus: "PENDING" },
		});

	beforeAll(async () => {
		await seedRates();
		sofia = await arsUser();
		martin = await arsUser();
		lucia = await arsUser();
		as = await asMobile(sofia.user.id);
		asMartin = await asMobile(martin.user.id);
		asLucia = await asMobile(lucia.user.id);
	});

	it("previews an add, then adds it with the same effect", async () => {
		const before = await owedToYou();
		const preview = await expectBody<Preview>(
			await post("/shared-expenses/preview", body()),
			c.previewCreate,
		);
		const owed = preview.changes.find((x) => x.id === "owed.owedToYou");
		expect(owed?.delta).toEqual(ars(4500));
		// Each share as the server splits it, so no client computes a split.
		const { detail } = preview as Preview & {
			detail: {
				kind: string;
				shares: { id: string; you: boolean; before: null; after: Money }[];
			};
		};
		expect(detail.kind).toBe("sharedExpense.create");
		expect(
			detail.shares.map((s) => [s.id, s.you, s.before, s.after]).sort(),
		).toEqual(
			[
				[sofia.user.id, true, null, ars(4500)],
				[martin.user.id, false, null, ars(4500)],
			].sort(),
		);
		expect(await owedToYou()).toBe(before);
		await expect(
			adminDb.sharedTransaction.count({
				where: { createdById: sofia.user.id },
			}),
		).resolves.toBe(0);

		const written = await add({ description: "Dinner out" });
		expect(await owedToYou()).toBe(before + (owed?.delta.minor ?? 0));
		const saved = await row(written.id);
		expect(saved).toMatchObject({
			description: "Dinner out",
			currency: "ARS",
			paidById: sofia.user.id,
		});
		expect(Number(saved?.amount)).toBe(90);
		expect(
			saved?.splitParticipants
				.map((p) => [p.participantId, Number(p.shareAmount)])
				.sort(),
		).toEqual(
			[
				[martin.user.id, 45],
				[sofia.user.id, 45],
			].sort(),
		);
	});

	it("adds once per idempotency key and once per client id", async () => {
		const key = randomUUID();
		const id = randomUUID();
		const first = await post("/shared-expenses", body({ id }), as, key);
		const again = await post("/shared-expenses", body({ id }), as, key);
		expect(again.headers.get("idempotent-replayed")).toBe("true");
		expect(await again.json()).toEqual(await first.json());
		await expect(
			adminDb.sharedTransaction.count({ where: { id } }),
		).resolves.toBe(1);
		await expectProblem(
			await post("/shared-expenses", body({ id })),
			409,
			"id_taken",
		);
	});

	it("refuses money as a number and a share that does not add up", async () => {
		await expectProblem(
			await post("/shared-expenses", body({ amount: 90 })),
			400,
			"validation_failed",
		);
		await expectProblem(
			await post(
				"/shared-expenses",
				body({
					splitMode: "EXACT",
					splitWith: [
						{ type: "user", id: sofia.user.id, shareAmount: "10" },
						{ type: "user", id: martin.user.id, shareAmount: "10" },
					],
				}),
			),
			400,
			"bad_request",
		);
	});

	it("adds a split another person paid, in every mode, and the shares add up exactly", async () => {
		const you = { type: "user", id: sofia.user.id };
		const him = { type: "user", id: martin.user.id };
		const her = { type: "user", id: lucia.user.id };
		type Share = { id: string; you: boolean; after: Money | null };
		const cases = [
			{
				splitMode: "EXACT",
				splitWith: [
					{ ...you, shareAmount: "33.33" },
					{ ...him, shareAmount: "33.33" },
					{ ...her, shareAmount: "33.34" },
				],
				minor: [3333, 3333, 3334],
			},
			{
				splitMode: "PERCENTAGE",
				splitWith: [
					{ ...you, sharePercentage: "33.3333" },
					{ ...him, sharePercentage: "33.3333" },
					{ ...her, sharePercentage: "33.3334" },
				],
				minor: null,
			},
			{
				splitMode: "SHARES",
				splitWith: [
					{ ...you, shareUnits: 1 },
					{ ...him, shareUnits: 1 },
					{ ...her, shareUnits: 1 },
				],
				minor: null,
			},
			{ splitMode: "EQUAL", splitWith: [you, him, her], minor: null },
		];
		for (const { minor, ...split } of cases) {
			const input = body({
				description: `Paid by Martin, ${split.splitMode}`,
				amount: "100",
				paidBy: him,
				...split,
			});
			const preview = await expectBody<
				Preview & { detail: { kind: string; shares: Share[] } }
			>(await post("/shared-expenses/preview", input), c.previewCreate);
			expect(preview.detail.kind).toBe("sharedExpense.create");
			// The server splits: whatever the mode, the shares add up to the amount.
			expect(
				preview.detail.shares.reduce((a, s) => a + (s.after?.minor ?? 0), 0),
			).toBe(10000);
			if (minor)
				expect(
					[you, him, her].map(
						(p) =>
							preview.detail.shares.find((s) => s.id === p.id)?.after?.minor,
					),
				).toEqual(minor);
			const made = await expectBody<Write>(
				await post("/shared-expenses", input),
				c.create,
				201,
			);
			const saved = await row(made.id);
			expect(saved?.paidById).toBe(martin.user.id);
			expect(saved?.splitMode).toBe(split.splitMode);
			const savedShares = new Map(
				(saved?.splitParticipants ?? []).map((p) => [
					p.participantId,
					Math.round(Number(p.shareAmount) * 100),
				]),
			);
			expect([...savedShares.values()].reduce((a, b) => a + b, 0)).toBe(10000);
			// What the dry run showed is what was saved.
			for (const s of preview.detail.shares)
				expect(savedShares.get(s.id)).toBe(s.after?.minor);
		}
	});

	it("refuses a custom split that does not add up, on the preview too", async () => {
		const input = body({
			splitMode: "PERCENTAGE",
			splitWith: [
				{ type: "user", id: sofia.user.id, sharePercentage: "60" },
				{ type: "user", id: martin.user.id, sharePercentage: "30" },
			],
		});
		await expectProblem(
			await post("/shared-expenses/preview", input),
			400,
			"bad_request",
		);
		await expectProblem(
			await post("/shared-expenses", input),
			400,
			"bad_request",
		);
	});

	it("lets the other person accept or reject their share", async () => {
		const accepted = await add({ description: "To accept" });
		await waiting(accepted.id);
		const ok = await expectBody<Verification>(
			await post(`/shared-expenses/${accepted.id}/accept`, {}, asMartin),
			c.accept,
		);
		expect(ok.participants.find((p) => p.id === martin.user.id)?.status).toBe(
			"ACCEPTED",
		);
		const again = await post(
			`/shared-expenses/${accepted.id}/accept`,
			{},
			asMartin,
		);
		expect(again.status).toBe(200);

		const rejected = await add({ description: "To reject" });
		await waiting(rejected.id);
		const no = await expectBody<Verification>(
			await post(
				`/shared-expenses/${rejected.id}/reject`,
				{ reason: "Not mine" },
				asMartin,
			),
			c.reject,
		);
		expect(no.status).toBe("disputed");
		await expect(
			adminDb.splitParticipant.findFirst({
				where: { transactionId: rejected.id, participantId: martin.user.id },
			}),
		).resolves.toMatchObject({
			verificationStatus: "REJECTED",
			rejectionReason: "Not mine",
		});

		await expectProblem(
			await post(`/shared-expenses/${accepted.id}/accept`, {}, asLucia),
			404,
			"not_found",
		);
	});

	it("previews accepting and rejecting, and takes each back from its token", async () => {
		const made = await add({ description: "Answer me" });
		await waiting(made.id);
		const mine = async () =>
			(await row(made.id))?.splitParticipants.find(
				(p) => p.participantId === martin.user.id,
			);

		const was = await mine();
		const dry = await expectBody<Preview>(
			await post(`/shared-expenses/${made.id}/accept/preview`, {}, asMartin),
			c.previewAccept,
		);
		expect(dry.changes).toBeInstanceOf(Array);
		expect((await mine())?.verificationStatus).toBe("PENDING");

		const ok = await expectBody<Verification & { undo: string }>(
			await post(`/shared-expenses/${made.id}/accept`, {}, asMartin),
			c.accept,
		);
		expect((await mine())?.verificationStatus).toBe("ACCEPTED");
		await expectBody(
			await post("/shared-expenses/undo", { token: ok.undo }, asMartin),
			c.undo,
		);
		// Back exactly as it was, stamp included.
		expect(await mine()).toMatchObject({
			verificationStatus: "PENDING",
			verifiedAt: was?.verifiedAt,
		});
		// A token works once.
		await expectProblem(
			await post("/shared-expenses/undo", { token: ok.undo }, asMartin),
			409,
			"conflict",
		);

		await expectBody<Preview>(
			await post(
				`/shared-expenses/${made.id}/reject/preview`,
				{ reason: "Not mine" },
				asMartin,
			),
			c.previewReject,
		);
		expect((await mine())?.verificationStatus).toBe("PENDING");
		const no = await expectBody<Verification & { undo: string }>(
			await post(
				`/shared-expenses/${made.id}/reject`,
				{ reason: "Not mine" },
				asMartin,
			),
			c.reject,
		);
		expect(await mine()).toMatchObject({
			verificationStatus: "REJECTED",
			rejectionReason: "Not mine",
		});
		await expectBody(
			await post("/shared-expenses/undo", { token: no.undo }, asMartin),
			c.undo,
		);
		expect(await mine()).toMatchObject({
			verificationStatus: "PENDING",
			rejectionReason: null,
		});
	});

	it("refuses to take an answer back once the share changed again", async () => {
		const made = await add({ description: "Answered twice" });
		await waiting(made.id);
		const first = await expectBody<Verification & { undo: string }>(
			await post(`/shared-expenses/${made.id}/accept`, {}, asMartin),
			c.accept,
		);
		await post(`/shared-expenses/${made.id}/reject`, {}, asMartin);
		await expectProblem(
			await post("/shared-expenses/undo", { token: first.undo }, asMartin),
			409,
			"conflict",
		);
	});

	it("refuses to take an answer back once the expense is settled", async () => {
		const made = await add({ description: "Locked after answering" });
		await waiting(made.id);
		const answered = await expectBody<Verification & { undo: string }>(
			await post(`/shared-expenses/${made.id}/accept`, {}, asMartin),
			c.accept,
		);
		await adminDb.sharedTransaction.update({
			where: { id: made.id },
			data: { isLocked: true },
		});
		await expectProblem(
			await post("/shared-expenses/undo", { token: answered.undo }, asMartin),
			409,
			"share_locked",
		);
		await expectProblem(
			await post(
				"/shared-expenses/undo/preview",
				{ token: answered.undo },
				asMartin,
			),
			409,
			"share_locked",
		);
		// The share was left as answered.
		await expect(
			adminDb.splitParticipant.findFirst({
				where: { transactionId: made.id, participantId: martin.user.id },
			}),
		).resolves.toMatchObject({ verificationStatus: "ACCEPTED" });
	});

	it("answers a refused answer with a problem code of its own, in the preview and the write", async () => {
		// A pair of their own per case: a balance is the whole pair's, so one
		// case's expenses must not cover another's payment.
		const world = async () => {
			const payer = await arsUser();
			const debtor = await arsUser();
			return {
				payer,
				debtor,
				asDebtor: await asMobile(debtor.user.id),
				seed: (description: string, extra: Record<string, unknown> = {}) =>
					seedFor(payer, debtor, description, extra),
			};
		};
		const seedFor = (
			payer: TestUser,
			debtor: TestUser,
			description: string,
			extra: Record<string, unknown> = {},
		) =>
			adminDb.sharedTransaction.create({
				data: {
					description,
					amount: "90",
					currency: "ARS",
					date: new Date("2026-10-10"),
					paidByType: "user",
					paidById: payer.user.id,
					createdByType: "user",
					createdById: payer.user.id,
					splitParticipants: {
						create: [
							{
								participantType: "user",
								participantId: payer.user.id,
								shareAmount: "45",
								verificationStatus: "ACCEPTED",
							},
							{
								participantType: "user",
								participantId: debtor.user.id,
								shareAmount: "45",
								verificationStatus: "PENDING",
							},
						],
					},
					...extra,
				},
			});
		const refuse = async (
			asDebtor: Record<string, string>,
			id: string,
			choice: "accept" | "reject",
			code: string,
		) => {
			for (const path of [
				`/shared-expenses/${id}/${choice}/preview`,
				`/shared-expenses/${id}/${choice}`,
			])
				await expectProblem(await post(path, {}, asDebtor), 409, code);
		};

		// Settled: neither answer may change.
		const a = await world();
		const settled = await a.seed("Settled already", { isLocked: true });
		await refuse(a.asDebtor, settled.id, "reject", "share_locked");
		await refuse(a.asDebtor, settled.id, "accept", "share_locked");

		// A correction of an expense is undone, not rejected (the corrected one too).
		const b = await world();
		const corrected = await b.seed("Has a correction");
		await b.seed("The correction", { correctsId: corrected.id });
		await refuse(b.asDebtor, corrected.id, "reject", "share_is_correction");

		// The debtor paid ARS 45 already: rejecting would leave the payer owing him.
		const c2 = await world();
		const paid = await c2.seed("Paid already");
		const { payer, debtor } = c2;
		await adminDb.settlement.create({
			data: {
				fromParticipantType: "user",
				fromParticipantId: debtor.user.id,
				toParticipantType: "user",
				toParticipantId: payer.user.id,
				amount: "45",
				currency: "ARS",
				status: "FINALIZED",
			},
		});
		await refuse(
			c2.asDebtor,
			paid.id,
			"reject",
			"share_reject_reverses_payment",
		);

		// Nothing was written by any of them.
		for (const [id, who] of [
			[settled.id, a.debtor],
			[corrected.id, b.debtor],
			[paid.id, debtor],
		] as const)
			expect(
				(await row(id))?.splitParticipants.find(
					(p) => p.participantId === who.user.id,
				)?.verificationStatus,
			).toBe("PENDING");
	});

	it("refuses another person's undo token for an answer", async () => {
		const made = await add({ description: "Not yours to undo" });
		await waiting(made.id);
		const answered = await expectBody<Verification & { undo: string }>(
			await post(`/shared-expenses/${made.id}/reject`, {}, asMartin),
			c.reject,
		);
		for (const headers of [as, asLucia]) {
			await expectProblem(
				await post("/shared-expenses/undo", { token: answered.undo }, headers),
				400,
				"bad_request",
			);
		}
		await expect(
			adminDb.splitParticipant.findFirst({
				where: { transactionId: made.id, participantId: martin.user.id },
			}),
		).resolves.toMatchObject({ verificationStatus: "REJECTED" });
		// The owner can still take it back.
		await expectBody(
			await post("/shared-expenses/undo", { token: answered.undo }, asMartin),
			c.undo,
		);
	});

	it("gives a participant who is not the creator what the web gives", async () => {
		const made = await add({ description: "Sofia's" });
		const edit = {
			...body({ description: "Martin's edit", amount: "10" }),
			id: made.id,
		};
		await expectProblem(
			await put(`/shared-expenses/${made.id}`, edit, asMartin),
			403,
			"forbidden",
		);
		await expectProblem(
			await del(`/shared-expenses/${made.id}`, {}, asMartin),
			403,
			"forbidden",
		);
		expect((await row(made.id))?.description).toBe("Sofia's");
	});

	it("keeps a split to the people on it", async () => {
		const made = await add({ description: "Private" });
		const edit = { ...body({ description: "Lucia's edit" }), id: made.id };
		await expectProblem(
			await post(`/shared-expenses/${made.id}/preview`, edit, asLucia),
			404,
			"not_found",
		);
		await expectProblem(
			await put(`/shared-expenses/${made.id}`, edit, asLucia),
			404,
			"not_found",
		);
		await expectProblem(
			await del(`/shared-expenses/${made.id}`, {}, asLucia),
			404,
			"not_found",
		);
		await expectProblem(
			await post(`/shared-expenses/${made.id}/reject`, {}, asLucia),
			404,
			"not_found",
		);
		await expectProblem(
			await post("/shared-expenses/undo", { token: made.undo }, asLucia),
			400,
			"bad_request",
		);
		expect((await row(made.id))?.description).toBe("Private");
	});

	it("edits a split, previews it, and undoes and redoes the edit", async () => {
		const made = await add({ description: "Edit me" });
		const before = await owedToYou();
		const edit = {
			...body({ amount: "120", description: "Edited" }),
			id: made.id,
		};
		const preview = await expectBody<Preview>(
			await post(`/shared-expenses/${made.id}/preview`, edit),
			c.previewUpdate,
		);
		const delta = preview.changes.find((x) => x.id === "owed.owedToYou")?.delta;
		expect(delta).toEqual(ars(1500));
		expect((await row(made.id))?.description).toBe("Edit me");

		const edited = await expectBody<Write>(
			await put(`/shared-expenses/${made.id}`, edit),
			c.update,
		);
		expect(await owedToYou()).toBe(before + 1500);
		expect(Number((await row(made.id))?.amount)).toBe(120);

		const undone = await expectBody<{ id: string; redo: string | null }>(
			await post("/shared-expenses/undo", { token: edited.undo }),
			c.undo,
		);
		expect(Number((await row(made.id))?.amount)).toBe(90);
		expect((await row(made.id))?.description).toBe("Edit me");
		expect(await owedToYou()).toBe(before);

		await expectBody(
			await post("/shared-expenses/undo", { token: undone.redo }),
			c.undo,
		);
		expect(Number((await row(made.id))?.amount)).toBe(120);
	});

	it("keeps the people when the split is left out, scales set amounts, and names each share", async () => {
		const made = await add({
			description: "Set shares",
			splitMode: "EXACT",
			splitWith: [
				{ type: "user", id: sofia.user.id, shareAmount: "30" },
				{ type: "user", id: martin.user.id, shareAmount: "60" },
			],
		});
		const { splitWith: _, ...rest } = body({
			amount: "120",
			description: "Set shares",
			splitMode: "EXACT",
		});
		const edit = { ...rest, id: made.id };
		type Share = {
			id: string;
			name: string;
			you: boolean;
			before: Money | null;
			after: Money | null;
		};
		const preview = await expectBody<
			Preview & {
				detail: { kind: string; shares: Share[]; updatedAt: string };
			}
		>(await post(`/shared-expenses/${made.id}/preview`, edit), c.previewUpdate);
		expect(preview.detail.kind).toBe("sharedExpense.update");
		// The expense's own, not the dry run's.
		const { updatedAt } = await adminDb.sharedTransaction.findUniqueOrThrow({
			where: { id: made.id },
		});
		expect(preview.detail.updatedAt).toBe(updatedAt.toISOString());
		const shares = Object.fromEntries(
			preview.detail.shares.map((s) => [s.id, s]),
		);
		expect(shares[sofia.user.id]).toMatchObject({
			you: true,
			before: ars(3000),
			after: ars(4000),
		});
		expect(shares[martin.user.id]).toMatchObject({
			you: false,
			before: ars(6000),
			after: ars(8000),
		});
		expect(shares[martin.user.id]?.name).not.toBe("");
		// The dry run wrote nothing.
		expect(Number((await row(made.id))?.amount)).toBe(90);

		await expectBody<Write>(
			await put(`/shared-expenses/${made.id}`, edit),
			c.update,
		);
		const saved = await row(made.id);
		expect(
			saved?.splitParticipants
				.map((p) => [p.participantId, Number(p.shareAmount)])
				.sort(),
		).toEqual(
			[
				[martin.user.id, 80],
				[sofia.user.id, 40],
			].sort(),
		);
	});

	it("an edit made on an older expense is refused and moves nobody's share; on the newer one it is saved", async () => {
		const made = await add({ description: "Asado" });
		const read = async () =>
			expectBody<{ updatedAt: string }>(
				await call(`/shared-expenses/${made.id}`, { headers: as }),
				c.get,
			);
		const { updatedAt: opened } = await read();
		const edit = (over: Record<string, unknown>) => {
			const { splitWith: _, ...rest } = body({ description: "Asado", ...over });
			return { ...rest, id: made.id };
		};
		const path = `/shared-expenses/${made.id}`;
		// Another phone: 90 is 120, and set amounts in place of halves.
		await expectBody(
			await put(path, {
				...body({
					amount: "120",
					description: "Asado",
					splitMode: "EXACT",
					splitWith: [
						{ type: "user", id: sofia.user.id, shareAmount: "20" },
						{ type: "user", id: martin.user.id, shareAmount: "100" },
					],
				}),
				id: made.id,
				expectedUpdatedAt: opened,
			}),
			c.update,
		);
		// This one only gives it another name, and sends what it opened with.
		const old = {
			...edit({ description: "Asado at home" }),
			expectedUpdatedAt: opened,
		};
		await expectProblem(
			await post(`${path}/preview`, old),
			409,
			"expense_changed",
		);
		await expectProblem(await put(path, old), 409, "expense_changed");
		const shares = async () =>
			Object.fromEntries(
				((await row(made.id))?.splitParticipants ?? []).map((p) => [
					p.participantId,
					Number(p.shareAmount),
				]),
			);
		const theirs = { [sofia.user.id]: 20, [martin.user.id]: 100 };
		expect((await row(made.id))?.description).toBe("Asado");
		expect(await shares()).toEqual(theirs);

		const next = {
			...edit({
				amount: "120",
				description: "Asado at home",
				splitMode: "EXACT",
			}),
			expectedUpdatedAt: (await read()).updatedAt,
		};
		await expectBody(await post(`${path}/preview`, next), c.previewUpdate);
		await expectBody(await put(path, next), c.update);
		expect((await row(made.id))?.description).toBe("Asado at home");
		expect(await shares()).toEqual(theirs);
	});

	it("an answer to a share does not make an open edit an old one", async () => {
		const made = await add({ description: "Answered" });
		await waiting(made.id);
		const { updatedAt } = await expectBody<{ updatedAt: string }>(
			await call(`/shared-expenses/${made.id}`, { headers: as }),
			c.get,
		);
		await expectBody(
			await post(`/shared-expenses/${made.id}/accept`, {}, asMartin),
			c.accept,
		);
		await expectBody(
			await put(`/shared-expenses/${made.id}`, {
				...body({ description: "Answered, renamed" }),
				id: made.id,
				expectedUpdatedAt: updatedAt,
			}),
			c.update,
		);
	});

	it("refuses a new splitMode without splitWith, and changes nothing", async () => {
		const made = await add({
			description: "Keep my mode",
			splitMode: "EXACT",
			splitWith: [
				{ type: "user", id: sofia.user.id, shareAmount: "63" },
				{ type: "user", id: martin.user.id, shareAmount: "27" },
			],
		});
		const { splitWith: _, ...rest } = body({
			description: "Keep my mode",
			splitMode: "EQUAL",
		});
		const edit = { ...rest, id: made.id };
		for (const res of [
			await post(`/shared-expenses/${made.id}/preview`, edit),
			await put(`/shared-expenses/${made.id}`, edit),
		])
			await expectProblem(res, 400, "bad_request");
		const saved = await row(made.id);
		expect(saved?.splitMode).toBe("EXACT");
		expect(
			saved?.splitParticipants.map((p) => Number(p.shareAmount)).sort(),
		).toEqual([27, 63]);
	});

	it("splits again in the new currency's minor units when only the currency changes", async () => {
		await adminDb.exchangeRate.upsert({
			where: {
				date_currency_type: { date: today, currency: "JPY", type: "blue" },
			},
			create: { date: today, currency: "JPY", type: "blue", rate: "150" },
			update: { rate: "150" },
		});
		const made = await add({
			amount: "100",
			description: "Thirds",
			splitMode: "EXACT",
			splitWith: [
				{ type: "user", id: sofia.user.id, shareAmount: "33.33" },
				{ type: "user", id: martin.user.id, shareAmount: "66.67" },
			],
		});
		const { splitWith: _, ...rest } = body({
			amount: "100",
			currency: "JPY",
			description: "Thirds",
			splitMode: "EXACT",
		});
		await expectBody<Write>(
			await put(`/shared-expenses/${made.id}`, { ...rest, id: made.id }),
			c.update,
		);
		const saved = await row(made.id);
		expect(saved?.currency).toBe("JPY");
		const shares = Object.fromEntries(
			(saved?.splitParticipants ?? []).map((p) => [
				p.participantId,
				p.shareAmount.toString(),
			]),
		);
		// Whole yen, in the same proportion; the leftover yen goes to the payer.
		expect(Number(shares[sofia.user.id])).toBe(34);
		expect(Number(shares[martin.user.id])).toBe(66);
	});

	it("takes an add back and tells nobody, with a preview that matches", async () => {
		const before = await owedToYou();
		const made = await add({ description: "Oops" });
		expect(await owedToYou()).toBe(before + 4500);
		const preview = await expectBody<Preview>(
			await post("/shared-expenses/undo/preview", { token: made.undo }),
			c.previewUndo,
		);
		expect(
			preview.changes.find((x) => x.id === "owed.owedToYou")?.delta,
		).toEqual(ars(-4500));
		expect(await row(made.id)).not.toBeNull();
		const undone = await expectBody<{ redo: string | null }>(
			await post("/shared-expenses/undo", { token: made.undo }),
			c.undo,
		);
		expect(undone.redo).toBeNull();
		expect(await row(made.id)).toBeNull();
		expect(await owedToYou()).toBe(before);
	});

	it("asks to confirm a delete that erases a debt, and previews both ways", async () => {
		const made = await add({ description: "Delete me" });
		const before = await owedToYou();
		const path = `/shared-expenses/${made.id}`;
		await expectProblem(await del(path), 409, "conflict");
		await expectProblem(
			await post(`${path}/delete/preview`, {}),
			409,
			"conflict",
		);
		expect(await row(made.id)).not.toBeNull();

		const preview = await expectBody<Preview>(
			await post(`${path}/delete/preview`, { confirmUnsettled: true }),
			c.previewDelete,
		);
		expect(
			preview.changes.find((x) => x.id === "owed.owedToYou")?.delta,
		).toEqual(ars(-4500));
		expect(await row(made.id)).not.toBeNull();

		const deleted = await expectBody<{ id: string }>(
			await del(path, { confirmUnsettled: true }),
			c.delete,
		);
		expect(deleted.id).toBe(made.id);
		expect(await row(made.id)).toBeNull();
		expect(await owedToYou()).toBe(before - 4500);
	});

	it("refuses an undo that would wipe a newer edit, and spends a token once", async () => {
		const made = await add({ description: "Dinner" });
		const edit = (amount: string, description: string) => ({
			...body({ amount, description }),
			id: made.id,
		});
		const first = await expectBody<Write>(
			await put(`/shared-expenses/${made.id}`, edit("120", "Edited")),
			c.update,
		);
		const latest = await expectBody<Write>(
			await put(`/shared-expenses/${made.id}`, edit("150", "Latest")),
			c.update,
		);
		// The first edit's undo would restore 90 "Dinner" over the newer edit.
		await expectProblem(
			await post("/shared-expenses/undo", { token: first.undo }),
			409,
			"conflict",
		);
		await expectProblem(
			await post("/shared-expenses/undo/preview", { token: first.undo }),
			409,
			"conflict",
		);
		expect(Number((await row(made.id))?.amount)).toBe(150);
		expect((await row(made.id))?.description).toBe("Latest");

		// The latest edit's undo works once; the same token again does not.
		const before = await owedToYou();
		await expectBody(
			await post("/shared-expenses/undo", { token: latest.undo }),
			c.undo,
		);
		expect(Number((await row(made.id))?.amount)).toBe(120);
		const after = await owedToYou();
		await expectProblem(
			await post("/shared-expenses/undo", { token: latest.undo }),
			409,
			"conflict",
		);
		expect(await owedToYou()).toBe(after);
		expect(after).toBe(before - 1500);
	});

	it("refuses an undo that would change the amount once a person on it answered, and keeps their answer", async () => {
		const made = await add({ description: "Dinner" });
		const edited = await expectBody<Write>(
			await put(`/shared-expenses/${made.id}`, {
				...body({ amount: "120", description: "Edited" }),
				id: made.id,
			}),
			c.update,
		);
		// An answer writes the share, not the expense, so its stamp does not move.
		await waiting(made.id);
		await expectBody<Verification>(
			await post(`/shared-expenses/${made.id}/accept`, {}, asMartin),
			c.accept,
		);
		const refused = {
			code: "conflict",
			detail:
				"Someone already answered this expense, so this edit cannot be undone.",
		};
		for (const path of [
			"/shared-expenses/undo",
			"/shared-expenses/undo/preview",
		]) {
			const res = await post(path, { token: edited.undo });
			expect(res.status).toBe(409);
			expect(await res.json()).toMatchObject(refused);
		}
		expect(Number((await row(made.id))?.amount)).toBe(120);
		expect((await row(made.id))?.description).toBe("Edited");
		expect(
			(await row(made.id))?.splitParticipants.find(
				(p) => p.participantId === martin.user.id,
			)?.verificationStatus,
		).toBe("ACCEPTED");
	});

	it("undoes a text-only edit after a person answered, and leaves their answer", async () => {
		const made = await add({ description: "Dinner" });
		await waiting(made.id);
		await expectBody<Verification>(
			await post(`/shared-expenses/${made.id}/accept`, {}, asMartin),
			c.accept,
		);
		const edited = await expectBody<Write>(
			await put(`/shared-expenses/${made.id}`, {
				...body({ description: "Dinnerr" }),
				id: made.id,
			}),
			c.update,
		);
		await expectBody(
			await post("/shared-expenses/undo", { token: edited.undo }),
			c.undo,
		);
		expect((await row(made.id))?.description).toBe("Dinner");
		expect(
			(await row(made.id))?.splitParticipants.find(
				(p) => p.participantId === martin.user.id,
			)?.verificationStatus,
		).toBe("ACCEPTED");
	});

	it("refuses more decimals than the currency has, and amounts a float cannot hold", async () => {
		const usd = (over: Record<string, unknown>) =>
			post("/shared-expenses", body({ currency: "USD", ...over }));
		await expectProblem(await usd({ amount: "10.005" }), 400, "bad_request");
		await expectProblem(
			await post("/shared-expenses", body({ amount: "1234567890.12345678" })),
			400,
			"bad_request",
		);
		await expectProblem(
			await usd({
				amount: "10",
				splitMode: "EXACT",
				splitWith: [
					{ type: "user", id: sofia.user.id, shareAmount: "5.005" },
					{ type: "user", id: martin.user.id, shareAmount: "4.995" },
				],
			}),
			400,
			"bad_request",
		);
		await expectProblem(
			await put(`/shared-expenses/x`, {
				...body({ currency: "USD", amount: "0.001" }),
				id: "x",
			}),
			400,
			"bad_request",
		);
		// What the currency has is stored exactly.
		const ok = await expectBody<Write>(
			await usd({ amount: "10.01" }),
			c.create,
			201,
		);
		expect(Number((await row(ok.id))?.amount)).toBe(10.01);
		const exact = await expectBody<Write>(
			await post("/shared-expenses", body({ amount: "1234567890.12" })),
			c.create,
			201,
		);
		expect((await row(exact.id))?.amount.toString()).toBe("1234567890.12");
	});

	it("will not retract an add that someone already answered", async () => {
		const made = await add({ description: "Answered" });
		await waiting(made.id);
		await expectBody(
			await post(`/shared-expenses/${made.id}/accept`, {}, asMartin),
			c.accept,
		);
		await expectProblem(
			await post("/shared-expenses/undo", { token: made.undo }),
			409,
			"conflict",
		);
		expect(await row(made.id)).not.toBeNull();
	});

	it("refuses an amount of zero or below, adding and editing", async () => {
		const made = await add({ description: "Above zero" });
		const added = () =>
			adminDb.sharedTransaction.count({
				where: { createdById: sofia.user.id },
			});
		const before = await added();
		for (const amount of ["0", "0.00", "-100"]) {
			await expectProblem(
				await post("/shared-expenses", body({ amount })),
				400,
				"validation_failed",
			);
			await expectProblem(
				await put(`/shared-expenses/${made.id}`, {
					id: made.id,
					...body({ amount }),
				}),
				400,
				"validation_failed",
			);
		}
		expect(await added()).toBe(before);
		expect((await row(made.id))?.amount.toString()).toBe("90");
	});

	it("refuses to charge somebody outside the project, on the preview too", async () => {
		const projectId = await seedProject(sofia, [
			{ user: martin, role: "CONTRIBUTOR" },
		]);
		const input = body({
			projectId,
			splitWith: [
				{ type: "user", id: sofia.user.id },
				{ type: "user", id: lucia.user.id },
			],
		});
		for (const path of ["/shared-expenses/preview", "/shared-expenses"])
			await expectProblem(await post(path, input), 400, "bad_request");
		expect(
			await adminDb.sharedTransaction.count({ where: { projectId } }),
		).toBe(0);
	});

	it("needs write:expenses to write", async () => {
		const readOnly = await asKey(sofia.user.id, ["read"]);
		await expectProblem(
			await post("/shared-expenses", body(), readOnly),
			403,
			"missing_scope",
		);
	});
});
