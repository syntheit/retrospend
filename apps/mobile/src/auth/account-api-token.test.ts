import type { PhoneStore } from "@/data/device-store";
import { createOutbox } from "@/data/outbox";
import { create } from "@/data/outboxFixtures";
import { accountScope } from "@/data/scope";
import { createMemoryStore } from "@/data/store";
import { flushOutbox } from "@/data/sync";
import { createEntrySender, SEND_TIMEOUT_MS } from "@/features/entry/send";
import { protectionState } from "@/protection/state";
import { cipherFake } from "../../test/cipherFake";
import { removeDir, tempDir } from "../../test/nodeSqlite";
import { startStore } from "../../test/storeDisk";
import { createAccountApi } from "./account-api";
import { createTokenStore, tokenTag } from "./token-store";

// The token is kept per server, not per account, so whose it is has to be
// proved before an account's client uses it: a flush of one person's queue must
// never leave with another person's token. A fake client over a fake server.

const BASE = "https://srv.example";
const mockItems = new Map<string, string>();
const mockPhone = {} as { store: PhoneStore };
jest.mock("@/data/sqlite-store", () => ({
	get phoneStore() {
		return mockPhone.store;
	},
}));
jest.mock("@/lib/secure-store", () => ({
	secureStore: {
		getItemAsync: async (k: string) => mockItems.get(k) ?? null,
		setItemAsync: async (k: string, v: string) => void mockItems.set(k, v),
		deleteItemAsync: async (k: string) => void mockItems.delete(k),
	},
}));

jest.mock("expo-crypto", () => ({ randomUUID: () => "key" }));

let dir: string;
let sent: { path: string; token: string | null }[];
/** Whose each token is, as the server knows it. */
const owners: Record<string, string> = {
	"Bearer ana": "u1",
	"Bearer bo": "u2",
};
let online: boolean;
let hung: boolean;
let asked: number;
const server = (async (request: Request) => {
	if (!online) throw new Error("Network request failed");
	// A connection that takes the request and never answers, unless it is aborted.
	if (hung && request.url.endsWith("/me"))
		return new Promise((_, reject) => {
			asked += 1;
			request.signal.addEventListener("abort", () => reject(new Error("ab")));
		});
	const path = new URL(request.url).pathname.replace("/api/v1", "");
	const token = request.headers.get("authorization");
	sent.push({ path, token });
	const id = owners[token ?? ""];
	return new Response(
		JSON.stringify(id ? { id } : { code: "unauthorized", status: 401 }),
		{
			status: id ? 200 : 401,
			headers: { "content-type": "application/json" },
		},
	);
}) as typeof fetch;

beforeEach(async () => {
	dir = tempDir();
	mockItems.clear();
	sent = [];
	online = true;
	hung = false;
	asked = 0;
	mockPhone.store = startStore(cipherFake(dir));
});
afterEach(() => removeDir(dir));

const clientOf = (meId: string | null) =>
	createAccountApi({
		baseUrl: BASE,
		meId: () => meId,
		protection: async () => "unprotected",
		fetch: server,
	});
/** Any write of an account: what it answers does not matter here. */
const write = (meId: string | null) =>
	clientOf(meId)
		.expenses.delete({ params: { id: "e1" } } as never)
		.then(
			() => undefined,
			(error: unknown) => error,
		);
const writes = () => sent.filter(({ path }) => path !== "/me");

it("one person's write never leaves with another person's token", async () => {
	await createTokenStore(BASE).set("bo");
	const error = await write("u1");
	expect(writes()).toEqual([]);
	// No status: the queue keeps the entry and tries again later.
	expect((error as { status?: number }).status).toBeUndefined();
	await write("u2");
	expect(writes()).toEqual([{ path: "/expenses/e1", token: "Bearer bo" }]);
});

it("nor when the phone has noted whose the token is, and the account was heard of just now", async () => {
	await createTokenStore(BASE).set("bo");
	await mockPhone.store.setSignedIn({
		baseUrl: BASE,
		meId: "u2",
		token: tokenTag("bo"),
	});
	// Nothing else is asked of the server, so nothing else can stop it.
	await protectionState.learn(accountScope(BASE, "u1"), { protection: "OFF" });
	const error = await write("u1");
	expect(sent).toEqual([]);
	expect((error as Error).message).toContain("another account's");
	await write("u2");
	expect(writes()).toEqual([{ path: "/expenses/e1", token: "Bearer bo" }]);
});

