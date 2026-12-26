import { contract } from "@retrospend/api-contract";
import { listContractRoutes } from "@retrospend/api-contract/common";
import { placeOf } from "@retrospend/api-contract/protection-places";
import { createReadCache } from "@/data/cache";
import { createMemoryStore } from "@/data/store";
import { currentReader, type Reader, readWith } from "@/features/read/reader";
import {
	dropKept,
	KEPT_ROUTES,
	keepingAnswers,
	keptIn,
	PATIENCE_MS,
} from "./kept-answers";

const SCOPE = "https://money.example.test|me";
const LOST = new TypeError("Network request failed");
const refusal = (status: number) => Object.assign(new Error("no"), { status });

function setup() {
	const store = createMemoryStore();
	const server = {
		answer: async (_path: string): Promise<unknown> => ({ people: ["Bob"] }),
		asked: [] as string[],
	};
	const ask = (
		path: string,
		input?: object,
		{
			reader = { since: null },
			signal,
		}: { reader?: Reader | null; signal?: AbortSignal } = {},
	) =>
		keepingAnswers(
			async (route) => {
				server.asked.push(route.join("."));
				return server.answer(route.join("."));
			},
			keptIn(store, SCOPE),
			reader,
		)(path.split("."), input, { context: {}, ...(signal && { signal }) });
	return { store, server, ask };
}
const offline = async () => {
	throw LOST;
};

const each = (why: string, ...names: string[]) =>
	Object.fromEntries(names.map((name) => [name, why]));
/** The other reads the server answers for a protected account, and why the phone keeps no answer of them. */
const NOT_KEPT: Readonly<Record<string, string>> = {
	...each(
		"Security: only what is true now may be shown",
		"account.deletionPreview",
		"account.sessions",
		"invite-codes.list",
		"protection.keys",
		"protection.state",
		"push.list",
		"tokens.list",
	),
	...each(
		"The answer decides what a client does next, so an old one is wrong",
		"events.list",
		"platform.me",
		"platform.serverInfo",
		"sync.sharedRows",
		"vault.changes",
	),
	...each(
		"Money is about to move on it, which needs the server",
		"payment-methods.match",
		"people.settle",
		"projects.settleAllPlan",
	),
	...each("The links let anyone in who has them", "projects.magicLinks"),
	...each(
		"The rates are in the phone's own store, and its rate table answers",
		"currencies.bestRate",
		"currencies.dailyRates",
		"currencies.historyRates",
		"currencies.listRates",
		"currencies.rateHistory",
		"currencies.syncStatus",
	),
	...each(
		"Whoever asks cannot say that the answer is old",
		"people.ledger",
		"projects.members",
	),
	...each("A badge", "notifications.unreadCount"),
	...each("No screen reads it", "profile.getBackground"),
};

it("every read the server answers is kept, or has a reason not to be", () => {
	const reads = listContractRoutes(contract)
		.filter((r) => r.method === "GET" && placeOf(r) === "server")
		.map((r) => r.key.join("."))
		// Other people's accounts and the server itself.
		.filter((name) => !name.startsWith("admin."));
	expect([...KEPT_ROUTES, ...Object.keys(NOT_KEPT)].sort()).toEqual(
		reads.sort(),
	);
});

it("gives the last answer when the server gives none, and the server's own as soon as it does", async () => {
	const { server, ask } = setup();
	await expect(
		ask("people.list").then(() => (server.answer = offline)),
	).resolves.toBeDefined();
	for (const answer of [
		offline,
		async () => Promise.reject(refusal(503)),
		async () => Promise.reject(refusal(429)),
	]) {
		server.answer = answer;
		expect(await ask("people.list")).toEqual({ people: ["Bob"] });
		// The same call as it is written elsewhere.
		expect(await ask("people.list", {})).toEqual({ people: ["Bob"] });
	}
	server.answer = async () => ({ people: ["Eve"] });
	expect(await ask("people.list")).toEqual({ people: ["Eve"] });
	expect(server.asked).toHaveLength(8);
});

it("gives none to a call that cannot say how old it is, such as an edit that starts from the server's row", async () => {
	jest.useFakeTimers();
	try {
		const { server, ask } = setup();
		await ask("shared-expenses.get", { id: "dinner" });
		server.answer = offline;
		const edit = () =>
			ask("shared-expenses.get", { id: "dinner" }, { reader: null });
		await expect(edit()).rejects.toBe(LOST);
		let isDone = false;
		server.answer = () => new Promise(() => undefined);
		void edit().finally(() => {
			isDone = true;
		});
		await jest.advanceTimersByTimeAsync(PATIENCE_MS * 5);
		expect(isDone).toBe(false);
	} finally {
		jest.useRealTimers();
	}
});

