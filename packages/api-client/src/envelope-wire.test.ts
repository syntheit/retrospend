import { describe, expect, it, vi } from "vitest";
import {
	dispatchEnvelope,
	ENVELOPE_TARGET_ENTITY,
	ENVELOPE_UPDATE_ENTITY,
	envelopeBodyOf,
	envelopeVersionOf,
	isEnvelopeEntry,
	previewEnvelope,
	undoEnvelopeChange,
} from "./envelope-wire";
import { createRetrospendClient, type RetrospendClient } from "./index";

const ID = "0b1f6d6e-3c1a-4f1e-9a57-5c1f4d3a2b10";
const CHANGE = "7a1d1c1e-5b0e-4f5c-9c33-0a4a1c0f8a22";
const ENVELOPE = "d1000000-0000-4000-8000-000000000001";
const GROUP = "c1000000-0000-4000-8000-000000000001";
const OPTIONS = {
	context: { idempotencyKey: "k" },
	signal: new AbortController().signal,
};
const TARGET = {
	kind: "MONTHLY",
	amount: "200000.00",
	mode: "REFILL",
	cadence: "MONTH",
};

function fakeApi() {
	const done = (undo: string | null, version = 5) =>
		vi.fn(async (..._args: unknown[]) => ({ result: { version }, undo }));
	const budget = {
		setTarget: done("t-target", 5),
		updateEnvelope: done(null, 6),
		undoChange: done(null, 7),
		previewSetTarget: vi.fn(async (..._args: unknown[]) => ({ p: "t" })),
		previewUpdateEnvelope: vi.fn(async (..._args: unknown[]) => ({ p: "u" })),
	};
	return { budget, api: { budget } as unknown as RetrospendClient };
}

const entry = (
	entity: string,
	payload: unknown,
	baseVersion: unknown = "4",
) => ({
	clientId: CHANGE,
	entity,
	kind: "update",
	baseVersion,
	payload,
});

describe("dispatchEnvelope", () => {
	it("sends a set-target under the entry's change id with the version it was based on, and answers the version and token", async () => {
		const { budget, api } = fakeApi();
		const sent = await dispatchEnvelope(
			api,
			entry(ENVELOPE_TARGET_ENTITY, {
				id: ID,
				envelopeId: ENVELOPE,
				kind: "MONTHLY",
				target: TARGET,
				title: "Dining",
				expectedVersion: 99,
			}),
			OPTIONS,
		);
		expect(budget.setTarget).toHaveBeenCalledWith(
			{
				id: CHANGE,
				envelopeId: ENVELOPE,
				kind: "MONTHLY",
				target: TARGET,
				expectedVersion: 4,
			},
			OPTIONS,
		);
		expect(sent).toEqual({ undo: "t-target", version: "5" });
	});

	it("sends a clear of the target with its null, not left out", async () => {
		const { budget, api } = fakeApi();
		await dispatchEnvelope(
			api,
			entry(ENVELOPE_TARGET_ENTITY, {
				envelopeId: ENVELOPE,
				kind: "NONE",
				target: null,
			}),
			OPTIONS,
		);
		expect(budget.setTarget.mock.calls[0]?.[0]).toEqual({
			id: CHANGE,
			envelopeId: ENVELOPE,
			kind: "NONE",
			target: null,
			expectedVersion: 4,
		});
	});

	it("sends a name only when the payload holds one, a group (null too) only when it holds one, and never an icon, a color, the categories or the title", async () => {
		const { budget, api } = fakeApi();
		const sent = await dispatchEnvelope(
			api,
			entry(ENVELOPE_UPDATE_ENTITY, {
				envelopeId: ENVELOPE,
				groupId: null,
				icon: "x",
				color: "red",
				categoryIds: [ID],
				title: "Dining",
			}),
			OPTIONS,
		);
		const body = budget.updateEnvelope.mock.calls[0]?.[0] as Record<
			string,
			unknown
		>;
		expect(body).toEqual({
			id: CHANGE,
			envelopeId: ENVELOPE,
			groupId: null,
			expectedVersion: 4,
		});
		expect(body).not.toHaveProperty("name");
		// A token the server did not give is "".
		expect(sent).toEqual({ undo: "", version: "6" });
		await dispatchEnvelope(
			api,
			entry(ENVELOPE_UPDATE_ENTITY, {
				envelopeId: ENVELOPE,
				name: "Dining out",
				groupId: GROUP,
			}),
			OPTIONS,
		);
		expect(budget.updateEnvelope.mock.calls[1]?.[0]).toEqual({
			id: CHANGE,
			envelopeId: ENVELOPE,
			name: "Dining out",
			groupId: GROUP,
			expectedVersion: 4,
		});
	});

	it("never sends with no version: a chain that resolved to nothing, no base, text that is no whole number", async () => {
		const { budget, api } = fakeApi();
		for (const base of [{ after: "x" }, null, "", "4.5", "-1", "v4"])
			await expect(
				dispatchEnvelope(
					api,
					entry(
						ENVELOPE_UPDATE_ENTITY,
						{ envelopeId: ENVELOPE, name: "x" },
						base,
					),
					OPTIONS,
				),
			).rejects.toThrow();
		expect(budget.updateEnvelope).not.toHaveBeenCalled();
		expect(envelopeVersionOf({ baseVersion: "0" })).toBe(0);
		expect(envelopeVersionOf({ baseVersion: "12" })).toBe(12);
	});

	it("sends nothing for a payload that is no body, an entity it does not know, or a body missing what the route needs", async () => {
		const { budget, api } = fakeApi();
		const bad: [string, unknown][] = [
			[ENVELOPE_UPDATE_ENTITY, null],
			[ENVELOPE_UPDATE_ENTITY, [1]],
			[ENVELOPE_UPDATE_ENTITY, { name: "x" }],
			[ENVELOPE_UPDATE_ENTITY, { envelopeId: ENVELOPE }],
			[ENVELOPE_UPDATE_ENTITY, { envelopeId: ENVELOPE, icon: "x" }],
			[ENVELOPE_TARGET_ENTITY, { envelopeId: ENVELOPE, kind: "NONE" }],
			[ENVELOPE_TARGET_ENTITY, { envelopeId: ENVELOPE, target: null }],
			["budget", { envelopeId: ENVELOPE, name: "x" }],
		];
		for (const [entity, payload] of bad) {
			await expect(
				dispatchEnvelope(api, entry(entity, payload), OPTIONS),
			).rejects.toThrow();
			expect(envelopeBodyOf({ entity, payload })).toBeNull();
		}
		for (const call of Object.values(budget))
			expect(call).not.toHaveBeenCalled();
	});

	it("an answer that names no version leaves it out: nothing chained after it is stamped with a guess", async () => {
		const { budget, api } = fakeApi();
		budget.updateEnvelope.mockResolvedValueOnce({
			result: {} as { version: number },
			undo: null,
		});
		const sent = await dispatchEnvelope(
			api,
			entry(ENVELOPE_UPDATE_ENTITY, { envelopeId: ENVELOPE, name: "x" }),
			OPTIONS,
		);
		expect(sent).toEqual({ undo: "" });
		expect(sent).not.toHaveProperty("version");
	});

	it("knows its two entities and no other", () => {
		expect(isEnvelopeEntry({ entity: ENVELOPE_TARGET_ENTITY })).toBe(true);
		expect(isEnvelopeEntry({ entity: ENVELOPE_UPDATE_ENTITY })).toBe(true);
		for (const entity of ["budget", "categories", "envelopes", "accounts"])
			expect(isEnvelopeEntry({ entity })).toBe(false);
	});
});