it("the server is asked once whose the token is, and not at all when this phone has proved it", async () => {
	await createTokenStore(BASE).set("ana");
	const client = clientOf("u1");
	await Promise.allSettled([
		client.expenses.delete({ params: { id: "e1" } } as never),
		client.expenses.delete({ params: { id: "e2" } } as never),
	]);
	await client.expenses
		.delete({ params: { id: "e3" } } as never)
		.catch(() => undefined);
	expect(sent.filter(({ path }) => path === "/me")).toHaveLength(1);
	expect(writes()).toHaveLength(3);
	sent = [];
	await mockPhone.store.setSignedIn({
		baseUrl: BASE,
		meId: "u1",
		token: tokenTag("ana"),
	});
	await write("u1");
	expect(sent.map(({ path }) => path)).toEqual(["/expenses/e1"]);
});

it("a token that was cleared is gone for everyone who holds the store", async () => {
	const tokens = createTokenStore(BASE);
	await tokens.set("ana");
	expect(await tokens.get()).toBe("ana");
	await tokens.clear();
	expect(await tokens.get()).toBeNull();
});

it("a token that replaced the proved one has to be proved again", async () => {
	const tokens = createTokenStore(BASE);
	await tokens.set("ana");
	await mockPhone.store.setSignedIn({
		baseUrl: BASE,
		meId: "u1",
		token: tokenTag("ana"),
	});
	await tokens.set("bo");
	await write("u1");
	expect(writes()).toEqual([]);
});

it("without an answer nothing leaves, and the profile can always be asked for", async () => {
	await createTokenStore(BASE).set("bo");
	online = false;
	const client = clientOf("u2");
	const send = () =>
		client.expenses
			.delete({ params: { id: "e1" } } as never)
			.catch(() => undefined);
	await send();
	expect(sent).toEqual([]);
	online = true;
	// The same client asks again once there is a network.
	await send();
	expect(sent.map(({ path }) => path)).toEqual(["/me", "/expenses/e1"]);
	sent = [];
	// A session that does not know yet who it is finds out with its own client.
	const me = await clientOf(null).platform.me();
	expect(me).toMatchObject({ id: "u2" });
	expect(sent.map(({ path }) => path)).toEqual(["/me"]);
});

it("whose the token was in the first answer of this run, it stays", async () => {
	await createTokenStore(BASE).set("ana");
	const client = clientOf(null);
	expect(await client.platform.me()).toMatchObject({ id: "u1" });
	owners["Bearer ana"] = "u9";
	try {
		await expect(client.platform.me()).rejects.toThrow("another account");
	} finally {
		owners["Bearer ana"] = "u1";
	}
});

it("an answer that names nobody is none", async () => {
	await createTokenStore(BASE).set("ana");
	for (const id of [["u1"], 7]) {
		owners["Bearer ana"] = id as unknown as string;
		await expect(clientOf(null).platform.me()).rejects.toThrow("names nobody");
	}
	owners["Bearer ana"] = "u1";
});

