/**
 * What outlives the app in the tests of links: a server that keeps shared
 * expenses and, like the real one, the answer of every write under its key for
 * a day, and a phone's store over what it last heard of that server.
 */
import {
	createRetrospendClient,
	type RetrospendClient,
} from "@retrospend/api-client";
import {
	IDEMPOTENCY_HEADER,
	IDEMPOTENCY_TTL_MS,
	REPLAY_ONLY_HEADER,
} from "@retrospend/api-contract/common";
import { encodeProblem, problem } from "~/server/api/v1/errors";
import {
	type Action,
	type Outcome,
	type PersonalStore,
	protectedClient,
	type Refusal,
} from "../src";
import type { LinksInput, SetLinks } from "../src/links";
import { memoryNotes } from "./notes";

type Row = Record<string, unknown>;
/** What becomes of the next requests that write. */
type Fate =
	| "answered"
	| "answer lost"
	| "never arrives"
	/** The phone gives up; the request is still on its way (`land`). */
	| "times out"
	| "refused"
	/** Before anybody looks at the key. */
	| "signed out";

export function sharedWorld() {
	const rows = new Map<string, Row>();
	const undos = new Map<string, () => string>();
	const kept = new Map<string, { sent: string; answer: Row; until: number }>();
	const notes = new Map<string, unknown>();
	const world = {
		rows,
		notes,
		/** The person's links, as the phone's sealed records hold them. */
		linked: new Map<string, string | null>(),
		/** Categories nobody can read. */
		unread: new Set<string>(),
		/** Every body of a write that arrived to be run. */
		bodies: [] as Row[],
		/** Stored answers that can still be asked for before the network fails. */
		answersLeft: Number.POSITIVE_INFINITY,
		/** How many times a stored answer was asked for. */
		asked: 0,
		/** Keeps that a write ran and not what it answered, as for an answer over 64 KB. */
		keepsNoAnswer: false,
		reported: [] as { action: Action; error: Refusal }[],
		fate: "answered" as Fate,
		offline: false,
		/** The sync brings the shared rows and cannot say it has everything. */
		partly: false,
		/** A write waits for this on its way to the server. */
		road: Promise.resolve(),
		/** The sync waits for this before it reads. */
		gate: Promise.resolve(),
		/** The sync waits for this after it read. */
		tail: Promise.resolve(),
		clock: Date.parse("2026-10-15T12:00:00Z"),
		start,
		/** What was given up on arrives after all, in the order it was sent. */
		land() {
			for (const arrive of onTheWay.splice(0)) arrive();
		},
		waiting: () => [...notes.keys()].filter(isWaiting),
	};
	const onTheWay: (() => void)[] = [];
	const isWaiting = (name: string) =>
		name.startsWith("link:") &&
		(notes.get(name) as { state: string }).state !== "done";

	const refuse = (code: Parameters<typeof problem>[0]) => {
		const body = encodeProblem(problem(code));
		return Response.json(body, { status: body.status });
	};
	let made = 0;
	/** Runs a write, and answers how to take it back. */
	function run(path: string, body: Row): Row {
		if (path.endsWith("/undo")) {
			const undo = undos.get(String(body.token));
			if (!undo) throw new Error("No such undo");
			return { id: undo(), redo: redoFor(undo) };
		}
		const id = String(body.id ?? path.split("/").at(-1));
		const before = rows.get(id);
		rows.set(id, { ...body, id });
		return { id, undo: tokenFor(id, before) };
	}
	function tokenFor(id: string, before: Row | undefined): string {
		const token = `undo-${++made}`;
		undos.set(token, () => {
			if (before) rows.set(id, before);
			else rows.delete(id);
			return id;
		});
		return token;
	}
	const redoFor = (undo: () => string) => {
		const token = `redo-${++made}`;
		undos.set(token, undo);
		return token;
	};

	async function answer(request: Request): Promise<Response> {
		const path = new URL(request.url).pathname;
		if (world.offline) throw new TypeError("no network");
		if (request.method === "GET")
			return Response.json({
				...rows.get(path.split("/").at(-1) as string),
				category: null,
			});
		const sent = await request.text();
		const key = request.headers.get(IDEMPOTENCY_HEADER) ?? "";
		const found = kept.get(key);
		const stored = found && found.until > world.clock ? found : undefined;
		if (request.headers.has(REPLAY_ONLY_HEADER)) {
			world.asked++;
			if (world.answersLeft-- <= 0) throw new TypeError("no network");
			if (!stored) return refuse("idempotency_key_unknown");
		} else if (world.fate === "never arrives")
			throw new TypeError("no network");
		if (!request.headers.has(REPLAY_ONLY_HEADER)) await world.road;
		if (world.fate === "signed out") return refuse("forbidden");
		if (stored && stored.sent !== sent) return refuse("idempotency_key_reused");
		if (stored && world.keepsNoAnswer)
			return refuse("idempotency_replay_unavailable");
		if (stored) return Response.json(stored.answer);
		if (world.fate === "refused") return refuse("bad_request");
		const arrive = () => {
			const body = JSON.parse(sent) as Row;
			world.bodies.push(body);
			const answer = run(path, body);
			const until = world.clock + IDEMPOTENCY_TTL_MS;
			kept.set(key, { sent, answer, until });
			return answer;
		};
		if (world.fate === "times out") {
			onTheWay.push(arrive);
			throw new TypeError("timed out");
		}
		const told = arrive();
		if (world.fate === "answer lost") throw new TypeError("no network");
		return Response.json(told);
	}

	/** The app started: a new store over what outlived the last one. */
	function start(): RetrospendClient {
		const store: PersonalStore = {
			notes: memoryNotes(notes),
			isPartial: async () => false,
			unreadCategoryOf: async (_model, id) => {
				const linked = world.linked.get(id);
				return linked && world.unread.has(linked) ? linked : null;
			},
			report: async (action, error) => {
				world.reported.push({ action, error });
			},
			async sync() {
				await world.gate;
				const read = new Map(rows);
				await world.tail;
				if (!world.offline) here = read;
				const status = world.offline
					? "offline"
					: world.partly
						? "syncing"
						: "ok";
				return { pulled: 0, sent: 0, issues: 0, status };
			},
			async read({ route, input }): Promise<Outcome> {
				if (route[0] !== "phone") {
					const items = [...here.keys()].map((id) => ({
						id,
						category: world.linked.get(id) ?? null,
					}));
					return { ok: true, value: { items } };
				}
				const { expenseIds = [], waiting = {} } = input as LinksInput;
				const own = expenseIds.flatMap((id) => {
					const name = Object.hasOwn(waiting, id)
						? waiting[id]
						: world.linked.get(id);
					return name && !world.unread.has(name)
						? [[id, { id: name, name }]]
						: [];
				});
				return {
					ok: true,
					value: {
						categories: Object.fromEntries(own),
						excludeFromAnalytics: false,
					},
				};
			},
			async write({ input }) {
				const link = input as SetLinks;
				if (!("expense" in link)) throw new Error("Not in this test");
				const { id, categoryId } = link.expense;
				if (!here.has(id))
					return { ok: false, error: { code: "not_found", status: 404 } };
				world.linked.set(id, categoryId);
				return { ok: true, value: {} };
			},
			answerTo: async () => null,
			onChange: () => () => undefined,
		};
		const remote = createRetrospendClient({
			baseUrl: "https://example.test",
			fetch: (input, init) => answer(new Request(input as Request, init)),
		});
		return protectedClient(remote, store, {
			key: () => `0000000${++made}-0000-4000-8000-000000000000`,
			seed: async () => "seed",
			now: () => new Date(world.clock),
		});
	}
	/** The rows as the phone last heard of them: they are in its cache, so they outlive a start. */
	let here = new Map<string, Row>();
	return world;
}
