// The phone of the sign-in tests (not a test itself): the real sign-in screen,
// password sheet, delete sheet and protection callbacks, over the real auth
// client (better-auth's and Expo's) and the real API v1 client. Only the
// network (recordedServer.ts), the keystore, the native libsodium and the
// native widgets stand in. Import it FIRST.

import type { Primitives } from "@retrospend/crypto";
import { act, disabled, mount, pressAsync, type, wait, words } from "./harness";
import { BASE, me } from "./recordedServer";

/** The keystore, as text by key. */
export const mockKeystore = new Map<string, string>();
/** Keystore keys (by their start) that cannot be read or written now. */
export const mockLocked: { prefix: string | null } = { prefix: null };
const mockOpen = (key: string) => {
	if (mockLocked.prefix !== null && key.startsWith(mockLocked.prefix))
		throw new Error("locked");
	return key;
};
jest.mock("@/lib/secure-store", () => ({
	secureStore: {
		getItem: (k: string) => mockKeystore.get(mockOpen(k)) ?? null,
		setItem: (k: string, v: string) => void mockKeystore.set(mockOpen(k), v),
		getItemAsync: async (k: string) => mockKeystore.get(mockOpen(k)) ?? null,
		setItemAsync: async (k: string, v: string) =>
			void mockKeystore.set(mockOpen(k), v),
		deleteItemAsync: async (k: string) => void mockKeystore.delete(mockOpen(k)),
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
// The app's own scheme, which Expo reads from a manifest jest does not have.
jest.mock("expo-linking", () => ({
	createURL: (path: string) => `retrospend://${path}`,
}));
/** Every page the app opened, whoever asked for it. */
export const mockOpened = jest.fn(async (..._page: unknown[]) => ({
	type: "cancel",
}));
jest.mock("expo-web-browser", () => ({
	openBrowserAsync: (...page: unknown[]) => mockOpened(...page),
	openAuthSessionAsync: (...page: unknown[]) => mockOpened(...page),
	dismissAuthSession: jest.fn(),
}));
jest.mock("expo-router", () => ({
	Stack: { Screen: () => null },
	useLocalSearchParams: () => ({}),
	useRouter: () => ({ push: jest.fn() }),
}));
jest.mock("@/auth/server-connection", () => ({
	useServerConnection: () => ({
		connection: { status: "connected", baseUrl: "https://srv.example" },
		disconnect: jest.fn(),
	}),
}));
jest.mock("@/ui/Button", () => require("./native").buttonMock);
jest.mock("@/ui/Sheet", () => require("./native").sheetMock);
jest.mock("@/ui/Glyph", () => ({ Glyph: () => null }));
jest.mock("@/ui/alert", () => ({ showAlert: jest.fn() }));
jest.mock("@/ui/Screen", () => ({
	Screen: ({ children }: { children: unknown }) => children,
}));

// Another account for each phone: what the app holds in memory is by account.
let phones = 0;
let user = "";
export const EMAIL = "ana@example.com";

type AuthApi = import("../src/auth/auth-api").AuthApi;
let auth: AuthApi;
const mockSession: { current: Record<string, unknown> } = { current: {} };

/** A phone with an empty keystore that never saw any account. */
export function newPhone() {
	user = `0b1f2e3d-4c5b-4a69-8877-${String(++phones).padStart(12, "0")}`;
	Object.assign(me, { id: user, email: EMAIL, protection: "OFF" });
	mockOpened.mockClear();
	mockKeystore.clear();
	mockLocked.prefix = null;
	openApp();
}

const protection = () =>
	require("../src/protection/state")
		.protectionState as typeof import("../src/protection/state").protectionState;
/** The person's own turn-off on this phone. */
export const turnOff = () => protection().turnedOff(`${BASE}|${user}`);

/** The app starts again on the same phone. */
export function openApp() {
	const { createAuthApi } = require("../src/auth/auth-api");
	const { createTokenStore } = require("../src/auth/token-store");
	const { createRetrospendClient } = require("@retrospend/api-client");
	const tokens = createTokenStore(BASE);
	auth = createAuthApi(BASE, tokens);
	let n = 0;
	mockSession.current = {
		api: createRetrospendClient({
			baseUrl: BASE,
			newIdempotencyKey: () => `key-${++n}`,
			authHeaders: async () => ({
				authorization: `Bearer ${await tokens.get()}`,
			}),
		}),
		baseUrl: BASE,
		state: { status: "signedIn", me: { id: user, email: EMAIL } },
		signIn: (email: string, password: string) => auth.signIn(email, password),
		verifyCode: (code: string) => auth.verifyCode(code),
		signOut: jest.fn(),
		// The session's own way to delete, for the sheet that asks it to.
		deleteAccount: async (run: () => Promise<void>) => {
			await run();
			return "done";
		},
	};
}

// After the harness's own, so this one counts.
jest.doMock("@/auth/session", () => ({
	useSession: () => mockSession.current,
}));

export const primitives = (): Promise<Primitives> =>
	require("../src/crypto/native").getPrimitives();

/** Waits for a press whose work is a few Argon2id runs. */
async function idle(tree: Awaited<ReturnType<typeof mount>>, busy: string) {
	for (let i = 0; i < 1500; i++) {
		const running =
			tree.root.findAll((x) => x.props.accessibilityLabel === busy).length > 0;
		if (!running) return;
		await wait(20);
	}
	throw new Error(`still ${busy}`);
}

/** Types into the sign-in screen and presses Sign in; with a code, that step too. Answers what the screen says. */
export async function signIn(
	password: string,
	code?: string,
	email = EMAIL,
): Promise<{ says: string; labels: string[] }> {
	const { default: Screen } = require("../app/sign-in");
	const tree = await mount(<Screen />);
	type(tree, "Email", email);
	type(tree, "Password", password);
	await pressAsync(tree, "Sign in");
	await idle(tree, "Signing in");
	if (code !== undefined) {
		type(tree, "Authentication code", code);
		await pressAsync(tree, "Verify");
		await idle(tree, "Signing in");
	}
	const labels = tree.root
		.findAll((n) => typeof n.props.onPress === "function")
		.map((n) => String(n.props.accessibilityLabel));
	const says = words(tree);
	act(() => tree.unmount());
	// The session reads GET /me before the app opens (auth/session.tsx).
	const signedIn = [...mockKeystore.keys()].some((k) => k.includes("bearer"));
	if (signedIn) await protection().learn(`${BASE}|${user}`, me);
	return { says, labels };
}

export async function changePassword(current: string, next: string) {
	const {
		PasswordSheet,
	} = require("../src/features/settings/security/PasswordSheet");
	const onClose = jest.fn();
	const tree = await mount(<PasswordSheet onClose={onClose} visible />);
	await wait(20);
	type(tree, "Current password", current);
	type(tree, "New password", next);
	type(tree, "Confirm new password", next);
	// A button that waits for the rules cannot be pressed.
	if (!disabled(tree, "Update password")) {
		await pressAsync(tree, "Update password");
		await idle(tree, "Updating");
	}
	const says = words(tree);
	act(() => tree.unmount());
	return { says, done: onClose.mock.calls.length > 0 };
}

export async function deleteAccount(password: string) {
	const {
		DeleteAccountSheet,
	} = require("../src/features/settings/DeleteAccountSheet");
	const onClose = jest.fn();
	const tree = await mount(<DeleteAccountSheet onClose={onClose} visible />);
	type(tree, "Password", password);
	// The button waits for what deleting would change.
	for (let i = 0; i < 100 && disabled(tree, "Delete account"); i++)
		await wait(20);
	await pressAsync(tree, "Delete account");
	await idle(tree, "Deleting");
	const says = words(tree);
	act(() => tree.unmount());
	return { says, done: onClose.mock.calls.length > 0 };
}

/** The enable sheet's two callbacks as the Security row makes them. Answers the failure code, or null. */
export async function turnOn(
	current: string,
	next: string,
	code: string | null = null,
): Promise<string | null> {
	const { phoneEnableCallbacks } = require("../src/auth/enable");
	const { preloginLookup } = require("../src/auth/prelogin-lookup");
	const { secureStore } = require("../src/lib/secure-store");
	const { failureCode } = require("@retrospend/crypto/client");
	const session = mockSession.current as {
		api: { protection: unknown; platform: { me(): Promise<unknown> } };
		signIn: unknown;
		verifyCode: unknown;
	};
	const callbacks = phoneEnableCallbacks(
		{
			api: session.api.protection,
			baseUrl: BASE,
			email: EMAIL,
			userId: user,
			me: () => session.api.platform.me(),
			prelogin: (email = EMAIL) => preloginLookup(BASE, email)(),
			session: () => session,
			replaces: () => false,
			unsent: async () => 0,
			remember: async () => undefined,
		},
		{ primitives, store: secureStore, paint: async () => undefined },
	);
	try {
		const draft = await callbacks.makeKeys();
		await callbacks.save(draft, { next, current, code });
		return null;
	} catch (error) {
		return failureCode(error);
	}
}

/** Recovery with the key `text`, up to the new password. Answers what finishing said, or the failure's code. */
export async function recover(text: string, next: string): Promise<string> {
	const { phoneRecoveryCallbacks } = require("../src/auth/recovery");
	const { publicAuthApi } = require("../src/auth/public-api");
	const callbacks = phoneRecoveryCallbacks(publicAuthApi(BASE), "link-token", {
		primitives,
		paint: async () => undefined,
	});
	try {
		return await callbacks.finish(await callbacks.begin(text), {
			password: next,
		});
	} catch (error) {
		return String((error as { code?: unknown }).code);
	}
}

/** Unlocking a signed-in phone with no keys, and Make new key: they read the keys route and open the set. */
export async function unlockAndMakeNewKey(password: string) {
	const { api } = mockSession.current as {
		api: { protection: unknown };
	};
	const { keyHolderFor } = require("../src/protection/key-holder");
	await keyHolderFor({ baseUrl: BASE, userId: user })
		.unlock(password, api.protection)
		.catch(() => undefined);
	const { phoneNewKeyCallbacks } = require("../src/auth/new-key");
	await phoneNewKeyCallbacks(
		{ api: api.protection, userId: user },
		{ primitives, paint: async () => undefined },
	)
		.makeKey(password)
		.catch(() => undefined);
}

/** The confirm of turning protection on for an account with keys, in its own sheet. Answers whether the run started. */
export async function confirmRun(password: string): Promise<boolean> {
	const {
		TurnOnSheet,
	} = require("../src/features/settings/protection/TurnOnSheet");
	const { protectionRun } = require("../src/features/settings/protection/run");
	const {
		ProtectionLifecycleContext,
	} = require("../src/protection/lifecycle-context");
	const turn = jest.fn(async () => ({ ok: false, reason: "failed" }));
	const scope = `${BASE}|${user}`;
	protectionRun.keepOnly(scope);
	protectionRun.show(scope, "on");
	const tree = await mount(
		<ProtectionLifecycleContext.Provider
			value={{ turnOn: turn, turnOff: turn } as never}
		>
			<TurnOnSheet
				host="page"
				read={{
					status: "unfinished",
					isRead: true,
					reload: async () => undefined,
				}}
			/>
		</ProtectionLifecycleContext.Provider>,
	);
	type(tree, "Your new password", password);
	await pressAsync(tree, "Turn on");
	// Busy while the password is checked; then the run starts, or an error shows.
	const busy = () =>
		tree.root.findAll(
			(n) =>
				n.props.accessibilityLabel === "Checking your password" &&
				n.props.disabled === true,
		).length > 0;
	for (let i = 0; i < 1500 && busy(); i++) await wait(20);
	if (busy()) throw new Error("still checking the password");
	act(() => tree.unmount());
	protectionRun.keepOnly(null);
	return turn.mock.calls.length > 0;
}
