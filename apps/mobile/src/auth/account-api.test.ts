import type { PhoneStore } from "@/data/device-store";
import { createOutbox } from "@/data/outbox";
import { create } from "@/data/outboxFixtures";
import { createMemoryStore } from "@/data/store";
import { flushOutbox } from "@/data/sync";
import { createEntrySender, SEND_TIMEOUT_MS } from "@/features/entry/send";
import { cipherFake } from "../../test/cipherFake";
import { removeDir, tempDir } from "../../test/nodeSqlite";
import { startStore } from "../../test/storeDisk";
import { createAccountApi } from "./account-api";
import { createTokenStore, tokenTag } from "./token-store";

// The token is kept per server, not per account, so whose it is has to be
// proved before an account's client uses it: a flush of one person's queue must
// never leave with another person's token. A fake client over a fake server.

const BASE = "https://srv.example";
type MockOptions = { signal?: AbortSignal };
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

jest.mock("@retrospend/api-contract", () => ({}));
jest.mock("expo-crypto", () => ({ randomUUID: () => "key" }));
// The real one cannot be loaded here: this one asks for the headers and calls `fetch` with a Request, as it does.
jest.mock("@retrospend/api-client", () => ({
	createRetrospendClient: (options: {
		baseUrl: string;
		authHeaders: () => Promise<Record<string, string>>;
		fetch: typeof fetch;
	}) => {
		const call = async (path: string, { signal }: MockOptions = {}) => {
			const headers = await options.authHeaders();
			const url = `${options.baseUrl}/api/v1${path}`;
			const response = await options.fetch(
				new Request(url, { headers, signal }),
			);
			if (!response.ok)
				throw Object.assign(new Error("problem"), { status: response.status });
			return response.json();
		};
		return {
			platform: { me: (_: unknown, o?: MockOptions) => call("/me", o) },
			expenses: {
				delete: ({ id }: { id: string }, o?: MockOptions) =>
					call(`/expenses/${id}`, o),
			},
		};
	},
}));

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
		.expenses.delete({ id: "e1" } as never)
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

it("the server is asked once whose the token is, and not at all when this phone has proved it", async () => {
	await createTokenStore(BASE).set("ana");
	const client = clientOf("u1");
	await Promise.allSettled([
		client.expenses.delete({ id: "e1" } as never),
		client.expenses.delete({ id: "e2" } as never),
	]);
	await client.expenses.delete({ id: "e3" } as never).catch(() => undefined);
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
		client.expenses.delete({ id: "e1" } as never).catch(() => undefined);
	await send();
	expect(sent).toEqual([]);
	online = true;
	// The same client asks again once there is a network.
	await send();
	expect(sent.map(({ path }) => path)).toEqual(["/me", "/expenses/e1"]);
	sent = [];
	// The session finds out who it is with the client of whoever it showed.
	const me = await clientOf("u1").platform.me();
	expect(me).toMatchObject({ id: "u2" });
	expect(sent.map(({ path }) => path)).toEqual(["/me"]);
});

describe("a server that never answers whose the token is", () => {
	beforeEach(async () => {
		jest.useFakeTimers();
		await createTokenStore(BASE).set("ana");
		hung = true;
	});
	afterEach(() => jest.useRealTimers());
	const remove = (
		client: ReturnType<typeof clientOf>,
		id: string,
		signal?: AbortSignal,
	) =>
		client.expenses.delete({ id } as never, { signal } as never).then(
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
				client.expenses.delete({ id: "e1" } as never, o as never);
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
