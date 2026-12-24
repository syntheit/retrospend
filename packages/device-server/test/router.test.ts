import { callOn, createRetrospendClient } from "@retrospend/api-client";
import { contract, generalSettingsPatchSchema } from "@retrospend/api-contract";
import { listContractRoutes } from "@retrospend/api-contract/common";
import { SEALED_COLUMNS } from "@retrospend/api-contract/protection-inventory";
import { placeOf } from "@retrospend/api-contract/protection-places";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { encodeProblem, problem } from "~/server/api/v1/errors";
import { mintUndo } from "~/server/services/api-v1/undo";
import { bundle } from "../build";
import {
	type PersonalStore,
	protectedAccountError,
	protectedClient,
	type Stamps,
} from "../src";
import { ledger, NOW, USER, ZONE } from "./ledger";
import { memoryStore } from "./memory-store";
import { memoryNotes } from "./notes";
import { loadOnPhone } from "./phone";

vi.mock("~/env", () => ({ env: { BETTER_AUTH_SECRET: "the server's own" } }));

let code: string;
beforeAll(async () => {
	code = await bundle();
}, 60_000);

const routes = listContractRoutes(contract);
const inPlace = (place: string) => routes.filter((r) => placeOf(r) === place);

function remote() {
	const sent: string[] = [];
	const bodies: unknown[] = [];
	let answer: () => Response = () => Response.json({});
	const client = createRetrospendClient({
		baseUrl: "https://example.test",
		newIdempotencyKey: () => "remote-key",
		fetch: async (input, init) => {
			const request = new Request(input as Request, init);
			sent.push(`${request.method} ${new URL(request.url).pathname}`);
			if (request.body) bodies.push(await request.json());
			return answer();
		},
	});
	const answers = (next: () => Response) => {
		answer = next;
	};
	return { client, sent, bodies, answers };
}

let made = 0;
const stamps: Stamps = {
	key: () => `made-${++made}`,
	seed: async () => `seed-${made}`,
	now: () => new Date(NOW),
};

/** A store that only writes down what it was asked. */
function listening() {
	const asked: { how: string; route: string; key?: string }[] = [];
	const store: PersonalStore = {
		read: async ({ route }) => {
			asked.push({ how: "read", route: route.join(".") });
			return { ok: true, value: "read here" };
		},
		write: async ({ route, key }) => {
			asked.push({ how: "write", route: route.join("."), key });
			return { ok: true, value: "written here" };
		},
		sync: async () => ({ pulled: 0, sent: 0, issues: 0, status: "ok" }),
		notes: memoryNotes(),
		onChange: () => () => undefined,
	};
	return { store, asked };
}

const failure = (call: Promise<unknown>) =>
	call.then(
		() => null,
		(error: unknown) => error as ReturnType<typeof protectedAccountError>,
	);

