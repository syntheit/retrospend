import type { PhoneStore } from "@/data/device-store";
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
// The real one cannot be loaded here: this one asks for the headers and calls `fetch` with a Request, as it does.
jest.mock("@retrospend/api-client", () => ({
	createRetrospendClient: (options: {
		baseUrl: string;
		authHeaders: () => Promise<Record<string, string>>;
		fetch: typeof fetch;
	}) => {
		const call = async (path: string) => {
			const headers = await options.authHeaders();
			const url = `${options.baseUrl}/api/v1${path}`;
			const response = await options.fetch(new Request(url, { headers }));
			if (!response.ok)
				throw Object.assign(new Error("problem"), { status: response.status });
			return response.json();
		};
		return {
			platform: { me: () => call("/me") },
			expenses: { delete: ({ id }: { id: string }) => call(`/expenses/${id}`) },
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
const server = (async (request: Request) => {
	if (!online) throw new Error("Network request failed");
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
