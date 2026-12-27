import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { PhoneStore } from "@/data/device-store";
import { POLL_TASK, POSTER_TASK } from "@/tasks/names";
import { cipherFake } from "./cipherFake";
import { removeDir, tempDir } from "./nodeSqlite";
import { startStore } from "./storeDisk";

// The app killed: WorkManager starts a process that runs the entry and no
// route file. Both tasks have to exist from the entry alone, and the poll has
// to work with nothing a screen set up.

const mockPhone = {} as { store: PhoneStore; loaded: boolean };
const mockDefine = jest.fn();
const mockPost = jest.fn();
const mockLoaded: string[] = [];

jest.mock("expo-router/entry", () => {
	mockLoaded.push("expo-router/entry");
	return {};
});
jest.mock("expo-background-task", () => ({
	BackgroundTaskResult: { Success: 1, Failed: 2 },
}));
jest.mock("expo-task-manager", () => ({
	defineTask: (name: string, run: () => Promise<number>) => {
		mockLoaded.push(name);
		mockDefine(name, run);
	},
}));
// The Android files, which Metro picks on Android and jest (iOS) does not.
jest.mock("@/tasks/define", () =>
	jest.requireActual("../src/tasks/define.android"),
);
jest.mock("@/push/background", () =>
	jest.requireActual("../src/push/background.android"),
);
jest.mock("@/push/local", () => ({
	local: {
		enabled: () => true,
		ensureChannels: () => undefined,
		post: (n: unknown) => mockPost(n),
		dismissShown: () => undefined,
	},
}));
jest.mock("@/auth/token-store", () => ({
	...jest.requireActual("../src/auth/token-store"),
	createTokenStore: () => ({ get: async () => "token" }),
}));
jest.mock("@/data/sqlite-store", () => {
	mockPhone.loaded = true;
	return {
		phoneStore: {
			signedInAs: () => mockPhone.store.signedInAs(),
			openedAccount: () => null,
		},
		signedInAccount: () => mockPhone.store.signedInAccount(),
	};
});

const who = { baseUrl: "https://s.example", meId: "me" };

it("is the app's main file", () => {
	const manifest = readFileSync(join(__dirname, "..", "package.json"), "utf8");
	expect(JSON.parse(manifest).main).toBe("index.ts");
});

it("defines both tasks before the router, loading nothing of their work", () => {
	require("../index");
	expect(mockLoaded).toEqual([POLL_TASK, POSTER_TASK, "expo-router/entry"]);
	expect(mockPhone.loaded).toBeFalsy();
});

it("posts a shared expense from a process that never drew a screen", async () => {
	const dir = tempDir();
	mockPhone.store = startStore(cipherFake(dir));
	const scope = `${who.baseUrl}|${who.meId}`;
	const { createEnabledStore, pushScope } = require("@/push/enabled");
	const account = await mockPhone.store.createAccount(pushScope(who));
	const { tokenTag } = require("@/auth/token-store");
	await mockPhone.store.setSignedIn({ ...who, token: tokenTag("token") });
	await createEnabledStore(account.durable).set(who);
	// Past the first run, which announces nothing.
	await account.durable.set(`push.cursor.${pushScope(who)}`, "c1");
	const answers: Record<string, unknown> = {
		"/me": { id: "me", protection: "OFF" },
		"/notifications/preferences": { preferences: [] },
		"/events": {
			items: [
				{
					id: "e1",
					cursor: "c2",
					type: "shared_expense.created",
					occurredAt: new Date().toISOString(),
					actorUserId: "lucia",
					entity: { type: "expense", id: "x1" },
				},
			],
			cursor: "c2",
			hasMore: false,
		},
		"/needs-you": { items: [], today: "2026-12-26" },
	};
	const asked: string[] = [];
	global.fetch = jest.fn(async (request: Request) => {
		const path = new URL(request.url).pathname.replace("/api/v1", "");
		asked.push(path);
		return new Response(JSON.stringify(answers[path] ?? {}), {
			status: path in answers ? 200 : 404,
			headers: { "content-type": "application/json" },
		});
	}) as never;
	const run = mockDefine.mock.calls.find(([name]) => name === POLL_TASK)?.[1];

	// Nothing here has loaded lib/intl, which a screen would have.
	const intl = Intl as { PluralRules?: unknown };
	const rules = intl.PluralRules;
	intl.PluralRules = undefined;

	expect(await run()).toBe(1);
	expect(intl.PluralRules).toEqual(expect.any(Function));
	intl.PluralRules = rules;
	expect(asked).toContain("/events");
	expect(mockPost.mock.calls).toHaveLength(1);
	expect(mockPost.mock.calls[0]?.[0]).toMatchObject({
		title: expect.any(String),
		body: expect.any(String),
	});
	expect(await account.durable.get(`push.cursor.${scope}`)).toBe("c2");
	removeDir(dir);
});
