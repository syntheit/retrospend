import { DeleteAccountSheet } from "./DeleteAccountSheet";

// Deleting the account sends the helper's secret as the password, stops with
// the refusal's words when the helper refuses, words a refused call from its
// status and code (never the server's text), forgets the keyed record once the
// account is gone, and drops the typed password when the sheet closes.
const renderer = require("react-test-renderer");
const { act, create } = renderer;

interface TestNode {
	props: Record<string, unknown>;
	findAll(match: (node: TestNode) => boolean): TestNode[];
}

const mockDelete = jest.fn();
const mockSignedOut = jest.fn(async () => "done");
const mockAlert = jest.fn();
jest.mock("@/ui/alert", () => ({
	showAlert: (...args: unknown[]) => mockAlert(...args),
}));
/** As the session does it: signs out once the server took the deletion. */
const mockDeleteAccount = jest.fn(async (remove: () => Promise<void>) => {
	await remove();
	return mockSignedOut();
});
const mockResolve = jest.fn();
const mockForget = jest.fn();
const mockApi = {
	account: {
		deletionPreview: async () => ({
			projectsToHandOver: [],
			projectsToDelete: [],
			settlementsToAutoConfirm: 0,
			settlementsToCancel: 0,
			verificationsToAutoAccept: 0,
			sharedTransactionsToAnonymize: 0,
		}),
		delete: mockDelete,
	},
};
const mockState = {
	current: {
		status: "signedIn",
		me: { id: "u1", email: "ana@example.com" },
	} as {
		status: string;
		me: { id: string; email: string } | null;
	},
};
jest.mock("@/auth/session", () => ({
	useSession: () => ({
		api: mockApi,
		baseUrl: "https://retrospend.app",
		state: mockState.current,
		deleteAccount: mockDeleteAccount,
	}),
}));
jest.mock("@/auth/session-secret", () => ({
	resolveSessionSecret: (...args: unknown[]) => mockResolve(...args),
}));
jest.mock("@/auth/device-records", () => ({
	forgetAccount: (...args: unknown[]) => mockForget(...args),
}));
jest.mock("@/data/ids", () => ({ newClientId: () => "key-1" }));
jest.mock("@/theme", () => ({
	useTheme: () => require("@retrospend/tokens/theme").light,
}));
jest.mock("./deleteLines", () => ({ projectLines: () => [] }));
jest.mock("@/ui/Text", () => {
	const { Text } = require("react-native");
	return {
		Text: (props: { children?: unknown }) => <Text>{props.children}</Text>,
	};
});
jest.mock("@/ui/Sheet", () => {
	const { View } = require("react-native");
	const { BarNote } = require("@/ui/BarNote");
	return {
		useSheetBodySize: () => ({ height: 400 }),
		// Children stay mounted when closed, as the native sheet's state does, so
		// a test can read what a closed sheet still holds.
		Sheet: ({
			children,
			footer,
			note,
		}: {
			note?: string | null;
			children: unknown;
			footer: unknown;
			visible: boolean;
		}) => (
			<View>
				{children}
				<BarNote text={note} />
				{footer}
			</View>
		),
	};
});
jest.mock("@/ui/TextField", () => {
	const { TextInput } = require("react-native");
	return {
		TextField: (props: {
			label: string;
			value: string;
			onChangeText(v: string): void;
		}) => (
			<TextInput
				onChangeText={props.onChangeText}
				testID="password"
				value={props.value}
			/>
		),
	};
});
jest.mock("@/ui/Button", () => {
	const { Pressable, Text } = require("react-native");
	return {
		Button: (props: { label: string; variant?: string; onPress(): void }) => (
			<Pressable onPress={props.onPress} testID={`button:${props.variant}`}>
				<Text>{props.label}</Text>
			</Pressable>
		),
	};
});
jest.mock("use-intl", () => {
	const { loadMessages } = require("@/lib/i18n");
	const messages = loadMessages("en");
	const lookup = (ns: string | undefined, key: string) =>
		(ns ? `${ns}.${key}` : key)
			.split(".")
			// biome-ignore lint/suspicious/noExplicitAny: a walk over the JSON tree
			.reduce((node: any, part: string) => node?.[part], messages);
	return {
		useTranslations: (ns?: string) => (key: string) =>
			String(lookup(ns, key) ?? key),
	};
});

async function render() {
	let root: { root: TestNode; update(element: unknown): void } | undefined;
	await act(async () => {
		root = create(<DeleteAccountSheet onClose={jest.fn()} visible />);
	});
	if (!root) throw new Error("not rendered");
	const rendered = root;
	const tree = root.root;
	const setVisible = async (visible: boolean) => {
		await act(async () => {
			rendered.update(
				<DeleteAccountSheet onClose={jest.fn()} visible={visible} />,
			);
		});
	};
	const byId = (id: string) =>
		tree.findAll((n) => n.props.testID === id)[0] as TestNode;
	await act(async () => {
		(byId("password").props.onChangeText as (v: string) => void)("typed pw");
	});
	const remove = async () => {
		await act(async () => {
			await (byId("button:danger").props.onPress as () => Promise<void>)();
		});
	};
	const texts = () =>
		tree
			.findAll((n) => typeof n.props.children === "string")
			.map((n) => n.props.children as string);
	const typed = () => byId("password").props.value as string;
	return { remove, texts, setVisible, typed };
}

