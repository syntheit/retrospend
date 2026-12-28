import { callOn } from "@retrospend/api-client";
import { contract } from "@retrospend/api-contract";
import { listContractRoutes } from "@retrospend/api-contract/common";
import { placeOf } from "@retrospend/api-contract/protection-places";
import { gotNoAnswer } from "@retrospend/device-account/turn";
import type { Action, PersonalStore } from "@retrospend/device-server";
import { createOutbox } from "@/data/outbox";
import { accountScope } from "@/data/scope";
import { createMemoryStore } from "@/data/store";
import { transportFor } from "@/data/transport";
import { flushEntries } from "@/features/entry/queue";
import { localStore } from "@/protection/local-store";
import { clearPlainCopies } from "@/protection/plain-copies";
import { protectionState } from "@/protection/state";
import { BEFORE_KNOWN, createAccountApi } from "./account-api";

// The one maker of a signed-in client, with the router in it: what a protected
// phone sends, what it answers itself, and what it does before it knows.

let mockRouterLoads = 0;
jest.mock("@retrospend/device-server", () => {
	mockRouterLoads++;
	return jest.requireActual("@retrospend/device-server");
});
let mockBundleLoads = 0;
jest.mock(
	"@retrospend/device-server/bundle",
	() => {
		mockBundleLoads++;
		return {};
	},
	{ virtual: true },
);
jest.mock("expo-crypto", () => {
	const { randomBytes, randomUUID } =
		jest.requireActual<typeof import("node:crypto")>("node:crypto");
	return {
		randomUUID,
		getRandomBytesAsync: async (n: number) => new Uint8Array(randomBytes(n)),
	};
});
jest.mock("@/lib/secure-store", () => {
	const items = new Map<string, string>();
	return {
		secureStore: {
			getItemAsync: async (k: string) => items.get(k) ?? null,
			setItemAsync: async (k: string, v: string) => void items.set(k, v),
			deleteItemAsync: async (k: string) => void items.delete(k),
		},
	};
});
jest.mock("@/protection/plain-copies", () => ({
	clearPlainCopies: jest.fn(async () => undefined),
}));
const mockSignedIn = { meId: "user-1", token: "token" };
/** The token the phone wrote down, where it is not the one in use. */
const mockNoted: { token?: string } = {};
jest.mock("./token-store", () => ({
	createTokenStore: () => ({ get: async () => mockSignedIn.token }),
	tokenTag: (token: string) => token,
}));
// Whose the token is: account-api-token.test.ts.
jest.mock("@/data/sqlite-store", () => ({
	phoneStore: {
		openedAccount: () => null,
		signedInAs: async () => ({
			baseUrl: "https://example.test",
			...mockSignedIn,
			...mockNoted,
		}),
	},
}));

const BASE = "https://example.test";
const ME = "user-1";
const scope = accountScope(BASE, ME);
const routes = listContractRoutes(contract);

let sent: string[];
/** Every byte that left in a body or an address. */
let bytes: string;
let me: () => Response | Promise<Response>;
let answer: (path: string) => Response;
const fetcher = async (input: RequestInfo | URL, init?: RequestInit) => {
	const request = new Request(input, init);
	const path = new URL(request.url).pathname;
	sent.push(`${request.method} ${path}`);
	bytes += request.url + (await request.text());
	return path.endsWith("/me") ? me() : answer(path);
};
const api = () =>
	createAccountApi({
		baseUrl: BASE,
		meId: () => ME,
		protection: () => protectionState.load(scope),
		fetch: fetcher as typeof fetch,
	});
const offline = () => {
	throw new Error("Network request failed");
};
const refusal = (status: number) => Response.json({}, { status });
const ASK = "GET /api/v1/me";
const LUNCH = {
	title: "Secret lunch",
	amount: "1",
	currency: "USD",
	date: "2026-01-02",
};
const serverSays = (protection: "ON" | "OFF") => () =>
	Response.json({ id: ME, protection });

/** What the phone kept from an earlier run: this one has not heard the server yet. */
async function kept(protection: "ON" | "OFF" | null) {
	await protectionState.turnedOff(scope);
	if (protection === "ON") await protectionState.learn(scope, { protection });
	protectionState.unheard(scope);
	if (protection === null)
		jest.spyOn(protectionState, "load").mockResolvedValueOnce("unknown");
}

function openStore(owner = scope) {
	const reads: string[] = [];
	const writes: Action[] = [];
	const store: PersonalStore = {
		read: async ({ route }) => {
			reads.push(route.join("."));
			return { ok: true, value: "here" };
		},
		write: async (action) => {
			writes.push(action);
			return { ok: true, value: "here" };
		},
		answerTo: async () => null,
		sync: async () => ({ pulled: 0, sent: 0, issues: 0, status: "ok" }),
		notes: {
			all: async () => [],
			set: async () => undefined,
			delete: async () => undefined,
		},
		isPartial: async () => false,
		unreadCategoryOf: async () => null,
		report: async () => undefined,
		onChange: () => () => undefined,
	};
	localStore.open(owner, store);
	return { reads, writes };
}
const codeOf = (call: Promise<unknown>) =>
	call.then(
		() => "answered",
		(error: { code?: string; message: string }) => error.code ?? error.message,
	);