it("tells apart what was asked for, and fails for what it never had", async () => {
	const { server, ask } = setup();
	server.answer = async () => "Bob";
	await ask("people.get", { type: "user", id: "bob" });
	server.answer = offline;
	expect(await ask("people.get", { id: "bob", type: "user" })).toBe("Bob");
	await expect(ask("people.get", { type: "user", id: "eve" })).rejects.toBe(
		LOST,
	);
});

it("an answer that the row is gone, or no longer the person's, takes the kept one with it", async () => {
	for (const status of [403, 404]) {
		const { server, ask } = setup();
		await ask("projects.get", { id: "trip" });
		await ask("projects.get", { id: "trip2" });
		server.answer = async () => Promise.reject(refusal(status));
		await expect(ask("projects.get", { id: "trip" })).rejects.toMatchObject({
			status,
		});
		server.answer = offline;
		await expect(ask("projects.get", { id: "trip" })).rejects.toBe(LOST);
		expect(await ask("projects.get", { id: "trip2" })).toBeDefined();
	}
});

it("does not wait for a connection that hangs when it has an answer, and takes the late one for the next time", async () => {
	jest.useFakeTimers();
	try {
		const { server, ask } = setup();
		let late = (_: unknown) => {};
		const hangs = () =>
			new Promise((done) => {
				late = done;
			});
		server.answer = hangs;
		// Nothing kept yet: it waits.
		let isDone = false;
		const first = ask("people.list").then((value) => {
			isDone = true;
			return value;
		});
		await jest.advanceTimersByTimeAsync(PATIENCE_MS * 5);
		expect(isDone).toBe(false);
		late("old");
		expect(await first).toBe("old");
		const second = ask("people.list");
		await jest.advanceTimersByTimeAsync(PATIENCE_MS);
		expect(await second).toBe("old");
		late("new");
		await jest.advanceTimersByTimeAsync(0);
		server.answer = offline;
		expect(await ask("people.list")).toBe("new");
	} finally {
		jest.useRealTimers();
	}
});

it("keeps no other route's answer, and none when the caller gave up", async () => {
	const { store, server, ask } = setup();
	await ask("vault.changes");
	await ask("projects.magicLinks", { id: "trip" });
	expect(await store.keys("")).toEqual([]);
	await ask("people.list");
	server.answer = offline;
	const stop = new AbortController();
	stop.abort();
	await expect(
		ask("people.list", undefined, { signal: stop.signal }),
	).rejects.toBe(LOST);
});

it("a read that got an answer of before says since when, by the oldest, and no other read does", async () => {
	const { server, ask } = setup();
	await ask("projects.list");
	await new Promise((done) => setTimeout(done, 5));
	const asked = (path: string) => {
		const reader = currentReader();
		return ask(path, undefined, { reader });
	};
	expect((await readWith(() => asked("people.list"))).since).toBeNull();
	server.answer = async (path) => {
		if (path !== "currencies.list") throw LOST;
		return "now";
	};
	const [projects, people, both, fresh, own] = await Promise.all([
		readWith(() => asked("projects.list")),
		readWith(() => asked("people.list")),
		readWith(() => Promise.all([asked("projects.list"), asked("people.list")])),
		readWith(() => asked("currencies.list")),
		readWith(async () => "of the phone"),
	]);
	expect([fresh.since, own.since]).toEqual([null, null]);
	const at = ({ since }: { since: string | null }) => Date.parse(String(since));
	expect(at(people)).toBeGreaterThan(at(projects));
	expect(at(both)).toBe(at(projects));
	expect(currentReader()).toBeNull();
});

it("goes with protection", async () => {
	const { store, ask } = setup();
	await ask("people.list");
	await store.set(`cache:${SCOPE}:home`, "{}");
	await dropKept(keptIn(store, SCOPE));
	expect(await store.keys("")).toEqual([`cache:${SCOPE}:home`]);
});

it("a session the server ended leaves none of them", async () => {
	const { store, ask } = setup();
	await ask("people.list");
	expect(await store.keys("")).toHaveLength(1);
	// As auth/session.tsx does then, over the same store.
	await createReadCache(store, SCOPE).clear();
	expect(await store.keys("")).toEqual([]);
});
