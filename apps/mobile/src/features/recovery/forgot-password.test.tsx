import { KeyFlowError } from "@retrospend/crypto/client";
import {
	act,
	disabled,
	mount,
	pressAsync,
	type TestNode,
	type Tree,
	type as typeInto,
	words,
	world,
} from "../../../test/harness";
import { ForgotPasswordScreen } from "./ForgotPasswordScreen";

// Forgot password on the phone: the email, the code, then the key. What
// matters here: the screen says the same thing for every address, a code that
// cannot be a code spends no try, the plain reset is the web's page and only
// when protection is off, the pages of the key get the token's callbacks, and it
// ends signed in, or on the sign-in screen that says why not.
jest.mock("@retrospend/api-contract", () =>
	jest.requireActual(
		"../../../../../packages/api-contract/src/account/password-rules",
	),
);
jest.mock("@/ui/Button", () => require("../../../test/native").buttonMock);
jest.mock("@/ui/Screen", () => ({
	Screen: ({ children }: { children: unknown }) => children,
}));
const mockRouter = { dismissTo: jest.fn() };
jest.mock("expo-router", () => ({
	useRouter: () => mockRouter,
	Stack: { Screen: () => null },
}));
jest.mock("@/auth/server-connection", () => ({
	useServerConnection: () => ({
		connection: { status: "connected", baseUrl: "https://example.test" },
	}),
}));
const mockServerInfo = jest.fn();
// One object, as the screen's memo keeps one.
const mockPlatform = { platform: { serverInfo: () => mockServerInfo() } };
jest.mock("@/auth/public-api", () => ({
	publicAuthApi: () => ({}),
	publicPlatformApi: () => mockPlatform,
}));
const mockAsk = {
	requestResetCode: jest.fn(),
	redeemResetCode: jest.fn(),
	checkRecoveryLink: jest.fn(),
	phoneRecoveryCallbacks: jest.fn(),
};
// Looked up at call time: the imports above run before the consts below exist.
jest.mock("@/auth/recovery", () => ({
	requestResetCode: (...a: unknown[]) => mockAsk.requestResetCode(...a),
	redeemResetCode: (...a: unknown[]) => mockAsk.redeemResetCode(...a),
	checkRecoveryLink: (...a: unknown[]) => mockAsk.checkRecoveryLink(...a),
	phoneRecoveryCallbacks: (...a: unknown[]) =>
		mockAsk.phoneRecoveryCallbacks(...a),
}));
const mockOpenWeb = jest.fn();
jest.mock("@/features/settings/webPages", () => ({
	openWebPage: (...a: unknown[]) => mockOpenWeb(...a),
}));
const mockPages = jest.fn();
jest.mock("./RecoverPages", () => ({
	RecoverPages: (props: { otherWay?: unknown }) => {
		mockPages(props);
		return props.otherWay ?? null;
	},
}));

const callbacks = { begin: jest.fn(), finish: jest.fn() };
const pages = () =>
	mockPages.mock.calls.at(-1)?.[0] as {
		begin: unknown;
		finish: unknown;
		onBack: () => void;
		onDone: (r: "set" | "linkSpent", password: string) => void;
	};
const NEW = "Battery staple 2b";

const field = (tree: Tree, label: string): TestNode | undefined =>
	tree.root.findAll(
		(n) =>
			n.props.accessibilityLabel === label &&
			typeof n.props.onChangeText === "function",
	)[0];
const present = (tree: Tree, label: string) =>
	tree.root.findAll((n) => n.props.accessibilityLabel === label).length > 0;

const show = (email = "ana@example.com") =>
	mount(<ForgotPasswordScreen initialEmail={email} />);
async function toCode(tree: Tree) {
	await pressAsync(tree, "Send code");
}
async function toKey(tree: Tree, protectionOn: boolean, keys = "recovery") {
	mockAsk.redeemResetCode.mockResolvedValue({ ok: true, value: "token-1" });
	mockAsk.checkRecoveryLink.mockResolvedValue({
		keys,
		protectionOn,
	});
	await toCode(tree);
	typeInto(tree, "Code", "7K2M-9PQ4");
	await pressAsync(tree, "Continue");
}

