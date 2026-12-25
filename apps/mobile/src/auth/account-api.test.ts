import { callOn } from "@retrospend/api-client";
import { contract } from "@retrospend/api-contract";
import { listContractRoutes } from "@retrospend/api-contract/common";
import { placeOf } from "@retrospend/api-contract/protection-places";
import {
	type Action,
	type PersonalStore,
	type SendBack,
	whileTurningOff,
} from "@retrospend/device-server";
import { accountScope } from "@/data/scope";
import { localStore } from "@/protection/local-store";
import { type Protection, protectionState } from "@/protection/state";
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
let mockToken: Promise<string> = Promise.resolve("token");
// Whose the token is was written down by the session; account-api-token.test.ts is about when it was not.
let mockTokenOf = "user-1";
/** What the proof of a token waits for. */
let mockProof: Promise<void> = Promise.resolve();
jest.mock("@/data/sqlite-store", () => ({
	phoneStore: {
		signedInAs: async () => {
			await mockProof;
			return {
				baseUrl: "https://example.test",
				meId: mockTokenOf,
				token: `tag of ${await mockToken}`,
			};
		},
	},
}));
jest.mock("./token-store", () => ({
	createTokenStore: () => ({ get: () => mockToken }),
	tokenTag: (token: string) => `tag of ${token}`,
}));

const BASE = "https://example.test";
const ME = "user-1";
const scope = accountScope(BASE, ME);
const routes = listContractRoutes(contract);

let sent: string[];
let protection: Protection;
let me: () => Response;
/** Who the session says is signed in; null while a sign-in is reading it. */
let signedIn: string | null;
const fetcher = async (input: RequestInfo | URL, init?: RequestInit) => {
	const request = new Request(input, init);
	const path = new URL(request.url).pathname;
	sent.push(`${request.method} ${path}`);
	return path.endsWith("/me") ? me() : Response.json({});
};
const api = () =>
	createAccountApi({
		baseUrl: BASE,
		meId: () => signedIn,
		protection: async () => protection,
		fetch: fetcher as typeof fetch,
	});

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
		sync: async () => ({ pulled: 0, sent: 0, issues: 0, status: "ok" }),
		notes: {
			all: async () => [],
			set: async () => undefined,
			delete: async () => undefined,
		},
		isPartial: async () => false,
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
	signedIn = ME;
	mockToken = Promise.resolve("token");
	mockTokenOf = ME;
	mockProof = Promise.resolve();
	me = () => Response.json({ id: ME, protection: "OFF" });
});
afterEach(() => {
	localStore.close();
	jest.restoreAllMocks();
});

it("sends every route of an account without protection, and never loads the router for it", async () => {
	protection = "unprotected";
	const { reads, writes } = openStore();
	const call = callOn(api());
	for (const { key } of routes)
		await call(key, { id: "x" }, { context: {} }).catch(() => undefined);
	expect(sent.length).toBeGreaterThan(400);
	expect([reads, writes]).toEqual([[], []]);
	expect([mockRouterLoads, mockBundleLoads]).toEqual([0, 0]);
});

it("P21: no personal route call leaves a protected phone, nor a locked one, for every route of the contract", async () => {
	protection = "protected";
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
	protection = "protected";
	const { writes } = openStore();
	const client = api();
	const input = {
		title: "x",
		amount: "1",
		currency: "USD",
		date: "2026-01-02",
	};
	await client.expenses.create(input, { context: { idempotencyKey: "tap" } });
	await client.expenses.create(input);
	expect(writes[0]).toMatchObject({ key: "tap", input });
	expect(writes[1]?.key).toBeTruthy();
	expect(writes[0]?.seed).toMatch(/^[\w-]{43}$/);
	expect(writes[1]?.seed).not.toBe(writes[0]?.seed);
	expect(Date.parse(writes[0]?.at ?? "")).not.toBeNaN();
});

