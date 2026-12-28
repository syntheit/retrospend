/** Writes of Beto's that bring a share of Ana's back from a copy the server kept: undos and a correction. */
import { expect } from "vitest";
import { asMobile, call } from "~/server/api/v1/core/__tests__/harness";
import { adminDb, fixtureDb } from "~/test/pg-harness";
import type { Scene } from "./scene";

export const send = async (
	s: Scene,
	method: string,
	path: string,
	body: object,
	headers = s.betoHeaders,
) => {
	const res = await call(path, { method, headers, body, idempotent: true });
	const text = await res.text();
	return { status: res.status, body: JSON.parse(text), text };
};
export const undo = (s: Scene, token: string) =>
	send(s, "POST", "/shared-expenses/undo", { token });
export const herShare = (s: Scene, transactionId: string) =>
	adminDb.splitParticipant.findFirst({
		where: { transactionId, participantId: s.ana },
		select: { id: true, categoryId: true, categorySource: true },
	});

/** Beto writes a cost again with these people on it, and names no category. */
export const edit = (
	s: Scene,
	id: string,
	people: { type: string; id: string }[],
) =>
	send(s, "PUT", `/shared-expenses/${id}`, {
		amount: "40.00",
		currency: "USD",
		description: "Dinner",
		date: "2026-12-01",
		paidBy: people[0],
		splitMode: "EQUAL",
		splitWith: people,
		projectId: id === s.filed ? s.project : null,
	});

/** Ana merges the category she files under into another, and answers with what undoes that. */
export async function mergeAway(s: Scene): Promise<string> {
	const into = await fixtureDb.category.create({
		data: { userId: s.ana, name: "Going out", color: "teal" },
	});
	const [category] = s.personal;
	const merged = await send(
		s,
		"POST",
		`/categories/${category}/merge`,
		{ targetId: into.id },
		await asMobile(s.ana),
	);
	expect(merged.status, merged.text).toBe(200);
	expect(
		await adminDb.category.count({ where: { id: category as string } }),
	).toBe(0);
	return merged.body.undo;
}

/** Each: what Beto did before, and the write that brings a share of hers from a copy; `where` finds it. */
export const COPIES: Record<
	string,
	(s: Scene) => Promise<{
		write: () => ReturnType<typeof send>;
		where: () => Promise<string>;
	}>
> = {
	"the undo of a delete": async (s) => {
		const { body } = await send(s, "DELETE", `/shared-expenses/${s.dinner}`, {
			confirmUnsettled: true,
		});
		return { write: () => undo(s, body.undo), where: async () => s.dinner };
	},
	"the undo of an edit that took her off": async (s) => {
		const { body } = await edit(s, s.dinner, [{ type: "user", id: s.beto }]);
		expect(await herShare(s, s.dinner)).toBeNull();
		return { write: () => undo(s, body.undo), where: async () => s.dinner };
	},
	"a correction of a settled cost": async (s) => {
		await adminDb.sharedTransaction.update({
			where: { id: s.dinner },
			data: { isLocked: true },
		});
		return {
			write: () =>
				send(s, "POST", `/shared-expenses/${s.dinner}/corrections`, {
					description: "Dinner",
					amount: "50.00",
					categoryId: null,
					paidBy: { type: "user", id: s.beto },
					splitMode: "EQUAL",
					splitWith: [
						{ type: "user", id: s.ana },
						{ type: "user", id: s.beto },
					],
				}),
			where: async () =>
				(
					await adminDb.sharedTransaction.findFirstOrThrow({
						where: { correctsId: s.dinner },
						select: { id: true },
					})
				).id,
		};
	},
};