describe("a server that never answers whose the token is", () => {
	beforeEach(async () => {
		jest.useFakeTimers();
		await createTokenStore(BASE).set("ana");
		// What the account is was just heard: this is about the token alone.
		await protectionState.learn(accountScope(BASE, "u1"), {
			protection: "OFF",
		});
		hung = true;
	});
	afterEach(() => jest.useRealTimers());
	const remove = (
		client: ReturnType<typeof clientOf>,
		id: string,
		signal?: AbortSignal,
	) =>
		client.expenses
			.delete({ params: { id } } as never, { signal } as never)
			.then(
				() => "sent",
				() => "rejected",
			);
	const now = <T>(work: Promise<T>) => {
		let answer: T | "waiting" = "waiting";
		void work.then((value) => {
			answer = value;
		});
		return () => answer;
	};

	it("holds nobody once the session has learned it elsewhere", async () => {
		const client = clientOf("u1");
		const first = now(remove(client, "e1"));
		await jest.advanceTimersByTimeAsync(100);
		expect([first(), asked]).toEqual(["waiting", 1]);
		await mockPhone.store.setSignedIn({
			baseUrl: BASE,
			meId: "u1",
			token: tokenTag("ana"),
		});
		const next = now(remove(client, "e2"));
		await jest.advanceTimersByTimeAsync(100);
		expect(next()).toBe("sent");
		expect(writes().map(({ path }) => path)).toEqual(["/expenses/e2"]);
	});

	it("is given 10 seconds, and is asked again by the next request", async () => {
		const client = clientOf("u1");
		const first = now(remove(client, "e1"));
		await jest.advanceTimersByTimeAsync(9_900);
		expect(first()).toBe("waiting");
		await jest.advanceTimersByTimeAsync(200);
		expect(first()).toBe("rejected");
		hung = false;
		const next = now(remove(client, "e2"));
		await jest.advanceTimersByTimeAsync(100);
		expect(next()).toBe("sent");
	});

	it("a request that is aborted, before or while it waits, rejects at once, and the others go on waiting", async () => {
		const client = clientOf("u1");
		const stop = new AbortController();
		const stopped = now(remove(client, "e1", stop.signal));
		const other = now(remove(client, "e2"));
		await jest.advanceTimersByTimeAsync(100);
		expect(stopped()).toBe("waiting");
		stop.abort();
		await jest.advanceTimersByTimeAsync(0);
		expect([stopped(), other()]).toEqual(["rejected", "waiting"]);
		const late = now(remove(client, "e3", stop.signal));
		await jest.advanceTimersByTimeAsync(0);
		expect(late()).toBe("rejected");
		expect(writes()).toEqual([]);
	});

	it("a flush ends at its own limit, or when it is stopped, and keeps the change", async () => {
		const outbox = createOutbox(createMemoryStore(), `${BASE}|u1`);
		await outbox.enqueue(create("e1"));
		const flush = (signal?: AbortSignal) => {
			const client = clientOf("u1");
			const dispatch = (_: unknown, o: { signal: AbortSignal }) =>
				client.expenses.delete({ params: { id: "e1" } } as never, o as never);
			return flushOutbox(
				outbox,
				createEntrySender({ dispatch, undo: async () => {} } as never, {
					signal,
				}),
			);
		};
		const limited = now(flush());
		await jest.advanceTimersByTimeAsync(SEND_TIMEOUT_MS + 10);
		expect(limited()).toMatchObject({ sent: 0, stopped: true });
		const stop = new AbortController();
		const stopped = now(flush(stop.signal));
		await jest.advanceTimersByTimeAsync(1000);
		stop.abort();
		await jest.advanceTimersByTimeAsync(10);
		expect(stopped()).toMatchObject({ sent: 0, stopped: true });
		expect((await outbox.all()).map((e) => e.clientId)).toEqual(["e1"]);
	});
});

describe("the question who it is", () => {
	const name = (client: ReturnType<typeof clientOf>) =>
		client.platform.me().then(
			(me) => me.id,
			(error: { status?: number }) => ["rejected", error.status],
		);
	/** The answer for Ana's token waits until it is let go; the others come at once. */
	function slowForAna(tokens: ReturnType<typeof createTokenStore>) {
		let letGo = () => {};
		const waits = new Promise<void>((done) => {
			letGo = done;
		});
		const client = createAccountApi({
			baseUrl: BASE,
			// The session's own, which knows of a new token at once.
			tokens,
			meId: () => null,
			protection: async () => "unprotected",
			fetch: (async (request: Request) => {
				if (request.headers.get("authorization") === "Bearer ana") await waits;
				return server(request);
			}) as typeof fetch,
		});
		return { client, letGo };
	}

	it("is asked again for a token that came since, and an answer for one that is gone is none", async () => {
		const tokens = createTokenStore(BASE);
		await tokens.set("ana");
		const { client, letGo } = slowForAna(tokens);
		const first = name(client);
		const alongside = name(client);
		await new Promise((done) => setTimeout(done, 10));
		await tokens.set("bo");
		expect(await name(client)).toBe("u2");
		letGo();
		// No status: nobody takes it for a session that ended.
		expect(await first).toEqual(["rejected", undefined]);
		expect(await alongside).toEqual(["rejected", undefined]);
		expect(sent.map(({ token }) => token)).toEqual(["Bearer bo", "Bearer ana"]);
	});

	it("waits 10 seconds for an answer, and no longer", async () => {
		jest.useFakeTimers();
		try {
			await createTokenStore(BASE).set("ana");
			hung = true;
			let end: unknown = "waiting";
			void name(clientOf(null)).then((v) => {
				end = v;
			});
			await jest.advanceTimersByTimeAsync(9_900);
			expect(end).toBe("waiting");
			await jest.advanceTimersByTimeAsync(200);
			expect(end).toEqual(["rejected", undefined]);
		} finally {
			jest.useRealTimers();
		}
	});
});