beforeEach(() => {
	sent = [];
	bytes = "";
	me = serverSays("OFF");
	answer = () => Response.json({});
});
afterEach(() => {
	localStore.close();
	jest.restoreAllMocks();
});

it("sends every route of an account without protection, and never loads the router for it", async () => {
	await kept("OFF");
	const { reads, writes } = openStore();
	const call = callOn(api());
	for (const { key } of routes)
		await call(key, { id: "x" }, { context: {} }).catch(() => undefined);
	expect(sent.length).toBeGreaterThan(400);
	expect([reads, writes]).toEqual([[], []]);
	expect([mockRouterLoads, mockBundleLoads]).toEqual([0, 0]);
});

it("P21: no personal route call leaves a protected phone, nor a locked one, for every route of the contract", async () => {
	await kept("ON");
	const { reads, writes } = openStore();
	const call = callOn(api());
	const inPlace = (place: string) =>
		routes.filter((route) => placeOf(route) === place);
	for (const { key } of [...inPlace("phone"), ...inPlace("locked")])
		await call(key, { monthlyIncome: null, token: "x" }, { context: {} }).catch(
			() => undefined,
		);
	expect(sent).toEqual([]);
	expect(reads.length + writes.length).toBe(inPlace("phone").length);
	await call(["platform", "me"], undefined, { context: {} });
	expect(sent).toEqual(["GET /api/v1/me"]);
});

it("stamps a write with the call's key, a seed of its own and the time", async () => {
	await kept("ON");
	const { writes } = openStore();
	const client = api();
	await client.expenses.create(LUNCH, { context: { idempotencyKey: "tap" } });
	await client.expenses.create(LUNCH);
	expect(writes[0]).toMatchObject({ key: "tap", input: LUNCH });
	expect(writes[1]?.key).toBeTruthy();
	expect(writes[0]?.seed).toMatch(/^[\w-]{43}$/);
	expect(writes[1]?.seed).not.toBe(writes[0]?.seed);
	expect(Date.parse(writes[0]?.at ?? "")).not.toBeNaN();
});

it("refuses a personal route while no store is open, and never uses another account's", async () => {
	await kept("ON");
	expect(await codeOf(api().expenses.list({ limit: 1 }))).toBe(
		"protected_account",
	);
	const other = openStore(accountScope(BASE, "user-2"));
	expect(await codeOf(api().expenses.list({ limit: 1 }))).toBe(
		"protected_account",
	);
	expect(other.reads).toEqual([]);
	expect(sent).toEqual([]);
});