describe("the client of a protected account", () => {
	it("P21: no personal route call leaves a protected phone, for every route of the contract", async () => {
		const { client, sent } = remote();
		const { store, asked } = listening();
		const call = callOn(protectedClient(client, store, stamps));
		// The server's part of a route in two parts has its own tests below.
		const go = (key: readonly string[]) =>
			call(key, { monthlyIncome: null, token: "x" }, { context: {} });

		for (const { key } of inPlace("phone"))
			expect(await go(key)).toMatch(/here$/);
		expect(sent).toEqual([]);
		expect(asked.map((a) => a.route)).toEqual(
			inPlace("phone").map((r) => r.key.join(".")),
		);

		for (const { key } of inPlace("locked"))
			expect([key, (await failure(go(key)))?.code]).toEqual([
				key,
				"protected_account",
			]);
		expect(sent).toEqual([]);
		expect(asked).toHaveLength(inPlace("phone").length);
	});

	it("P21: a sealed field of the user row never leaves, whatever comes with it", async () => {
		const fields = Object.keys(generalSettingsPatchSchema.shape);
		const sealed = fields.filter((f) =>
			Object.hasOwn(SEALED_COLUMNS.User.columns, f),
		);
		expect(sealed).toEqual(["monthlyIncome"]);
		const { client, bodies } = remote();
		const { store, asked } = listening();
		const api = protectedClient(client, store, stamps);
		const all = Object.fromEntries(fields.map((f) => [f, `my ${f}`]));
		await api.settings.update(all as never);
		const { monthlyIncome: _own, ...plain } = all;
		expect(bodies).toEqual([plain]);
		expect(asked).toMatchObject([{ how: "write", route: "settings.update" }]);

		await api.settings.update({ monthlyIncome: null });
		expect(bodies).toHaveLength(1);
	});

	it("changes the server's half of the settings first, and nothing here when that is refused", async () => {
		const { client, bodies, answers } = remote();
		const { asked, store } = listening();
		const income = { minor: 500, currency: "ARS" };
		const written: unknown[] = [];
		const own: PersonalStore = {
			...store,
			write: async ({ key, input }) => {
				written.push({ key, input });
				return {
					ok: true,
					value: { language: "stale", monthlyIncome: income },
				};
			},
			read: async () => ({
				ok: true,
				value: { language: "stale", monthlyIncome: income },
			}),
		};
		const api = protectedClient(client, own, stamps);
		const change = { language: "es", monthlyIncome: income } as const;
		answers(() => Response.json({}, { status: 503 }));
		expect(await failure(api.settings.update(change))).not.toBeNull();
		expect(written).toEqual([]);

		answers(() => Response.json({ language: "es", monthlyIncome: null }));
		const context = { idempotencyKey: "tap" };
		const both = { language: "es", monthlyIncome: income };
		expect(await api.settings.update(change, { context })).toEqual(both);
		expect(written).toEqual([{ key: "tap", input: { monthlyIncome: income } }]);
		expect(await api.settings.update({ language: "es" })).toEqual(both);
		expect(written).toHaveLength(1);
		expect(bodies).toEqual([
			{ language: "es" },
			{ language: "es" },
			{ language: "es" },
		]);
		expect(asked).toEqual([]);
	});

	it("sends an undo the server signed, and no token of a phone or a broken one", async () => {
		const { client, sent } = remote();
		const { store, asked } = listening();
		const api = protectedClient(client, store, stamps);
		const { bundle: device } = loadOnPhone(code);
		const made = await memoryStore(
			device,
			{ userId: USER, timeZone: ZONE, now: NOW },
			ledger(),
		).write({
			key: "k",
			route: ["expenses", "create"],
			input: {
				title: "Bread",
				amount: "5",
				currency: "USD",
				date: "2026-10-14",
			},
			at: NOW,
			seed: "s",
		});
		const phones = made.ok && (made.value as { undo: string }).undo;
		expect(phones).toBeTruthy();
		const servers = mintUndo(USER, "budget", "forgive.undo", { id: "x" });

		for (const token of [phones as string, servers.slice(0, -1), "nonsense"]) {
			await api.budget.undo({ token });
			await api.budget.previewUndo({ token });
		}
		// Only a route with a server part ever sends one.
		await api.expenses.undo({ token: servers });
		expect(sent).toEqual([]);
		expect(asked).toHaveLength(7);

		await failure(api.budget.previewUndo({ token: servers }));
		await failure(api.budget.undo({ token: servers }));
		expect(sent).toEqual([
			"POST /api/v1/budget/undo/preview",
			"POST /api/v1/budget/undo",
		]);
		expect(asked).toHaveLength(7);
	});

	it("sends the routes the server answers", async () => {
		const { client, sent } = remote();
		const { store, asked } = listening();
		const api = protectedClient(client, store, stamps);
		await failure(api.platform.me());
		await failure(api.people.list({}));
		expect(sent).toEqual(["GET /api/v1/me", "GET /api/v1/people"]);
		expect(asked).toEqual([]);
	});

	it("refuses a personal route when no store is open", async () => {
		const { client, sent } = remote();
		const api = protectedClient(client, null, stamps);
		expect((await failure(api.expenses.list({ limit: 1 })))?.code).toBe(
			"protected_account",
		);
		expect(sent).toEqual([]);
	});

	it("gives a refusal the server's own body and status", () => {
		const body = encodeProblem(problem("protected_account"));
		const error = protectedAccountError();
		expect(error.data).toEqual(body);
		expect(error.status).toBe(body.status);
	});

	it("writes with the call's own key, and reads for a preview", async () => {
		const { store, asked } = listening();
		const api = protectedClient(remote().client, store, stamps);
		const input = {
			title: "x",
			amount: "1",
			currency: "USD",
			date: "2026-10-14",
		};
		await api.expenses.previewCreate(input);
		await api.expenses.create(input, { context: { idempotencyKey: "tap-1" } });
		await api.expenses.create(input);
		expect(asked).toEqual([
			{ how: "read", route: "expenses.previewCreate" },
			{ how: "write", route: "expenses.create", key: "tap-1" },
			{ how: "write", route: "expenses.create", key: `made-${made}` },
		]);
	});

	it("answers over the phone's rows: a save shows in the list, a preview does not, a double tap books once", async () => {
		const { bundle: device } = loadOnPhone(code);
		const store = memoryStore(
			device,
			{ userId: USER, timeZone: ZONE, now: NOW },
			ledger(),
		);
		const { client, sent } = remote();
		const api = protectedClient(client, store, stamps);
		let told = 0;
		store.onChange(() => told++);
		const count = async () => (await api.expenses.list({ limit: 50 })).count;
		const before = await count();
		const input = {
			title: "Bread",
			amount: "5",
			currency: "USD",
			date: "2026-10-14",
		};

		const preview = await api.expenses.previewCreate(input);
		expect(preview.changes.length).toBeGreaterThan(0);
		expect(await count()).toBe(before);
		expect(told).toBe(0);

		const context = { idempotencyKey: "tap" };
		const first = await api.expenses.create(input, { context });
		expect(await api.expenses.create(input, { context })).toEqual(first);
		expect(await count()).toBe((before ?? 0) + 1);
		expect(told).toBe(1);

		await api.expenses.undo({ token: first.undo as string });
		expect(await count()).toBe(before);
		expect(sent).toEqual([]);
	});

	it("throws the store's own refusal with its code and what it says", async () => {
		const store: PersonalStore = {
			...listening().store,
			read: async () => ({
				ok: false,
				error: { code: "locked", status: 423, data: { table: "User" } },
			}),
		};
		const api = protectedClient(remote().client, store, stamps);
		expect(await failure(api.expenses.list({ limit: 1 }))).toMatchObject({
			code: "locked",
			status: 423,
			data: { code: "locked", table: "User" },
		});
	});

	it("throws a refusal of the handler as the API client does", async () => {
		const { bundle: device } = loadOnPhone(code);
		const store = memoryStore(
			device,
			{ userId: USER, timeZone: ZONE, now: NOW },
			ledger(),
		);
		const api = protectedClient(remote().client, store, stamps);
		const missing = await failure(api.expenses.get({ id: "nope" }));
		expect(missing).toMatchObject({
			code: "not_found",
			status: 404,
			message: "Expense not found",
			data: encodeProblem(problem("not_found", "Expense not found")),
		});
	});
});
