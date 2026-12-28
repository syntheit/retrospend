/**
 * An ARS book with a project counted in an envelope, for what closed months
 * keep of it. By hand, in pesos:
 *
 * The book starts in September 2026 with 1,000,000. September assigns 300,000
 * to Viaje and 100,000 to Comida. The project Bariloche counts in Viaje. Sam
 * paid a dinner on September 15; your share is 120,000, category Comida. It is
 * December 20: September, October and November are closed. In December your
 * share of another one is 50,000. Everything carries.
 *
 *   September to November: Viaje 180,000, Comida 100,000, Otros 0, To assign 600,000
 *   December:              Viaje 130,000, the rest the same
 *   Sum: 830,000 = 1,000,000 - 170,000.
 */
import { randomUUID } from "node:crypto";
import { computeBook } from "@retrospend/domain/envelope/engine";
import { invariantSides } from "@retrospend/domain/envelope/invariant";
import { expect, vi } from "vitest";
import { userTransaction } from "~/server/db-tx";
import { forUser } from "~/server/services/preview";
import { adminDb, fixtureDb } from "~/test/pg-harness";
import { loadBook } from "../inputs";
import { getMonth } from "../read.service";
import { setupEnvelopeBook } from "../setup.mutation";
import { seedUser } from "./pg-fixture";

export const NOW = new Date("2026-12-20T15:00:00Z");
export const CLOSED = [202609, 202610, 202611];

/** Viaje, Comida, Otros (the default envelope) and To assign, in pesos. */
export type Row = readonly [number, number, number, number];
export const KEPT: Row = [180_000, 100_000, 0, 600_000];

export interface World {
	userId: string;
	sam: string;
	bookId: string;
	viaje: string;
	comida: string;
	otros: string;
	/** The category Comida, linked to the envelope of that name. */
	category: string;
	project: string;
}

const day = (iso: string) => new Date(`${iso}T15:00:00Z`);

/** A cost Sam paid, with your share of it. The server holds no category of a person with protection on. */
export async function cost(
	w: Pick<World, "userId" | "sam"> & { category: string | null },
	project: string | null,
	share: number,
	date: string,
) {
	const part = (participantId: string, categoryId: string | null) => ({
		participantType: "user" as const,
		participantId,
		shareAmount: share,
		verificationStatus: "ACCEPTED" as const,
		...(categoryId && { categoryId, categorySource: "USER" as const }),
	});
	const { id } = await fixtureDb.sharedTransaction.create({
		data: {
			description: "Cena",
			amount: share * 2,
			currency: "ARS",
			date: day(date),
			projectId: project,
			paidByType: "user",
			paidById: w.sam,
			createdByType: "user",
			createdById: w.sam,
			splitParticipants: {
				create: [part(w.userId, w.category), part(w.sam, null)],
			},
		},
	});
	return id;
}

/** A project of Sam's with both in it; `envelope` null counts by category. */
export async function project(
	w: Pick<World, "userId" | "sam">,
	envelope: string | null,
) {
	const { id } = await fixtureDb.project.create({
		data: {
			name: "Bariloche",
			createdById: w.sam,
			participants: {
				create: [
					{
						participantType: "user",
						participantId: w.sam,
						role: "ORGANIZER",
					},
					{
						participantType: "user",
						participantId: w.userId,
						role: "CONTRIBUTOR",
						...(envelope && {
							budgetRouting: "ENVELOPE",
							budgetEnvelopeId: envelope,
						}),
					},
				],
			},
		},
	});
	return id;
}

