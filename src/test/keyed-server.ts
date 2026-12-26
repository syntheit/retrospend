import { vi } from "vitest";

/**
 * A server that knows writes by their key, as `runKeyed` and `askWrite` do
 * (src/server/api/keyed-write.ts; keyed-write.pg.test.ts holds the real ones to
 * these answers). For the web's sheets, whose tRPC calls a test mocks.
 */
export function keyedServer() {
	const ran = new Map<string, string>();
	const wordOf = (path: string, input: unknown) =>
		JSON.stringify([path, input]);
	const refused = (problem: string) =>
		Object.assign(new Error(problem), {
			data: { code: "CONFLICT", httpStatus: 409, problem },
		});
	const server = {
		/** What was stored, in order. */
		stored: [] as { path: string; input: never }[],
		/** How the next write ends for its sender; `late`: it lands when `late[n]` is called. */
		next: "answered" as "answered" | "lost" | "late",
		late: [] as (() => void)[],
		/** Nothing gets through, neither a write nor a question. */
		isOffline: false,
		/** Writes that arrived or set off. */
		presses: 0,
		asked: 0,
		answer: (_path: string, _input: never): unknown => ({}),
		ask: vi.fn(async (q: { key: string; path: string; input: unknown }) => {
			if (server.isOffline) throw new TypeError("Failed to fetch");
			server.asked += 1;
			const held = ran.get(q.key);
			if (held === undefined) return { is: "unknown" };
			return { is: held === wordOf(q.path, q.input) ? "unkept" : "reused" };
		}),
		async write(path: string, input: never, key: string | undefined) {
			if (key === undefined) throw new Error(`${path} was sent without a key`);
			server.presses += 1;
			const land = () => {
				const held = ran.get(key);
				if (held !== undefined)
					throw refused(
						held === wordOf(path, input)
							? "idempotency_replay_unavailable"
							: "idempotency_key_reused",
					);
				ran.set(key, wordOf(path, input));
				server.stored.push({ path, input });
			};
			const end = server.next;
			server.next = "answered";
			if (server.isOffline) throw new TypeError("Failed to fetch");
			if (end === "late") {
				server.late.push(land);
				throw new TypeError("Failed to fetch");
			}
			land();
			if (end === "lost") throw new TypeError("Failed to fetch");
			return server.answer(path, input);
		},
	};
	return server;
}