beforeEach(() => {
	for (const fn of [
		...Object.values(mockAsk),
		mockOpenWeb,
		mockPages,
		mockRouter.dismissTo,
	])
		fn.mockReset();
	world.signIn.mockReset().mockResolvedValue({ status: "signedIn" });
	mockServerInfo.mockReset().mockResolvedValue({ features: {} });
	world.status = "signedOut";
	mockAsk.requestResetCode.mockResolvedValue({ ok: true, value: null });
	mockAsk.phoneRecoveryCallbacks.mockReturnValue(callbacks);
});

describe("Forgot password, the email", () => {
	it("starts with the email typed on the sign-in screen, and sends only a typed address", async () => {
		const tree = await show("ana@example.com");
		expect(field(tree, "Email")?.props.value).toBe("ana@example.com");
		typeInto(tree, "Email", "no at sign");
		expect(disabled(tree, "Send code")).toBe(true);
		typeInto(tree, "Email", "ana@example.com");
		await pressAsync(tree, "Send code");
		expect(mockAsk.requestResetCode).toHaveBeenCalledWith(
			expect.anything(),
			"ana@example.com",
		);
	});

	it("goes to the code the same way for every address, without saying whether one exists", async () => {
		const tree = await show();
		await toCode(tree);
		expect(words(tree)).toContain(
			"If your account has a recovery key, we sent you a code.",
		);
		expect(present(tree, "Send code")).toBe(false);
	});

	it.each([
		["tooMany", "Too many tries. Try again later."],
		["cannotSend", "This server can't send email."],
		["network", "Couldn't reach the server. Check your connection."],
		["failed", "Couldn't finish. Try again."],
	] as const)(
		"stays on the email with the words for %s",
		async (reason, text) => {
			mockAsk.requestResetCode.mockResolvedValue({ ok: false, reason });
			const tree = await show();
			await toCode(tree);
			expect(words(tree)).toContain(text);
			expect(present(tree, "Send code")).toBe(true);
		},
	);
});

describe("Forgot password, the code", () => {
	it("swaps what is typed and goes on only with a link that leads to recovery", async () => {
		const tree = await show();
		await toKey(tree, true);
		expect(mockAsk.redeemResetCode).toHaveBeenCalledWith(
			expect.anything(),
			"ana@example.com",
			"7K2M-9PQ4",
		);
		expect(mockAsk.checkRecoveryLink).toHaveBeenCalledWith(
			expect.anything(),
			"token-1",
		);
		expect(mockAsk.phoneRecoveryCallbacks).toHaveBeenCalledWith(
			expect.anything(),
			"token-1",
		);
	});

	it("refuses a code that cannot be one before asking the server", async () => {
		const tree = await show();
		await toCode(tree);
		typeInto(tree, "Code", "7K2M");
		await pressAsync(tree, "Continue");
		expect(words(tree)).toContain("Check the code for a typo.");
		expect(mockAsk.redeemResetCode).not.toHaveBeenCalled();
	});

	it("says a wrong code and keeps the code step", async () => {
		mockAsk.redeemResetCode.mockResolvedValue({
			ok: false,
			reason: "wrongCode",
		});
		const tree = await show();
		await toCode(tree);
		typeInto(tree, "Code", "7K2M9PQ4");
		await pressAsync(tree, "Continue");
		expect(words(tree)).toContain("That code didn't work.");
		expect(mockAsk.checkRecoveryLink).not.toHaveBeenCalled();
		// Typing again clears the line.
		typeInto(tree, "Code", "7K2M9PQ5");
		expect(words(tree)).not.toContain("That code didn't work.");
	});

	it("says expired for a token the check does not know, and never opens the pages of the key", async () => {
		mockAsk.redeemResetCode.mockResolvedValue({ ok: true, value: "t" });
		mockAsk.checkRecoveryLink.mockResolvedValue("invalid");
		const tree = await show();
		await toCode(tree);
		typeInto(tree, "Code", "7K2M9PQ4");
		await pressAsync(tree, "Continue");
		expect(words(tree)).toContain("That code has expired. Ask for a new one.");
		expect(mockAsk.phoneRecoveryCallbacks).not.toHaveBeenCalled();
	});

	it("never reads a check that could not be answered as the plain reset", async () => {
		mockAsk.redeemResetCode.mockResolvedValue({ ok: true, value: "t" });
		mockAsk.checkRecoveryLink.mockRejectedValue(
			new KeyFlowError("unavailable"),
		);
		const tree = await show();
		await toCode(tree);
		typeInto(tree, "Code", "7K2M9PQ4");
		await pressAsync(tree, "Continue");
		expect(words(tree)).toContain(
			"Couldn't reach the server. Check your connection.",
		);
		expect(words(tree)).not.toContain("Reset password");
	});

	it("goes Back to the email", async () => {
		const tree = await show();
		await toCode(tree);
		await pressAsync(tree, "Back");
		expect(present(tree, "Send code")).toBe(true);
	});
});