describe("undoEnvelopeChange", () => {
	const client = (status: number, reason: string) =>
		createRetrospendClient({
			baseUrl: "https://example.test",
			fetch: (async () =>
				new Response(
					JSON.stringify({
						status,
						code: status === 400 ? "bad_request" : "conflict",
						reason,
					}),
					{ status, headers: { "content-type": "application/problem+json" } },
				)) as unknown as typeof fetch,
		});

	it("undoes an edit by its change id with the version the caller read, and answers the version after", async () => {
		const { budget, api } = fakeApi();
		expect(
			await undoEnvelopeChange(
				api,
				{ changeId: CHANGE, expectedVersion: 7 },
				OPTIONS,
			),
		).toBe(7);
		expect(budget.undoChange).toHaveBeenCalledWith(
			{ id: CHANGE, expectedVersion: 7 },
			OPTIONS,
		);
	});

	it("takes another undo of the same edit as done (no version), and any other refusal as a failure", async () => {
		const input = { changeId: CHANGE, expectedVersion: 7 };
		await expect(
			undoEnvelopeChange(client(409, "budget_already_undone"), input, OPTIONS),
		).resolves.toBeNull();
		for (const [status, reason] of [
			[400, "budget_undo_newer_first"],
			[409, "budget_envelope_changed"],
			[400, "budget_invalid"],
		] as const)
			await expect(
				undoEnvelopeChange(client(status, reason), input, OPTIONS),
			).rejects.toMatchObject({ data: { reason } });
	});
});

describe("previewEnvelope", () => {
	it("is the dry run of the same body the write sends, on the route of its kind", async () => {
		const { budget, api } = fakeApi();
		const input = {
			changeId: CHANGE,
			envelopeId: ENVELOPE,
			expectedVersion: 6,
		};
		await previewEnvelope(
			api,
			{ ...input, entity: ENVELOPE_UPDATE_ENTITY, fields: { name: "x" } },
			{ signal: OPTIONS.signal },
		);
		expect(budget.previewUpdateEnvelope).toHaveBeenCalledWith(
			{ name: "x", id: CHANGE, envelopeId: ENVELOPE, expectedVersion: 6 },
			{ signal: OPTIONS.signal },
		);
		await previewEnvelope(
			api,
			{
				...input,
				entity: ENVELOPE_TARGET_ENTITY,
				fields: { kind: "NONE", target: null },
			},
			{ signal: OPTIONS.signal },
		);
		expect(budget.previewSetTarget.mock.calls[0]?.[0]).toEqual({
			kind: "NONE",
			target: null,
			id: CHANGE,
			envelopeId: ENVELOPE,
			expectedVersion: 6,
		});
	});
});