describe("before this run has heard the server", () => {
	it.each([null, "OFF"] as const)(
		"asks who it is once and then sends, with %s kept from before",
		async (before) => {
			await kept(before);
			const client = api();
			await Promise.all([
				codeOf(client.platform.me()),
				codeOf(client.expenses.list({ limit: 1 })),
				codeOf(client.accounts.list({})),
			]);
			expect(sent[0]).toBe(ASK);
			expect([...sent].sort()).toEqual([
				"GET /api/v1/accounts",
				"GET /api/v1/expenses",
				ASK,
			]);
			await codeOf(client.expenses.create(LUNCH));
			expect(sent).toHaveLength(4);
		},
	);

	it("sends no waiting write, new write, preview or read once another phone turned protection on", async () => {
		await kept("OFF");
		me = serverSays("ON");
		const outbox = createOutbox(createMemoryStore(), scope);
		await outbox.enqueue({
			clientId: "11111111-1111-4111-8111-111111111111",
			entity: "expenses",
			kind: "create",
			targetId: "11111111-1111-4111-8111-111111111111",
			baseVersion: null,
			payload: { ...LUNCH, id: "11111111-1111-4111-8111-111111111111" },
		});
		const client = api();
		for (let run = 0; run < 5; run++)
			await flushEntries(outbox, client, transportFor(client));
		for (const call of [
			client.expenses.create(LUNCH),
			client.expenses.previewCreate(LUNCH),
			client.search.search({ q: "Secret" }),
		])
			expect(await codeOf(call)).toBe("protected_account");
		expect(sent).toEqual([ASK]);
		expect(bytes).not.toContain("Secret");
		// It waits for the phone's own store, not in Sync issues.
		expect(await outbox.pending()).toHaveLength(1);
	});

	it.each([null, "OFF"] as const)(
		"P47: sends nothing while nobody answers, and asks again at the next call, with %s kept from before",
		async (before) => {
			await kept(before);
			me = offline;
			const client = api();
			expect(await codeOf(client.expenses.create(LUNCH))).toBe(
				"Network request failed",
			);
			expect(await codeOf(client.expenses.list({ limit: 1 }))).toBe(
				"Network request failed",
			);
			expect(sent).toEqual([ASK, ASK]);
		},
	);

	it("sends nothing personal when the answer cannot be kept", async () => {
		await kept(null);
		const { reads } = openStore();
		jest.spyOn(protectionState, "learn").mockResolvedValueOnce("unknown");
		expect(await codeOf(api().expenses.list({ limit: 1 }))).toBe("answered");
		expect(reads).toEqual(["expenses.list"]);
		expect(sent).toEqual([ASK]);
	});

	it("sends only the groups that say who it is without asking, and none of them has a route the phone answers", async () => {
		await kept(null);
		await codeOf(api().platform.serverInfo());
		expect(sent).toEqual(["GET /api/v1/server-info"]);
		sent = [];
		await kept(null);
		await codeOf(api().currencies.list({}));
		expect(sent).toEqual([ASK, "GET /api/v1/currencies"]);

		const early = routes.filter((r) => BEFORE_KNOWN.has(r.key[0] ?? ""));
		expect(new Set(early.map((r) => r.key[0]))).toEqual(BEFORE_KNOWN);
		for (const route of early)
			expect([route.key, placeOf(route)]).not.toEqual([route.key, "phone"]);
	});

	it("gives up waiting when the caller does", async () => {
		await kept("OFF");
		me = () => new Promise(() => undefined);
		const stop = new AbortController();
		const call = codeOf(
			api().expenses.list({ limit: 1 }, { signal: stop.signal }),
		);
		stop.abort();
		expect(await call).toBe("The call was given up");
	});

	it("adds one GET /me to the first screen's wait, however many reads it makes", async () => {
		await kept("OFF");
		let letGo = () => {};
		const waits = new Promise<void>((done) => {
			letGo = done;
		});
		me = async () => {
			await waits;
			return serverSays("OFF")();
		};
		const client = api();
		const reads = Array.from({ length: 8 }, () =>
			codeOf(client.accounts.list({})),
		);
		await new Promise((done) => setTimeout(done, 10));
		// All of them wait for that one question, and none leaves before it.
		expect(sent).toEqual([ASK]);
		letGo();
		await Promise.all(reads);
		expect(sent.filter((x) => x === ASK)).toHaveLength(1);
		expect(sent).toHaveLength(9);
	});
});

describe("what makes the phone ask again", () => {
	const settled = async () => {
		await kept("OFF");
		const client = api();
		await client.platform.me();
		sent = [];
		return client;
	};

	it("a call that got no answer", async () => {
		const client = await settled();
		answer = offline;
		await codeOf(client.accounts.list({}));
		me = serverSays("ON");
		expect(await codeOf(client.expenses.create(LUNCH))).toBe(
			"protected_account",
		);
		expect(sent).toEqual(["GET /api/v1/accounts", ASK]);
		expect(bytes).not.toContain("Secret");
	});

	it("a quiet minute before a write, which only an answer to this session ends", async () => {
		const client = await settled();
		const now = Date.now();
		const clock = jest.spyOn(Date, "now");
		clock.mockReturnValue(now + 50_000);
		await codeOf(client.accounts.list({}));
		clock.mockReturnValue(now + 100_000);
		await codeOf(client.expenses.create(LUNCH));
		expect(sent).toEqual(["GET /api/v1/accounts", "POST /api/v1/expenses"]);

		// Anyone may read this, so its answer says nothing about the session.
		clock.mockReturnValue(now + 155_000);
		await codeOf(client.platform.serverInfo());
		clock.mockReturnValue(now + 200_000);
		sent = [];
		me = serverSays("ON");
		expect(await codeOf(client.expenses.previewCreate(LUNCH))).toBe(
			"protected_account",
		);
		expect(sent).toEqual([ASK]);
	});

	it("nothing, once the server refused one call as protected: the phone holds everything", async () => {
		const client = await settled();
		jest.mocked(clearPlainCopies).mockClear();
		answer = () =>
			Response.json(
				{
					type: "x",
					title: "x",
					status: 403,
					code: "protected_account",
				},
				{ status: 403 },
			);
		await codeOf(client.accounts.list({}));
		expect(protectionState.peek(scope)).toBe("protected");
		expect(clearPlainCopies).toHaveBeenCalledWith(scope);
		answer = () => Response.json({});
		await codeOf(client.expenses.create(LUNCH));
		await codeOf(client.accounts.list({}));
		expect(sent).toEqual(["GET /api/v1/accounts"]);
	});
});

