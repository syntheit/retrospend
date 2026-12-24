import type { WireRecord } from "@retrospend/api-contract/protection-rows";
import type { ProtectedStore } from "@retrospend/device-sync/types";
import { expect, it } from "vitest";
import type { Marker } from "./durable-part";
import { type SwitchParts, turnOff } from "./switch";
import type { Progress } from "./turn";

// The whole flows are tested over the real routes
// (src/test/device-server/protection-switch.pg.test.ts). Here: a server that
// asks the phone to wait, which only a stand-in can do on cue.

const tooMany = (retryAfter: number) =>
	Object.assign(new Error("Too many requests"), {
		status: 429,
		code: "rate_limited",
		data: { retryAfter },
	});
const ROWS = 600;

/** A phone with 600 rows; `refuse` answers the seconds to wait for the nth page it is sent, or 0. */
function world(refuse: (call: number) => number) {
	const slept: number[] = [];
	const progress: Progress[] = [];
	const staged: unknown[] = [];
	const calls: string[] = [];
	let marker: Marker | null = null;
	let sends = 0;
	const parts = {
		api: {
			platform: { me: async () => ({ protection: "ON" }) },
			protection: {
				stageRows: async ({ rows }: { rows: unknown[] }) => {
					const wait = refuse(++sends);
					if (wait) throw tooMany(wait);
					staged.push(...rows);
				},
				turnOff: async () => void calls.push("commit"),
				dropStagedRows: async () => void calls.push("drop"),
			},
		} as never,
		timed: { short: (run) => run({}), long: (run) => run({}) },
		host: {
			sleep: async (ms: number) => void slept.push(ms),
			warn: () => undefined,
		} as never,
		authKey: "k",
		unsent: async () => 0,
		marker: {
			get: async () => marker,
			set: async (next) => {
				marker = next;
			},
		},
		newKey: () => "key",
		onProgress: (p) => void progress.push(p),
		signal: new AbortController().signal,
	} satisfies SwitchParts;
	const rows = Array.from({ length: ROWS }, (_, i) => ({
		table: "Expense",
		row: { id: String(i) },
	})) as unknown as WireRecord[];
	return {
		slept,
		progress,
		staged,
		calls,
		off: () =>
			turnOff({
				...parts,
				store: {
					sync: async () => ({ status: "ok" }),
					issues: async () => [],
				} as unknown as ProtectedStore,
				confirmed: async () => ({
					rows,
					digest: "d",
					head: { id: "h", version: 1 },
				}),
			}),
	};
}

it("waits as long as the server says between pages, and goes on with every row", async () => {
	const w = world((call) => ({ 1: 42, 3: 60 })[call] ?? 0);
	expect(await w.off()).toEqual({ ok: true });
	expect(w.slept).toEqual([42_000, 60_000]);
	expect(w.staged).toHaveLength(ROWS);
	expect(w.calls).toEqual(["commit"]);
	expect(w.progress.filter((p) => p.step === "reading")).toEqual([
		{ step: "reading", done: 0, total: ROWS },
		{ step: "reading", done: 250, total: ROWS },
		{ step: "reading", done: 500, total: ROWS },
	]);
});

it.each([
	["asks for longer than a minute", () => 900, 0],
	["never lets it through", () => 5, 3],
])(
	"gives up, says why and leaves nothing staged when the server %s",
	async (_how, refuse, waits) => {
		const w = world(refuse);
		expect(await w.off()).toEqual({
			ok: false,
			reason: "failed",
			detail: "rate_limited",
		});
		expect(w.slept).toHaveLength(waits);
		expect(w.calls).toEqual(["drop"]);
	},
);
