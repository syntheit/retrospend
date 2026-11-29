/**
 * M7 tranche 2 PR0: updateEnvelope (rename and regroup) as it behaves today,
 * over v1 (PATCH /budget/envelopes/{id}) and tRPC (envelope.updateEnvelope).
 * Tests only; no production behavior changes here.
 *
 * World: the movement files' ARS book with Dining's spending (ARS 40,000.00
 * plus USD 20 at blue 1,545 = 30,900.00, so 70,900.00 = 7_090_000 minor;
 * nothing assigned), month 202611, clock Nov 14. By hand:
 *   - Dining Left is -7_090_000 before and after any rename or regroup (the
 *     spending stays in its category), Everything else (Spending) Left is 0,
 *     and To assign stays 100_000_000 (spending never lowers it).
 *   - A rename or a regroup writes no movement rows, so the answer has no
 *     movements and no envelopes of its own, and `left` lists the edited
 *     envelope and Everything else (always touched), once each.
 *   - Setup numbers the envelopes in order: Rent 0, Dining 1, Spending 2, so
 *     a regroup sets sortOrder to max + 1 = 3.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { adminDb } from "~/test/pg-harness";
import {
	changeRows,
	type EditWire,
	envelopeRow,
	ok,
	refused,
	says,
	trpcEditWire,
	v1EditWire,
} from "./edit-characterization-fixture";
import { mobileFrom, uuid } from "./fixtures";
import { arsWorld, installRates } from "./movement-characterization-fixture";

vi.mock("next/headers", () => ({
	headers: async () => new Headers(),
	cookies: async () => ({ get: () => undefined }),
}));

beforeAll(async () => {
	vi.useFakeTimers({ toFake: ["Date"] });
	await installRates();
});
afterAll(() => {
	vi.useRealTimers();
});

const ars = (minor: number) => ({ minor, currency: "ARS" });
const DINING_LEFT = -7_090_000;

let n = 0;
async function setup(kind: "v1" | "trpc") {
	const w = await arsWorld();
	const wire: EditWire =
		kind === "v1"
			? v1EditWire(w, mobileFrom(`203.0.113.${60 + (n++ % 40)}`))
			: trpcEditWire(w);
	const groups = await adminDb.envelopeGroup.findMany({
		where: { bookId: w.bookId },
	});
	const group = (name: string) =>
		groups.find((g) => g.name === name)?.id as string;
	return { w, wire, bills: group("Bills"), spending: group("Spending") };
}

/** The part of an update answer the edit itself decides (no movement rows, no stamps). */
const answer = (r: Record<string, unknown>) => ({
	movements: r.movements,
	envelopes: r.envelopes,
	routed: r.routed,
	renamed: r.renamed,
	group: r.group,
	left: r.left,
});

const NOTHING_MOVED = { movements: [], envelopes: [], routed: [] };