it("refuses a personal route while no store is open, and never uses another account's", async () => {
	protection = "protected";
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

describe("before the phone has been told", () => {
	beforeEach(() => {
		protection = "unknown";
	});

	it("asks who it is once, then sends for an account without protection", async () => {
		jest.spyOn(protectionState, "learn").mockResolvedValue("unprotected");
		const client = api();
		await Promise.all([
			codeOf(client.expenses.list({ limit: 1 })),
			codeOf(client.accounts.list({})),
		]);
		expect(sent[0]).toBe("GET /api/v1/me");
		expect([...sent].sort()).toEqual([
			"GET /api/v1/accounts",
			"GET /api/v1/expenses",
			"GET /api/v1/me",
		]);
	});

	it("sends nothing personal when the answer is on, or cannot be kept", async () => {
		const { reads } = openStore();
		const learn = jest.spyOn(protectionState, "learn");
		for (const answer of ["protected", "unknown"] as const) {
			learn.mockResolvedValue(answer);
			await api().expenses.list({ limit: 1 });
		}
		expect(reads).toEqual(["expenses.list", "expenses.list"]);
		expect(sent).toEqual(["GET /api/v1/me", "GET /api/v1/me"]);
	});

	it("fails as the call itself would have when nobody answers", async () => {
		me = () => {
			throw new Error("Network request failed");
		};
		expect(await codeOf(api().expenses.list({ limit: 1 }))).toBe(
			"Network request failed",
		);
		expect(sent).toEqual(["GET /api/v1/me"]);
	});

	it("sends only the groups that say who it is without asking, and none of them has a route the phone answers", async () => {
		jest.spyOn(protectionState, "learn").mockResolvedValue("unprotected");
		await codeOf(api().platform.serverInfo());
		expect(sent).toEqual(["GET /api/v1/server-info"]);
		sent = [];
		await codeOf(api().currencies.list({}));
		expect(sent).toEqual(["GET /api/v1/me", "GET /api/v1/currencies"]);

		const early = routes.filter((r) => BEFORE_KNOWN.has(r.key[0] ?? ""));
		expect(new Set(early.map((r) => r.key[0]))).toEqual(BEFORE_KNOWN);
		for (const route of early)
			expect([route.key, placeOf(route)]).not.toEqual([route.key, "phone"]);
	});
});

describe("the rows a turn-off gives back", () => {
	const ROWS = [{ table: "Category", row: { id: "c", name: "Bakery" } }];
	const STAGED = "POST /api/v1/me/protection/off/rows";
	const refused = async (call: Promise<unknown> | undefined) =>
		expect(await codeOf(call as Promise<unknown>)).toMatch(/would send/);
	/** What the phone may believe about the account when the call comes. */
	const beliefs: Protection[] = ["protected", "unknown", "unprotected"];

	it("leave while the turn-off of that account runs, and no other way", async () => {
		protection = "protected";
		const client = api();
		await whileTurningOff(client, scope, async (sendBack) => {
			await sendBack(ROWS as never);
		});
		expect(sent).toEqual([STAGED]);
	});

	it.each(beliefs)(
		"never leave without a pass, for an account that is %s",
		async (belief) => {
			protection = belief;
			for (signedIn of [ME, null])
				await refused(api().protection.stageRows({ rows: ROWS } as never));
			expect(sent).toEqual([]);
		},
	);

	it.each(beliefs)(
		"never leave once the turn-off has ended, for an account that is %s",
		async (belief) => {
			let kept: SendBack | undefined;
			protection = "protected";
			await whileTurningOff(api(), scope, async (sendBack) => {
				kept = sendBack;
			});
			protection = belief;
			for (signedIn of [ME, null]) await refused(kept?.(ROWS as never));
			expect(sent).toEqual([]);
		},
	);

	it.each(beliefs)(
		"never leave under another session, or none, while it still runs, when that one is %s",
		async (belief) => {
			const client = api();
			await whileTurningOff(client, scope, async (sendBack) => {
				protection = belief;
				for (signedIn of ["user-2", null]) {
					// The phone's token is that account's own: only whose rows they are is wrong.
					mockTokenOf = signedIn ?? ME;
					await refused(sendBack(ROWS as never));
				}
			});
			expect(sent).toEqual([]);
		},
	);

	it("never leave when the account changes while the request is being made", async () => {
		protection = "protected";
		let token: (value: string) => void = () => undefined;
		mockToken = new Promise((done) => {
			token = done;
		});
		const client = api();
		await whileTurningOff(client, scope, async (sendBack) => {
			const call = codeOf(sendBack(ROWS as never));
			await new Promise((done) => setTimeout(done, 5));
			signedIn = "user-2";
			mockTokenOf = signedIn;
			token("token of user 2");
			expect(await call).toMatch(/would send/);
		});
		expect(sent).toEqual([]);
	});

	it("never leave with the token of the account before, when their owner signs in while it is proved", async () => {
		protection = "protected";
		let prove: () => void = () => undefined;
		mockProof = new Promise((done) => {
			prove = done;
		});
		// The turn-off is of user 2, whose rows these are; the token is still user 1's.
		const theirs = accountScope(BASE, "user-2");
		await whileTurningOff(api(), theirs, async (sendBack) => {
			const call = codeOf(sendBack(ROWS as never));
			await new Promise((done) => setTimeout(done, 5));
			signedIn = "user-2";
			prove();
			expect(await call).toMatch(/would send/);
		});
		expect(sent).toEqual([]);
	});

	it.each([
		["the turn-off ends", () => undefined],
		[
			"another account signs in",
			() => {
				signedIn = "user-2";
			},
		],
	])(
		"never leave when %s while the phone proves whose the token is",
		async (_name, change) => {
			protection = "protected";
			let prove: () => void = () => undefined;
			mockProof = new Promise((done) => {
				prove = done;
			});
			let call: Promise<string> | undefined;
			await whileTurningOff(api(), scope, async (sendBack) => {
				call = codeOf(sendBack(ROWS as never));
				await new Promise((done) => setTimeout(done, 5));
				change();
				// The second one is refused while its turn-off still runs.
				if (signedIn !== ME) prove();
				if (signedIn !== ME) await call;
			});
			prove();
			expect(await call).toMatch(/would send/);
			expect(sent).toEqual([]);
		},
	);
});
