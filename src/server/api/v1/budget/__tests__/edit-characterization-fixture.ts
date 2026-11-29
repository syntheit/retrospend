/**
 * Shared pieces of the M7 tranche 2 PR0 envelope edit characterization files:
 * the two transports (v1 and tRPC) for setTarget, updateEnvelope and
 * undoChange behind one small interface, and readers of the stored envelope,
 * the change log and the month view. The world is the movement files' ARS
 * book (home ARS, Buenos Aires, month from the 5th, clock 2026-11-14T15:00Z,
 * blue 1,545; see movement-characterization-fixture.ts).
 *
 * Groups: Bills (Rent: Monthly 500.00 set aside, 50_000 minor) and Spending
 * (Dining: Monthly 200.00 refill, 20_000 minor; Spending is Everything else).
 */
import { vi } from "vitest";
import type {
	SetTargetInput,
	UpdateEnvelopeInput,
} from "~/lib/schemas/envelope-crud";
import { errorFormatter } from "~/server/api/error-formatter";
import { envelopeRouter } from "~/server/api/routers/envelope";
import { createCallerFactory } from "~/server/api/trpc";
import { getMonth } from "~/server/services/envelope/read.service";
import { adminDb } from "~/test/pg-harness";
import { makeSession } from "~/test/trpc-test-utils";
import { call } from "../../core/__tests__/harness";
import { toV1 } from "./fixtures";
import { type World, ZONE } from "./movement-characterization-fixture";

export { vi };

/** What an edit answered, or how it was refused, the same shape from both transports. */
export type EditOutcome =
	| {
			ok: true;
			result: Record<string, unknown>;
			undo: unknown;
			/** v1 only: the Idempotent-Replayed header, a stored answer sent again. */
			replayed?: boolean;
	  }
	| {
			ok: false;
			status: number;
			code: string;
			body: Record<string, unknown>;
	  };

export interface EditWire {
	name: "v1" | "trpc";
	setTarget(i: SetTargetInput): Promise<EditOutcome>;
	updateEnvelope(i: UpdateEnvelopeInput): Promise<EditOutcome>;
	undoChange(i: { id: string; expectedVersion?: number }): Promise<EditOutcome>;
	/** The v1 token route (POST /budget/undo); on tRPC the same undo is undoChange. */
	undoToken(token: unknown): Promise<EditOutcome>;
	previewSetTarget(i: SetTargetInput): Promise<Record<string, unknown>>;
	previewUpdateEnvelope(
		i: UpdateEnvelopeInput,
	): Promise<Record<string, unknown>>;
}

const HTTP: Record<string, number> = {
	BAD_REQUEST: 400,
	NOT_FOUND: 404,
	CONFLICT: 409,
};

export function v1EditWire(
	w: World,
	headersOf: (userId: string) => Promise<Record<string, string>>,
	/** A fixed Idempotency-Key for the next calls, or a fresh one each (default). */
	key?: () => string | true,
): EditWire {
	const send = async (method: string, path: string, body: unknown) => {
		const res = await call(path, {
			method,
			headers: await headersOf(w.userId),
			body: body === undefined ? undefined : toV1(body),
			idempotent: key ? key() : true,
		});
		const json = JSON.parse(await res.text()) as Record<string, unknown>;
		return { res, json };
	};
	const write = async (
		method: string,
		path: string,
		body: unknown,
	): Promise<EditOutcome> => {
		const { res, json } = await send(method, path, body);
		if (res.ok)
			return {
				ok: true,
				result: json.result as Record<string, unknown>,
				undo: json.undo,
				replayed: res.headers.get("Idempotent-Replayed") === "true",
			};
		return {
			ok: false,
			status: res.status,
			code: String(json.code),
			body: json,
		};
	};
	const preview = async (path: string, body: unknown) => {
		const { res, json } = await send("POST", `${path}/preview`, body);
		if (!res.ok) throw new Error(`preview ${path} ${res.status}`);
		return (json.detail as { result: Record<string, unknown> }).result;
	};
	const targetPath = (i: { envelopeId: string }) =>
		`/budget/envelopes/${i.envelopeId}/target`;
	const updatePath = (i: { envelopeId: string }) =>
		`/budget/envelopes/${i.envelopeId}`;
	return {
		name: "v1",
		setTarget: (i) => write("POST", targetPath(i), i),
		updateEnvelope: (i) => write("PATCH", updatePath(i), i),
		undoChange: (i) =>
			write(
				"POST",
				`/budget/changes/${i.id}/undo`,
				i.expectedVersion === undefined
					? {}
					: { expectedVersion: i.expectedVersion },
			),
		undoToken: (token) => write("POST", "/budget/undo", { token }),
		previewSetTarget: (i) => preview(targetPath(i), i),
		previewUpdateEnvelope: (i) => preview(updatePath(i), i),
	};
}

