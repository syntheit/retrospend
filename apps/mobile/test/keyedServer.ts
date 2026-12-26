import type { RetrospendClient } from "@retrospend/api-client";

// A server for the tests of a lost answer (not a test itself): it takes any
// write, keeps what it answered under the write's key as the real one does
// (src/server/api/v1/idempotency.ts), and lets a test say how the next write
// ends. `stored` is what was really written.

export interface Stored {
	route: string;
	input: Record<string, unknown>;
}

interface Init {
	context: { idempotencyKey: string; replayOnly?: true };
}

const problem = (status: number, code: string) =>
	Object.assign(new Error(code), { status, code, data: { status, code } });
const noAnswer = () => new TypeError("Network request failed");

export function keyedServer({
	reads = {},
	dry,
	answers = {},
}: {
	/** What the reads answer, by route. */
	reads?: Record<string, unknown>;
	/** What every dry run answers. */
	dry: unknown;
	/** What a write answers beside its undo token, by route. */
	answers?: Record<string, object>;
}) {
	const kept = new Map<string, { request: string; answer: unknown }>();
	const busy = new Set<string>();
	const stored: Stored[] = [];
	const late: (() => void)[] = [];
	const server = {
		stored,
		/** The next write is stored and its answer lost (`lost`), is still on its way (`late`), or is still being written (`busy`). */
		next: "answered" as "answered" | "lost" | "late" | "busy",
		/** The connection goes with the answer of the next write that loses it. */
		goOffline: false,
		/** It knows no `replayOnly`, as before 1.22 of the contract. */
		isOld: false,
		/** Nothing at all reaches the server. */
		isOffline: false,
		/** Whether a dry run says that the id is taken once a write is stored, as a move's does. */
		refusesTakenId: false,
		/** Writes that left the phone, whatever became of them. */
		sent: 0,
		/** Requests that asked only what became of a write. */
		asked: 0,
		/** What was on its way arrives. */
		arrive() {
			for (const land of late.splice(0)) land();
		},
		api: undefined as unknown as RetrospendClient,
	};

	function write(route: string, input: Record<string, unknown>, init: Init) {
		const { idempotencyKey: key, replayOnly } = init.context;
		const request = JSON.stringify([route, input]);
		const land = () => {
			const known = kept.get(key);
			if (known && known.request !== request)
				throw problem(422, "idempotency_key_reused");
			if (known) return known.answer;
			if (busy.has(key)) throw problem(409, "idempotency_in_progress");
			if (replayOnly && !server.isOld)
				throw problem(404, "idempotency_key_unknown");
			stored.push({ route, input });
			const answer = { ...answers[route], undo: `undo-${stored.length}` };
			kept.set(key, { request, answer });
			return answer;
		};
		if (!replayOnly) server.sent += 1;
		if (server.isOffline) throw noAnswer();
		if (replayOnly && !server.isOld) {
			server.asked += 1;
			return land();
		}
		const end = server.next;
		server.next = "answered";
		if (end === "late" || end === "busy") {
			if (end === "busy") busy.add(key);
			late.push(() => {
				busy.delete(key);
				try {
					land();
				} catch {
					// Refused: nobody hears of it any more.
				}
			});
			throw noAnswer();
		}
		const answer = land();
		if (end === "lost") {
			server.isOffline = server.goOffline;
			throw noAnswer();
		}
		return answer;
	}

	const call =
		(route: string) =>
		async (input: Record<string, unknown>, init?: Partial<Init>) => {
			if (route in reads) return reads[route];
			if (/\.preview[A-Z]/.test(route)) {
				if (server.refusesTakenId && stored.length > 0)
					throw problem(409, "id_taken");
				return dry;
			}
			if (!init?.context) throw new Error(`no key: ${route}`);
			return write(route, input, init as Init);
		};
	const group = (name: string) =>
		new Proxy({}, { get: (_, route) => call(`${name}.${String(route)}`) });
	server.api = new Proxy(
		{},
		{ get: (_, name) => group(String(name)) },
	) as RetrospendClient;
	return server;
}
