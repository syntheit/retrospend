// First: it mocks the session before anything below loads it.
import "./harness";

import {
	ARGON2_DEFAULT,
	openRecord,
	type Primitives,
	sealRecord,
} from "@retrospend/crypto";
import { prepareKeys } from "@retrospend/crypto/client";
import type { ReactElement } from "react";
import { getPrimitives } from "@/crypto/native";
import { keyHolderFor } from "@/protection/key-holder";
import { protectionState } from "@/protection/state";
import { useKeyUpkeep } from "@/protection/useKeyUpkeep";
import Index from "../app/index";
import { mount, pressAsync, type, wait, words, world } from "./harness";

// From a typed password to an open app: the real entry route, lock, unlock
// screen, key holder, state owner and cryptography. Only the server, the
// session, the keystore, the native widgets and the protected store (opened by
// the session: src/protection/lifecycle.test.ts) stand in.
jest.mock("@/protection/lifecycle", () => ({
	protectedAccount: {
		isOpening: () => false,
		subscribe: () => () => undefined,
	},
}));
jest.mock("react-native-libsodium", () => {
	// The native module's API from libsodium.js, filled in when it has loaded.
	const box: Record<string, unknown> = { __esModule: true };
	box.ready = require("@retrospend/crypto/web")
		.loadWebSodium()
		.then((sodium: object) => Object.assign(box, sodium));
	return box;
});
jest.mock("@retrospend/api-contract", () =>
	jest.requireActual(
		"../../../packages/api-contract/src/account/password-rules",
	),
);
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
jest.mock("@/auth/server-connection", () => ({
	useServerConnection: () => ({ connection: { status: "connected" } }),
}));
jest.mock("@/ui/Button", () => require("./native").buttonMock);
jest.mock("@/ui/Screen", () => ({
	Screen: ({ children }: { children: unknown }) => children,
}));
jest.mock("@/ui/alert", () => ({ showAlert: jest.fn() }));
jest.mock("@/features/settings/protection/EnableSteps", () => ({
	StepError: ({ text }: { text: string | null }) => {
		const { Text } = require("react-native");
		return text ? require("react").createElement(Text, null, text) : null;
	},
}));
jest.mock("expo-router", () => ({
	useRouter: () => ({ push: jest.fn() }),
	// The routes the entry leads to: the unlock screen itself, or the app.
	Redirect: ({ href }: { href: string }) => {
		const { createElement } = require("react");
		const { Text } = require("react-native");
		return href === "/unlock"
			? createElement(
					require("@/features/protection/UnlockScreen").UnlockScreen,
				)
			: createElement(Text, null, `route ${href}`);
	},
}));

const BASE = "https://example.test";
const PASSWORD = "Old passphrase 1";
const CTX = {
	userId: "me1",
	collectionId: "c1",
	entity: 1,
	recordId: "r1",
	version: 1,
};

function App(): ReactElement {
	useKeyUpkeep(BASE, "signedIn", "me1", world.api ?? null);
	return <Index />;
}

/** The keys routes over a key set the real enable step made. */
async function server(p: Primitives) {
	const made = await prepareKeys(
		{ primitives: async () => p },
		{ userId: "me1" },
		{ params: ARGON2_DEFAULT },
	);
	const { body } = await made.withPassword(PASSWORD);
	made.wipe();
	const set = {
		createdAt: "2026-12-24T10:00:00.000Z",
		version: 1,
		kdf: body.kdf,
	};
	const openKeys = jest.fn(async ({ authKey }: { authKey: string }) => {
		if (authKey !== body.authKey)
			throw Object.assign(new Error("x"), {
				status: 400,
				code: "wrong_password",
			});
		return {
			...set,
			publicKey: body.publicKey,
			wraps: body.wraps.filter((w) => w.role !== "ak-recovery"),
		};
	});
	return { keys: jest.fn(async () => set), openKeys };
}

async function until(done: () => boolean) {
	for (let i = 0; i < 100 && !done(); i++) await wait(20);
	if (!done()) throw new Error("it never came");
}

it("P07: a signed-in phone with no keys asks for the password, and the right one opens the app and its records", async () => {
	const p = await getPrimitives();
	const protection = await server(p);
	world.api = { protection } as never;
	await protectionState.learn(`${BASE}|me1`, { protection: "ON" });
	const tree = await mount(<App />);
	const has = (label: string) =>
		tree.root.findAll((n) => n.props.accessibilityLabel === label).length > 0;
	await until(() => has("Unlock"));
	expect(words(tree)).not.toContain("route");

	type(tree, "Password", "Wrong passphrase 2");
	await pressAsync(tree, "Unlock");
	await until(() => words(tree).includes("Wrong password"));
	expect(words(tree)).not.toContain("route");

	type(tree, "Password", PASSWORD);
	await pressAsync(tree, "Unlock");
	await until(() => words(tree).includes("route /home"));
	expect(JSON.stringify(protection.openKeys.mock.calls)).not.toContain(
		PASSWORD,
	);

	const keys = keyHolderFor({ baseUrl: BASE, userId: "me1" }).current();
	if (!keys) throw new Error("no keys");
	const sealed = sealRecord(p, keys.sealKey(), CTX, 1, { title: "Coffee" });
	expect(openRecord(p, keys.findKey, CTX, sealed).record).toEqual({
		title: "Coffee",
	});
});