it("what the server says of one account never lets a call of the next one out", async () => {
	const BO = "user-2";
	const anas = { ...mockSignedIn };
	await kept("OFF");
	let letGo = () => {};
	const waits = new Promise<void>((done) => {
		letGo = done;
	});
	const client = createAccountApi({
		baseUrl: BASE,
		meId: () => mockSignedIn.meId,
		protection: () =>
			protectionState.load(accountScope(BASE, mockSignedIn.meId)),
		fetch: (async (request: Request) => {
			const path = new URL(request.url).pathname;
			const isAna = request.headers.get("authorization") === "Bearer token";
			sent.push(`${isAna ? "Ana" : "Bo"} ${request.method} ${path}`);
			if (!path.endsWith("/me")) return Response.json({});
			if (isAna) await waits;
			return Response.json(
				isAna ? { id: ME, protection: "OFF" } : { id: BO, protection: "ON" },
			);
		}) as typeof fetch,
	});
	try {
		// Ana's call asks what her account is; she leaves before the answer.
		const hers = codeOf(client.expenses.create(LUNCH));
		await new Promise((done) => setTimeout(done, 10));
		Object.assign(mockSignedIn, { meId: BO, token: "token-2" });
		const his = codeOf(client.expenses.create(LUNCH));
		await new Promise((done) => setTimeout(done, 10));
		letGo();
		expect(await his).toBe("protected_account");
		expect(await hers).not.toBe("answered");
		expect(sent.filter((r) => !r.endsWith("/me"))).toEqual([]);
	} finally {
		Object.assign(mockSignedIn, anas);
	}
});

it("a server that names another account for this very token is not heard, and nothing readable leaves", async () => {
	await kept("ON");
	const { writes } = openStore();
	me = () => Response.json({ id: "user-9", name: "Ana", protection: "OFF" });
	const theirs = accountScope(BASE, "user-9");
	const client = api();
	expect(await codeOf(client.platform.me())).toBe(
		"The answer is about another account",
	);
	expect(protectionState.peek(theirs)).toBeNull();
	await codeOf(client.expenses.create(LUNCH));
	expect(writes).toHaveLength(1);
	// Nor through a client that already took the other id for its own.
	const asTheOther = createAccountApi({
		baseUrl: BASE,
		meId: () => "user-9",
		protection: () => protectionState.load(theirs),
		fetch: fetcher as typeof fetch,
	});
	await codeOf(asTheOther.expenses.create(LUNCH));
	expect(new Set(sent)).toEqual(new Set([ASK]));
	expect(bytes).not.toContain("Secret");
	expect(protectionState.peek(scope)).toBe("protected");
});

it("a call of the account that was signed in fails for what it is, not for what the next account is", async () => {
	await kept("OFF");
	const anas = { ...mockSignedIn };
	// Bo's token is there already, and the app still shows Ana.
	Object.assign(mockSignedIn, { token: "token-2" });
	mockNoted.token = "token";
	me = () => Response.json({ id: "user-2", protection: "ON" });
	// The app shows her only once the server has said who the token is for.
	let shown: string | null = null;
	const { learn } = protectionState;
	jest.spyOn(protectionState, "learn").mockImplementation((...said) => {
		shown = ME;
		return learn(...said);
	});
	const client = createAccountApi({
		baseUrl: BASE,
		meId: () => shown,
		protection: () => protectionState.load(scope),
		fetch: fetcher as typeof fetch,
	});
	try {
		expect(await codeOf(client.expenses.create(LUNCH))).toBe(
			"The call is another account's",
		);
		expect(sent).toEqual([ASK]);
	} finally {
		Object.assign(mockSignedIn, anas);
		delete mockNoted.token;
	}
});

it("gives a lost connection the standard's name, whatever the phone's fetch calls it", async () => {
	await kept("OFF");
	// Expo's fetch fails with a plain Error, which reads as a mistake of ours.
	me = () => {
		throw new Error("fetch failed: Software caused connection abort");
	};
	const error = await api()
		.platform.me()
		.catch((e: unknown) => e);
	expect(gotNoAnswer(error)).toBe(true);
});

it.each([
	["a lost connection the server counts as away", offline, false],
	["a 502 of its proxy so too", () => refusal(502), false],
	["a refusal it still answers", () => refusal(404), true],
])("after %s", async (_, reply, is) => {
	await kept("OFF");
	const client = api();
	await codeOf(client.platform.me());
	expect(protectionState.isHeard(scope)).toBe(true);
	answer = reply;
	await codeOf(client.accounts.list({}));
	expect(protectionState.isHeard(scope)).toBe(is);
	// The next call asks who it is again, and that counts as an answer.
	answer = () => Response.json({});
	await codeOf(client.accounts.list({}));
	expect(protectionState.isHeard(scope)).toBe(true);
});