describe("Forgot password, a check that failed after the swap", () => {
	it("keeps the token and asks only the check again, never the spent code", async () => {
		mockAsk.redeemResetCode.mockResolvedValue({ ok: true, value: "token-1" });
		mockAsk.checkRecoveryLink
			.mockRejectedValueOnce(new KeyFlowError("unavailable"))
			.mockResolvedValue({ keys: "recovery", protectionOn: true });
		const tree = await show();
		await toCode(tree);
		typeInto(tree, "Code", "7K2M9PQ4");
		await pressAsync(tree, "Continue");
		expect(words(tree)).toContain(
			"Couldn't reach the server. Check your connection.",
		);
		// Continue stays on, whatever the code field says now.
		expect(disabled(tree, "Continue")).toBe(false);
		await pressAsync(tree, "Continue");
		expect(mockAsk.redeemResetCode).toHaveBeenCalledTimes(1);
		expect(mockAsk.checkRecoveryLink).toHaveBeenCalledTimes(2);
		expect(mockAsk.checkRecoveryLink).toHaveBeenLastCalledWith(
			expect.anything(),
			"token-1",
		);
		expect(pages().begin).toBe(callbacks.begin);
	});

	it("a changed code is a new attempt: the kept token is dropped and the edit is swapped", async () => {
		mockAsk.redeemResetCode
			.mockResolvedValueOnce({ ok: true, value: "token-1" })
			.mockResolvedValueOnce({ ok: true, value: "token-2" });
		mockAsk.checkRecoveryLink
			.mockRejectedValueOnce(new KeyFlowError("unavailable"))
			.mockResolvedValue({ keys: "recovery", protectionOn: true });
		const tree = await show();
		await toCode(tree);
		typeInto(tree, "Code", "7K2M9PQ4");
		await pressAsync(tree, "Continue");
		typeInto(tree, "Code", "7K2M9PQ5");
		await pressAsync(tree, "Continue");
		expect(mockAsk.redeemResetCode).toHaveBeenCalledTimes(2);
		expect(mockAsk.redeemResetCode).toHaveBeenLastCalledWith(
			expect.anything(),
			"ana@example.com",
			"7K2M9PQ5",
		);
		expect(mockAsk.checkRecoveryLink).toHaveBeenLastCalledWith(
			expect.anything(),
			"token-2",
		);
	});

	it("asks for a new code once the server no longer knows the token", async () => {
		mockAsk.redeemResetCode.mockResolvedValue({ ok: true, value: "token-1" });
		mockAsk.checkRecoveryLink
			.mockRejectedValueOnce(new KeyFlowError("unavailable"))
			.mockResolvedValueOnce("invalid")
			.mockResolvedValue({ keys: "recovery", protectionOn: true });
		const tree = await show();
		await toCode(tree);
		typeInto(tree, "Code", "7K2M9PQ4");
		await pressAsync(tree, "Continue");
		await pressAsync(tree, "Continue");
		expect(words(tree)).toContain("That code has expired. Ask for a new one.");
		// The token is gone: the next Continue swaps a typed code again.
		typeInto(tree, "Code", "7K2M9PQ5");
		await pressAsync(tree, "Continue");
		expect(mockAsk.redeemResetCode).toHaveBeenCalledTimes(2);
	});

	it("going Back to the email forgets the token", async () => {
		mockAsk.redeemResetCode.mockResolvedValue({ ok: true, value: "token-1" });
		mockAsk.checkRecoveryLink.mockRejectedValue(
			new KeyFlowError("unavailable"),
		);
		const tree = await show();
		await toCode(tree);
		typeInto(tree, "Code", "7K2M9PQ4");
		await pressAsync(tree, "Continue");
		await pressAsync(tree, "Back");
		await toCode(tree);
		expect(disabled(tree, "Continue")).toBe(true);
	});
});

