import {
	callOn,
	clientOver,
	createRetrospendClient,
} from "@retrospend/api-client";
import { contract, generalSettingsPatchSchema } from "@retrospend/api-contract";
import {
	API_PREFIX,
	listContractRoutes,
	PROBLEM_CONTENT_TYPE,
} from "@retrospend/api-contract/common";
import { V1_ALLOWED } from "@retrospend/api-contract/protection-allowed";
import { SEALED_FIELDS } from "@retrospend/api-contract/protection-outgoing";
import {
	placeOf,
	SERVER_PART,
} from "@retrospend/api-contract/protection-places";
import {
	ownFieldsOf,
	SERVER_FIELDS,
} from "@retrospend/api-contract/protection-server-fields";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { sampleInput } from "~/server/api/protection/__tests__/sample-input";
import { isAllowed } from "~/server/api/protection/guard";
import { encodeProblem, problem } from "~/server/api/v1/errors";
import { mintUndo } from "~/server/services/api-v1/undo";
import { bundle } from "../build";
import {
	type PersonalStore,
	protectedAccountError,
	protectedClient,
	type SendBack,
	type Stamps,
	whileTurningOff,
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

type Sent = { route: string; url: URL; body: unknown };

/** A server that answers a protected account as the real one does: only what V1_ALLOWED names. */
function remote() {
	const requests: Sent[] = [];
	const sent: string[] = [];
	let answer: (route: string) => Response = () => Response.json({});
	const client = createRetrospendClient({
		baseUrl: "https://example.test",
		newIdempotencyKey: () => "remote-key",
		fetch: async (input, init) => {
			const request = new Request(input as Request, init);
			const url = new URL(request.url);
			const path = url.pathname.slice(API_PREFIX.length);
			const route = routes.find(
				(r) =>
					r.method === request.method &&
					new RegExp(`^${(r.path ?? "").replace(/\{\w+\}/g, "[^/]+")}$`).test(
						path,
					),
			);
			const type = request.headers.get("content-type") ?? "";
			const body = type.includes("json")
				? await request.json()
				: await request.text();
			const name = route?.key.join(".") ?? `${request.method} ${path}`;
			requests.push({ route: name, url, body });
			sent.push(name);
			const allowed =
				route?.meta.scope === "public" ||
				isAllowed(V1_ALLOWED, `${route?.method} ${route?.path}`);
			if (!allowed)
				return Response.json(encodeProblem(problem("protected_account")), {
					status: 403,
					headers: { "content-type": PROBLEM_CONTENT_TYPE },
				});
			return answer(name);
		},
	});
	return {
		client,
		requests,
		sent,
		answers(next: typeof answer) {
			answer = next;
		},
	};
}

let made = 0;
const stamps: Stamps = {
	key: () => `made-${++made}`,
	seed: async () => `seed-${made}`,
	now: () => new Date(NOW),
};

const NOTHING_MOVES = { changes: [], unchanged: [], unavailable: [] };

/** A store that only writes down what it was asked. */
function listening() {
	const asked: { how: string; route: string; key?: string }[] = [];
	const store: PersonalStore = {
		read: async ({ route }) => {
			if (route.join(".") === "phone.links")
				return {
					ok: true,
					value: { categories: {}, excludeFromAnalytics: false },
				};
			if (route.length === 2 && String(route[1]).includes(".preview"))
				return { ok: true, value: NOTHING_MOVES };
			asked.push({ how: "read", route: route.join(".") });
			return { ok: true, value: "read here" };
		},
		write: async ({ route, key }) => {
			asked.push({ how: "write", route: route.join("."), key });
			return { ok: true, value: "written here" };
		},
		answerTo: async (key) => {
			asked.push({ how: "ask", route: "", key });
			return null;
		},
		sync: async () => ({ pulled: 0, sent: 0, issues: 0, status: "ok" }),
		notes: memoryNotes(),
		isPartial: async () => false,
		unreadCategoryOf: async () => null,
		report: async () => undefined,
		onChange: () => () => undefined,
	};
	return { store, asked };
}

/**
 * Marks every field of the reviewed list that is the person's own. The marks
 * do not come from the guard, so one it forgets is found in a request.
 */
const MARK = "SEALED";
const hints = Object.fromEntries(
	Object.keys(SERVER_FIELDS)
		.flatMap(ownFieldsOf)
		.map((path) => path.split(".").at(-1) as string)
		.map((name) => [name, `${MARK}-${name}`]),
);
const ROWS = [
	{ table: "Category", row: { id: "c", name: `${MARK}-name`, icon: null } },
	{ table: "Expense", row: { id: "e", categoryId: null } },
];
/** An input with every optional field of the contract filled in. */
function fullInput(route: (typeof routes)[number]): unknown {
	const name = route.key.join(".");
	const picture = new File(["x"], "x.png", { type: "image/png" });
	if (name === "profile.setAvatar") return { file: picture };
	// The contract leaves a row's columns open, and a sample of it has none.
	if (name === "protection.stageRows") return { rows: ROWS };
	const { inputSchema } = route.procedure["~orpc"];
	const made = sampleInput(inputSchema, hints, true);
	if (made.ok) return made.input;
	// The checks of these want more than a sample (a password, a key); no field of theirs is sealed.
	const shape = (inputSchema as { shape?: object } | undefined)?.shape ?? {};
	return Object.fromEntries(Object.keys(shape).map((field) => [field, "x"]));
}
/** What is at a path of the reviewed list ("a.b", "list[].c") that says something. */
function saidAt(value: unknown, path: string): unknown[] {
	const [name = "", ...rest] = path.split(".");
	const list = name.endsWith("[]");
	const at = (value as Record<string, unknown> | undefined)?.[
		list ? name.slice(0, -2) : name
	];
	const found = (list ? ((at as unknown[]) ?? []) : [at]).filter(
		(one) => one !== null && one !== undefined,
	);
	return rest.length === 0
		? found
		: found.flatMap((one) => saidAt(one, rest.join(".")));
}
const ownIn = (route: string, value: unknown) =>
	ownFieldsOf(route).filter((path) => saidAt(value, path).length > 0);

const failure = (call: Promise<unknown>) =>
	call.then(
		() => null,
		(error: unknown) => error as ReturnType<typeof protectedAccountError>,
	);

describe("the client of a protected account", () => {
	it("answers personal routes here and refuses locked ones, with no request, for every route of the contract", async () => {
		const { client, sent } = remote();
		const { store, asked } = listening();
		const call = callOn(protectedClient(client, store, stamps));
		const go = (route: (typeof routes)[number]) =>
			call(route.key, fullInput(route), { context: {} });

		const alone = inPlace("phone").filter(
			(r) => SERVER_PART[r.key.join(".")] !== "columns",
		);
		for (const route of alone) expect(await go(route)).toMatch(/here$/);
		expect(sent).toEqual([]);
		expect(asked.map((a) => a.route)).toEqual(
			alone.map((r) => r.key.join(".")),
		);

		for (const route of inPlace("locked"))
			expect([route.key, (await failure(go(route)))?.code]).toEqual([
				route.key,
				"protected_account",
			]);
		expect(sent).toEqual([]);
		expect(asked).toHaveLength(alone.length);
	});

	it("P21: no personal call leaves and no request carries a field or a row of the person's own, for every route of the contract with every field filled in", async () => {
		const { client, requests, sent, answers } = remote();
		const { store } = listening();
		answers((route) =>
			Response.json({
				...{ id: "x", rows: [], items: [] },
				...(/\.preview/.test(route) && NOTHING_MOVES),
			}),
		);
		const call = callOn(protectedClient(client, store, stamps));
		const going = [
			...inPlace("server"),
			...routes.filter((r) => SERVER_PART[r.key.join(".")] === "columns"),
		];
		const withOwn: string[] = [];
		for (const route of routes) {
			const input = fullInput(route);
			const name = route.key.join(".");
			const asked = call(route.key, input, { context: {} });
			if (!going.includes(route)) await asked.catch(() => undefined);
			else if (name === "protection.stageRows")
				expect((await failure(asked))?.name).toBe("SealedFieldError");
			else {
				if (ownIn(name, input).length > 0) withOwn.push(name);
				await asked;
			}
		}
		expect([...new Set(sent)].sort()).toEqual(
			going
				.map((r) => r.key.join("."))
				.filter((name) => name !== "protection.stageRows")
				.sort(),
		);
		// Every route the list says has one was given one.
		expect([...withOwn, "protection.stageRows"].sort()).toEqual(
			Object.keys(SERVER_FIELDS)
				.filter((name) => ownFieldsOf(name).length > 0)
				.sort(),
		);
		for (const { route, url, body } of requests) {
			const query = Object.fromEntries(url.searchParams);
			expect([route, ownIn(route, body), ownIn(route, query)]).toEqual([
				route,
				[],
				[],
			]);
			expect(`${url} ${JSON.stringify(body)}`).not.toContain(MARK);
		}
	});

	it("gives rows back to the server for as long as a turn-off runs, and opens nothing else", async () => {
		const { client, requests, sent, answers } = remote();
		answers(() => Response.json({ staged: ROWS.length }));
		const { store } = listening();
		const router = protectedClient(client, store, stamps);
		let shown: object | undefined;
		const api = clientOver((path, input, options) => {
			shown = options.context.turnOff ?? shown;
			return callOn(router)(path, input, options);
		});
		const passOf = async (sendBack: SendBack) => {
			await sendBack([]);
			return shown;
		};
		let kept: SendBack | undefined;
		const context = { idempotencyKey: "page-1" };
		await whileTurningOff(api, "me", async (sendBack) => {
			kept = sendBack;
			await sendBack(ROWS as never, { context });
			// Not without the pass, even now, and nothing else with it.
			const others = [
				api.protection.stageRows({ rows: ROWS } as never),
				api.projects.create({ name: "Trip", accountId: "a" } as never, {
					context: { turnOff: await passOf(sendBack) },
				}),
			];
			for (const other of others)
				expect((await failure(other))?.name).toBe("SealedFieldError");
		});
		expect(requests).toMatchObject([
			{ route: "protection.stageRows", body: { rows: ROWS } },
			{ route: "protection.stageRows", body: { rows: [] } },
		]);
		// The flow is over, and so is its pass, also when it failed.
		const late = [kept];
		await whileTurningOff(api, "me", async (sendBack) => {
			late.push(sendBack);
			throw new Error("stopped");
		}).catch(() => undefined);
		for (const sendBack of late)
			expect((await failure(sendBack?.(ROWS as never) as never))?.name).toBe(
				"SealedFieldError",
			);
		expect(sent).toHaveLength(2);
	});

	it("throws on a sealed field it does not know what to do with, at any depth, and sends nothing", async () => {
		const { client, sent } = remote();
		const { store } = listening();
		const api = protectedClient(client, store, stamps);
		for (const call of [
			api.projects.create({ name: "Trip", accountId: "a" } as never),
			api.payments.record({ parts: [{ envelopeId: "e" }] } as never),
			api.people.list({ categoryId: "c" } as never),
			protectedClient(client, null, stamps).projects.update({
				id: "p",
				budgetRouting: "ENVELOPE",
			} as never),
		])
			expect((await failure(call))?.name).toBe("SealedFieldError");
		expect(sent).toEqual([]);
	});

	it("keeps a sealed field of the user row here, whatever comes with it", async () => {
		const fields = Object.keys(generalSettingsPatchSchema.shape);
		expect(fields.filter((f) => SEALED_FIELDS.has(f))).toEqual([
			"monthlyIncome",
		]);
		const { client, requests } = remote();
		const { store, asked } = listening();
		const api = protectedClient(client, store, stamps);
		const all = Object.fromEntries(fields.map((f) => [f, `my ${f}`]));
		await api.settings.update(all as never);
		const { monthlyIncome: _own, ...plain } = all;
		expect(requests.map((r) => r.body)).toEqual([plain]);
		expect(asked).toMatchObject([{ how: "write", route: "settings.update" }]);

		await api.settings.update({ monthlyIncome: null });
		expect(requests).toHaveLength(1);
	});

	it("changes the server's half of the settings first, and nothing here when that is refused", async () => {
		const { client, requests, answers } = remote();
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
		expect(requests.map((r) => r.body)).toEqual([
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
		expect(sent).toEqual(["budget.previewUndo", "budget.undo"]);
		expect(asked).toHaveLength(7);
	});

	it("sends the routes the server answers", async () => {
		const { client, sent } = remote();
		const { store, asked } = listening();
		const api = protectedClient(client, store, stamps);
		await failure(api.platform.me());
		await failure(api.people.list({}));
		expect(sent).toEqual(["platform.me", "people.list"]);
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

	it("answers what became of a personal write without running it", async () => {
		const { bundle: device } = loadOnPhone(code);
		const store = memoryStore(
			device,
			{ userId: USER, timeZone: ZONE, now: NOW },
			ledger(),
		);
		const { client, sent } = remote();
		const api = protectedClient(client, store, stamps);
		const input = {
			title: "Bread",
			amount: "5",
			currency: "USD",
			date: "2026-10-14",
		};
		const count = async () => (await api.expenses.list({ limit: 50 })).count;
		const before = await count();
		const context = { idempotencyKey: "asked" };
		const asking = { context: { ...context, replayOnly: true as const } };
		const unknown = await api.expenses.create(input, asking).catch((e) => e);
		expect(unknown).toMatchObject({
			code: "idempotency_key_unknown",
			status: 404,
			data: { code: "idempotency_key_unknown", status: 404 },
		});
		expect(await count()).toBe(before);
		const first = await api.expenses.create(input, { context });
		expect(await api.expenses.create(input, asking)).toEqual(first);
		expect(await count()).toBe((before ?? 0) + 1);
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