describe.each(["v1", "trpc"] as const)("updateEnvelope over %s", (kind) => {
	it("setup numbers the envelopes 0, 1, 2 (the sortOrder arithmetic below starts here)", async () => {
		const { w } = await setup(kind);
		const rows = await adminDb.envelope.findMany({
			where: { bookId: w.bookId },
			orderBy: { sortOrder: "asc" },
			select: { name: true, sortOrder: true },
		});
		expect(rows).toEqual([
			{ name: "Rent", sortOrder: 0 },
			{ name: "Dining", sortOrder: 1 },
			{ name: "Spending", sortOrder: 2 },
		]);
	});

	it("rename only: the name changes, the group and order stay, previousName is on the change row", async () => {
		const { w, wire, spending } = await setup(kind);
		const i = {
			id: uuid(),
			envelopeId: w.ids.Dining as string,
			name: "Eating out",
		};
		const preview = await wire.previewUpdateEnvelope(i);
		const done = ok(await wire.updateEnvelope(i));
		expect(jsonOf(done.result)).toEqual(jsonOf(preview));
		expect(done.result).toMatchObject({
			changeId: i.id,
			envelopeId: w.ids.Dining,
			toAssign: { before: ars(100_000_000), after: ars(100_000_000) },
		});
		expect(answer(done.result)).toEqual({
			...NOTHING_MOVED,
			renamed: { from: "Dining", to: "Eating out" },
			group: null,
			left: [
				{
					id: w.ids.Dining,
					before: ars(DINING_LEFT),
					after: ars(DINING_LEFT),
				},
				{ id: w.ids.Spending, before: ars(0), after: ars(0) },
			],
		});
		expect(await envelopeRow(w, "Dining")).toMatchObject({
			name: "Eating out",
			groupId: spending,
			sortOrder: 1,
		});
		expect(await changeRows(w)).toMatchObject([
			{
				id: i.id,
				kind: "UPDATE",
				envelopeId: w.ids.Dining,
				previousName: "Dining",
				undoneAt: null,
				before: {
					links: [],
					movementIds: [],
					groupId: null,
					sortOrder: null,
				},
			},
		]);
	});

	it("regroup only: the group changes and the envelope goes last; the change row keeps the old group and order", async () => {
		const { w, wire, bills, spending } = await setup(kind);
		const i = {
			id: uuid(),
			envelopeId: w.ids.Dining as string,
			groupId: bills,
		};
		const done = ok(await wire.updateEnvelope(i));
		expect(answer(done.result)).toEqual({
			...NOTHING_MOVED,
			renamed: null,
			group: { from: spending, to: bills },
			left: [
				{
					id: w.ids.Dining,
					before: ars(DINING_LEFT),
					after: ars(DINING_LEFT),
				},
				{ id: w.ids.Spending, before: ars(0), after: ars(0) },
			],
		});
		// max sortOrder 2, plus 1.
		expect(await envelopeRow(w, "Dining")).toMatchObject({
			name: "Dining",
			groupId: bills,
			sortOrder: 3,
		});
		expect(await changeRows(w)).toMatchObject([
			{
				kind: "UPDATE",
				previousName: null,
				before: { groupId: { from: spending }, sortOrder: 1 },
			},
		]);
	});

	it("rename and regroup in one edit: one change row holds both", async () => {
		const { w, wire, bills, spending } = await setup(kind);
		const i = {
			id: uuid(),
			envelopeId: w.ids.Dining as string,
			name: "Eating out",
			groupId: bills,
		};
		const done = ok(await wire.updateEnvelope(i));
		expect(answer(done.result)).toMatchObject({
			renamed: { from: "Dining", to: "Eating out" },
			group: { from: spending, to: bills },
		});
		expect(await envelopeRow(w, "Dining")).toMatchObject({
			name: "Eating out",
			groupId: bills,
			sortOrder: 3,
		});
		expect(await changeRows(w)).toMatchObject([
			{
				id: i.id,
				previousName: "Dining",
				before: { groupId: { from: spending }, sortOrder: 1 },
			},
		]);
	});

	it("out of its group (null): from the old group to none", async () => {
		const { w, wire, spending } = await setup(kind);
		const i = { id: uuid(), envelopeId: w.ids.Dining as string, groupId: null };
		const done = ok(await wire.updateEnvelope(i));
		expect(answer(done.result)).toMatchObject({
			group: { from: spending, to: null },
		});
		expect(await envelopeRow(w, "Dining")).toMatchObject({
			groupId: null,
			sortOrder: 3,
		});
	});

	it("the same group is not a change, but a name that is present is a rename (M7 PR1: by presence, never by comparing the sealed name): logged, and the version moves once", async () => {
		const { w, wire, spending } = await setup(kind);
		const i = {
			id: uuid(),
			envelopeId: w.ids.Dining as string,
			name: "Dining",
			groupId: spending,
		};
		const done = ok(await wire.updateEnvelope(i));
		expect(answer(done.result)).toMatchObject({
			renamed: { from: "Dining", to: "Dining" },
			group: null,
		});
		expect(done.result).toMatchObject({ version: 1 });
		expect(await envelopeRow(w, "Dining")).toMatchObject({
			name: "Dining",
			groupId: spending,
			sortOrder: 1,
			version: 1,
		});
		// Rename follows presence: the name before is stored even when it equals the new one.
		expect(await changeRows(w)).toMatchObject([
			{
				id: i.id,
				kind: "UPDATE",
				previousName: "Dining",
				before: { groupId: null, sortOrder: null },
			},
		]);
	});

	it("left lists Everything else once when it is the envelope renamed", async () => {
		const { w, wire } = await setup(kind);
		const done = ok(
			await wire.updateEnvelope({
				id: uuid(),
				envelopeId: w.ids.Spending as string,
				name: "Everything else",
			}),
		);
		expect(answer(done.result)).toEqual({
			...NOTHING_MOVED,
			renamed: { from: "Spending", to: "Everything else" },
			group: null,
			left: [{ id: w.ids.Spending, before: ars(0), after: ars(0) }],
		});
	});

	it("a rename with a zero-row Everything else still lists it: left[] never drops the default envelope", async () => {
		// Rent has no spending at all, and Everything else holds none either: 0 and 0.
		const { w, wire } = await setup(kind);
		const done = ok(
			await wire.updateEnvelope({
				id: uuid(),
				envelopeId: w.ids.Rent as string,
				name: "Housing",
			}),
		);
		expect(answer(done.result).left).toEqual([
			{ id: w.ids.Rent, before: ars(0), after: ars(0) },
			{ id: w.ids.Spending, before: ars(0), after: ars(0) },
		]);
	});

	it("refusals: an unknown group and an unknown envelope are 404 on both wires, and write nothing", async () => {
		const { w, wire } = await setup(kind);
		const group = refused(
			await wire.updateEnvelope({
				id: uuid(),
				envelopeId: w.ids.Dining as string,
				groupId: "no-such-group",
			}),
		);
		expect(group.status).toBe(404);
		expect(says(group)).toBe("no such group");
		const envelope = refused(
			await wire.updateEnvelope({
				id: uuid(),
				envelopeId: "no-such-envelope",
				name: "X",
			}),
		);
		expect(envelope.status).toBe(404);
		expect(says(envelope)).toBe("no such envelope");
		expect(await changeRows(w)).toHaveLength(0);
	});
});

/** The answer as it goes over the wire (dates as text), so a preview and its write compare. */
function jsonOf(r: Record<string, unknown>) {
	return JSON.parse(JSON.stringify(r));
}