export function trpcEditWire(w: World, requestZone = ZONE): EditWire {
	const caller = () =>
		createCallerFactory(envelopeRouter)({
			session: makeSession({ id: w.userId }),
			db: w.db,
			headers: new Headers({ "x-timezone": requestZone }),
		});
	const write = async (run: () => Promise<unknown>): Promise<EditOutcome> => {
		try {
			const done = (await run()) as {
				value: Record<string, unknown>;
				undo: unknown;
			};
			return { ok: true, result: done.value, undo: done.undo };
		} catch (error) {
			const e = error as {
				code: string;
				message: string;
				cause?: { code?: string };
			};
			return {
				ok: false,
				status: HTTP[e.code] ?? 500,
				code: e.code,
				body: {
					message: e.message,
					cause: { code: e.cause?.code },
					formatted: errorFormatter({
						shape: { message: e.message, data: {} },
						error: error as never,
					}),
				},
			};
		}
	};
	return {
		name: "trpc",
		setTarget: (i) => write(() => caller().setTarget(i)),
		updateEnvelope: (i) => write(() => caller().updateEnvelope(i)),
		undoChange: (i) => write(() => caller().undoChange(i)),
		undoToken: () => {
			throw new Error("tRPC has no undo token: use undoChange");
		},
		previewSetTarget: async (i) =>
			(
				(await caller().setTargetPreview(i)) as {
					value: Record<string, unknown>;
				}
			).value,
		previewUpdateEnvelope: async (i) =>
			(
				(await caller().updateEnvelopePreview(i)) as {
					value: Record<string, unknown>;
				}
			).value,
	};
}

export const ok = (o: EditOutcome) => {
	if (!o.ok) throw new Error(`refused: ${o.status} ${JSON.stringify(o.body)}`);
	return o;
};

export const refused = (o: EditOutcome) => {
	if (o.ok) throw new Error("expected a refusal");
	return o;
};

/** The words of a refusal: v1's problem detail, tRPC's message. */
export const says = (o: EditOutcome) =>
	String(refused(o).body.detail ?? refused(o).body.message);

/** The stored envelope by name, as the database holds it (admin read, no RLS). */
export const envelopeRow = (w: World, name: string) =>
	adminDb.envelope.findUniqueOrThrow({ where: { id: w.ids[name] as string } });

/** Every change row of the book, oldest first (ties by id). */
export const changeRows = (w: World) =>
	adminDb.envelopeChange.findMany({
		where: { bookId: w.bookId },
		orderBy: [{ createdAt: "asc" }, { id: "asc" }],
	});

/** The month view as the web reads it (this also closes finished months lazily). */
export async function monthView(w: World) {
	const m = await getMonth(w.userId);
	if (!m) throw new Error("no month");
	return m;
}

export const rowOf = (m: Awaited<ReturnType<typeof monthView>>, id: string) =>
	m.groups.flatMap((g) => g.envelopes).find((e) => e.id === id);