describe("Forgot password, the code field", () => {
	it("is read as a one-time code that is typed in capitals", async () => {
		const tree = await show();
		await toCode(tree);
		const code = field(tree, "Code");
		expect(code?.props.textContentType).toBe("oneTimeCode");
		expect(code?.props.autoComplete).toBe("one-time-code");
		expect(code?.props.autoCapitalize).toBe("characters");
	});
});

describe("Forgot password, the key", () => {
	it("comes right after the code, with the token's callbacks and nothing that does not work yet", async () => {
		const tree = await show();
		await toKey(tree, true);
		expect(pages().begin).toBe(callbacks.begin);
		expect(pages().finish).toBe(callbacks.finish);
		for (const gone of ["Another device", "Not available", "Reset"])
			expect(words(tree)).not.toContain(gone);
		act(() => pages().onBack());
		expect(present(tree, "Send code")).toBe(true);
	});

	it.each(["recovery", "noRecovery"])(
		"with protection off, keys %s: Reset password is the web's page, which removes the keys",
		async (keys) => {
			const tree = await show();
			await toKey(tree, false, keys);
			expect(words(tree)).toContain("Removes your keys and recovery key.");
			const reset = tree.root.findAll(
				(n) =>
					n.props.accessibilityRole === "link" &&
					typeof n.props.onPress === "function",
			)[0];
			if (!reset) throw new Error("no Reset password link");
			act(() => (reset.props.onPress as () => void)());
			expect(mockOpenWeb).toHaveBeenCalledWith(
				"https://example.test",
				"/auth/forgot-password",
			);
		},
	);

	it("a link that leads to no recovery key says so, with no field to type one in", async () => {
		const tree = await show();
		await toKey(tree, true, "noRecovery");
		expect(words(tree)).toContain("This account has no recovery key.");
		expect(mockPages).not.toHaveBeenCalled();
		await pressAsync(tree, "Back");
		expect(present(tree, "Send code")).toBe(true);
	});
});

describe("Forgot password, the end", () => {
	const end = async (result: "set" | "linkSpent" = "set") => {
		const tree = await show();
		await toKey(tree, true);
		await act(async () => pages().onDone(result, NEW));
		return tree;
	};

	it.each(["set", "linkSpent"] as const)(
		"signs in with the new password, the ordinary way (%s)",
		async (result) => {
			await end(result);
			expect(world.signIn.mock.calls).toEqual([["ana@example.com", NEW]]);
			expect(world.toast.show).toHaveBeenCalledWith({
				message: "Password changed",
			});
			expect(mockRouter.dismissTo).not.toHaveBeenCalled();
			expect(world.endSession).not.toHaveBeenCalled();
		},
	);

	it.each([
		["two-factor is on", { status: "twoFactor" }, { step: "code" }],
		["it is refused", { status: "error", reason: "network" }, {}],
	])(
		"goes to the sign-in screen when %s, which is told how it ended",
		async (_, step, more) => {
			for (const result of ["set", "linkSpent"] as const) {
				world.signIn.mockResolvedValue(step);
				mockRouter.dismissTo.mockClear();
				await end(result);
				expect(mockRouter.dismissTo.mock.calls).toEqual([
					[{ pathname: "/sign-in", params: { password: result, ...more } }],
				]);
			}
			expect(world.toast.show).not.toHaveBeenCalled();
		},
	);

	it("goes there too when signing in throws", async () => {
		world.signIn.mockRejectedValue(new Error("x"));
		await end();
		expect(mockRouter.dismissTo).toHaveBeenCalledTimes(1);
	});

	it("opened from the unlock screen, ends this phone's session first, and discards nothing", async () => {
		world.status = "signedIn";
		const order: string[] = [];
		world.endSession.mockImplementation(async () => {
			order.push("end");
			return undefined;
		});
		world.signIn.mockImplementation(async () => {
			order.push("signIn");
			return { status: "signedIn" };
		});
		await end();
		expect(order).toEqual(["end", "signIn"]);
		expect(world.signOut).not.toHaveBeenCalled();
	});
});

it("promises no code from a server that sends no email", async () => {
	mockServerInfo.mockResolvedValue({ features: { sendsEmail: false } });
	const tree = await show();
	await act(async () => undefined);
	expect(words(tree)).toContain("This server can't send email.");
	expect(words(tree)).not.toContain("we will send you a code");
	expect(disabled(tree, "Send code")).toBe(true);
});