/** The book as the header says it, its months closed. `envelope`: where Bariloche counts. */
export async function bariloche(
	envelope: "viaje" | "category" = "viaje",
): Promise<World> {
	vi.useFakeTimers({ toFake: ["Date"], now: day("2026-09-01") });
	const { user, dining: category } = await seedUser();
	const { user: sam } = await seedUser();
	await adminDb.user.update({
		where: { id: user.id },
		data: { homeCurrency: "ARS" },
	});
	// The starting money is stored in USD too. No figure here is.
	await adminDb.exchangeRate.deleteMany({ where: { currency: "ARS" } });
	await adminDb.exchangeRate.createMany({
		data: ["official", "blue"].map((type) => ({
			currency: "ARS",
			type,
			rate: 1000,
			date: new Date("2026-08-01T00:00:00Z"),
		})),
	});
	await forUser(user.id).apply(setupEnvelopeBook, {
		style: "SAVE_FIRST",
		startingMoneyMinor: 100_000_000,
		timeZone: "UTC",
		groups: [{ key: "g", name: "Gastos", role: "SPENDING" }],
		envelopes: (
			[
				["viaje", []],
				["comida", [category]],
				["otros", []],
			] as const
		).map(([key, categoryIds]) => ({
			key,
			name: key,
			groupKey: "g",
			kind: "MONTHLY" as const,
			isDefault: key === "otros",
			categoryIds: [...categoryIds],
		})),
	});
	const book = await adminDb.budgetBook.findFirstOrThrow({
		where: { createdById: user.id },
		include: { envelopes: true },
	});
	const id = (name: string) =>
		book.envelopes.find((e) => e.name === name)?.id as string;
	const w = {
		userId: user.id,
		sam: sam.id,
		bookId: book.id,
		viaje: id("viaje"),
		comida: id("comida"),
		otros: id("otros"),
		category,
	};
	for (const [toEnvelopeId, amount] of [
		[w.viaje, 300_000],
		[w.comida, 100_000],
	] as const)
		await adminDb.budgetMovement.create({
			data: {
				id: randomUUID(),
				bookId: book.id,
				month: 202609,
				toEnvelopeId,
				amount,
				kind: "ASSIGN",
				actorUserId: user.id,
			},
		});
	const made = await project(w, envelope === "viaje" ? w.viaje : null);
	await cost(w, made, 120_000, "2026-09-15");
	await cost(w, made, 50_000, "2026-12-05");
	vi.setSystemTime(NOW);
	await getMonth(w.userId);
	return { ...w, project: made };
}

/** Every month's row, from the book's start and from its checkpoint, which must agree. */
export async function months(
	w: World,
	now = NOW,
): Promise<Record<number, Row>> {
	const read = (needFrom?: number) =>
		userTransaction(adminDb, w.userId, async (tx) => {
			const loaded = await loadBook(tx, w.userId, { now, needFrom });
			if (!loaded) throw new Error("no book");
			const state = computeBook(loaded.input);
			if (needFrom === 0) {
				const { budget, ledger } = invariantSides(loaded.input, state);
				expect(budget).toBe(ledger);
			}
			const rows = state.months
				.filter((m) => m.month <= loaded.input.currentMonth)
				.map((m) => {
					const left = (id: string) => (m.envelopes.get(id)?.left ?? 0) / 100;
					return [
						m.month,
						[
							left(w.viaje),
							left(w.comida),
							left(w.otros),
							state.toAssign(m.month).total / 100,
						],
					] as const;
				});
			return { rows, checkpoint: loaded.checkpoint?.month ?? null };
		});
	const whole = await read(0);
	const quick = await read();
	expect(quick.rows).toEqual(whole.rows.slice(-quick.rows.length));
	return Object.fromEntries(whole.rows);
}

/** Every closed month like `closed`, December like `december`. */
export const book = (closed: Row, december: Row) =>
	Object.fromEntries([
		...CLOSED.map((m) => [m, closed] as const),
		[202612, december] as const,
	]);

export type Kept = Record<string, string | null> | undefined;

/** What each close says and whether it was ever revised. */
export async function closes(w: World) {
	const rows = await adminDb.monthClose.findMany({
		where: { bookId: w.bookId },
		orderBy: { month: "asc" },
	});
	return rows.map((r) => ({
		month: r.month,
		revision: r.revision,
		recalc: r.recalc,
		projects: (r.summary as { projects?: Kept }).projects,
		left: Object.fromEntries(
			(
				r.summary as { envelopes: { id: string; left: number }[] }
			).envelopes.map((e) => [e.id, e.left / 100]),
		),
	}));
}