beforeEach(() => {
	for (const m of [mockDelete, mockResolve, mockForget, mockAlert])
		m.mockReset();
	mockSignedOut.mockReset().mockResolvedValue("done");
	mockState.current = {
		status: "signedIn",
		me: { id: "u1", email: "ana@example.com" },
	};
	mockDelete.mockResolvedValue({ ok: true });
	mockForget.mockResolvedValue(undefined);
});

describe("DeleteAccountSheet", () => {
	it("sends the sign-in secret, not the typed password, then forgets the record", async () => {
		mockResolve.mockResolvedValue({ ok: true, secret: "SECRET" });
		const s = await render();
		await s.remove();
		expect(mockResolve).toHaveBeenCalledWith({
			api: mockApi,
			baseUrl: "https://retrospend.app",
			userId: "u1",
			password: "typed pw",
		});
		expect(mockDelete).toHaveBeenCalledWith(
			{ password: "SECRET" },
			{ context: { idempotencyKey: "key-1" } },
		);
		expect(mockForget).toHaveBeenCalledWith({
			baseUrl: "https://retrospend.app",
			userId: "u1",
			email: "ana@example.com",
		});
		expect(mockSignedOut).toHaveBeenCalled();
	});

	it("says so when something of the account is still on the phone", async () => {
		mockResolve.mockResolvedValue({ ok: true, secret: "SECRET" });
		const s = await render();
		await s.remove();
		expect(mockAlert).not.toHaveBeenCalled();
		mockSignedOut.mockResolvedValue("left");
		await s.remove();
		expect(mockAlert).toHaveBeenCalledWith(
			"Delete account",
			"Some of your data is still on this phone.",
		);
	});

	it("deletes nothing and says why when the helper refuses", async () => {
		mockResolve.mockResolvedValue({ ok: false, reason: "protectionRefused" });
		const s = await render();
		await s.remove();
		expect(mockDelete).not.toHaveBeenCalled();
		expect(s.texts()).toContain(
			"The server's answer about this account looks wrong. Nothing was sent. Contact the person who runs this server.",
		);
	});
});

describe("DeleteAccountSheet for an account that has not moved", () => {
	it("shows the notice and deletes nothing; closing drops it", async () => {
		mockResolve.mockResolvedValue({ ok: false, reason: "notMoved" });
		const s = await render();
		await s.remove();
		expect(mockDelete).not.toHaveBeenCalled();
		expect(s.texts()).toContain("Not ready for the app");
		await s.setVisible(false);
		expect(s.texts()).not.toContain("Not ready for the app");
	});
});

describe("DeleteAccountSheet closing", () => {
	it("drops the typed password and the refusal when the sheet closes", async () => {
		mockResolve.mockResolvedValue({ ok: false, reason: "protectionRefused" });
		const s = await render();
		await s.remove();
		expect(s.typed()).toBe("typed pw");
		expect(s.texts()).toContain(
			"The server's answer about this account looks wrong. Nothing was sent. Contact the person who runs this server.",
		);
		await s.setVisible(false);
		expect(s.typed()).toBe("");
		expect(s.texts()).not.toContain(
			"The server's answer about this account looks wrong. Nothing was sent. Contact the person who runs this server.",
		);
	});
});

describe("DeleteAccountSheet when the server refuses the call", () => {
	const RAW = "raw server text with the email ana@example.com";
	const refused = (status?: number, code?: string) =>
		Object.assign(new Error(RAW), { status, code });

	it("words each refusal from its status and code, never the server's text", async () => {
		const cases: [unknown, string][] = [
			[
				refused(403, "forbidden"),
				"You're the only admin. Make someone else an admin first, then you can delete your account.",
			],
			[
				refused(429, "rate_limited"),
				"Too many tries. Wait a minute and try again.",
			],
			// Nobody knows whether the server did it: no answer, one that says nothing, or one an earlier try would also get.
			...[undefined, 500, 401, 404, 409].map((status): [unknown, string] => [
				refused(status),
				"We couldn't confirm whether your account was deleted.",
			]),
			[
				refused(400, "bad_request"),
				"Couldn't delete the account. Check your password and try again.",
			],
		];
		for (const [error, words] of cases) {
			mockResolve.mockResolvedValue({ ok: true, secret: "SECRET" });
			mockDelete.mockRejectedValue(error);
			const s = await render();
			await s.remove();
			expect(s.texts()).toContain(words);
			expect(s.texts().join("\n")).not.toContain("raw server text");
			expect(mockSignedOut).not.toHaveBeenCalled();
		}
	});
});

describe("DeleteAccountSheet without a profile", () => {
	it("says it could not delete and sends nothing", async () => {
		mockState.current = { status: "signedIn", me: null };
		const s = await render();
		await s.remove();
		expect(mockResolve).not.toHaveBeenCalled();
		expect(mockDelete).not.toHaveBeenCalled();
		expect(s.texts()).toContain(
			"Couldn't delete the account. Check your password and try again.",
		);
	});
});
