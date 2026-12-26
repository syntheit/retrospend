import { PasswordSheet } from "./PasswordSheet";

// The password sheet: Update password waits for the current password, every
// rule and a matching confirmation; it sends both passwords once, closes and
// says the other devices are signed out; a refusal stays in the sheet in the
// words for its status.
const renderer = require("react-test-renderer");
const { act, create } = renderer;

interface TestNode {
	props: Record<string, unknown>;
	findAll(match: (node: TestNode) => boolean): TestNode[];
}

// The contract's runtime is ESM, so the sheet gets the real password rules
// file (it imports nothing) in its place.
jest.mock("@retrospend/api-contract", () =>
	jest.requireActual(
		"../../../../../../packages/api-contract/src/account/password-rules",
	),
);
const mockChange = jest.fn();
const mockKeyed = jest.fn();
let mockUserId: string | undefined = "user-1";
const mockRotate = jest.fn();
const mockProtection = { beginPasswordRotation: jest.fn() };
jest.mock("@/auth/session", () => ({
	useSession: () => ({
		api: {
			account: { changePassword: mockChange },
			protection: mockProtection,
		},
		baseUrl: "https://retrospend.app",
		state: {
			status: "signedIn",
			me: { id: mockUserId, email: "ana@example.com" },
		},
	}),
}));
const mockResolve = jest.fn();
const mockMake = jest.fn();
jest.mock("@/auth/session-secret", () => ({
	resolveSessionSecret: (...args: unknown[]) => mockResolve(...args),
	sessionIsKeyed: (...args: unknown[]) => mockKeyed(...args),
}));
jest.mock("@/auth/sign-in-secret", () => ({
	keysLookup: () => "lookup",
	statusOf: (error: { status?: number }) => error.status ?? null,
	newPasswordText: (...args: unknown[]) => mockMake(...args),
	rotatePassword: (...args: unknown[]) => mockRotate(...args),
}));
const mockHolder = { status: jest.fn(() => "ready"), adopt: jest.fn() };
jest.mock("@/protection/key-holder", () => ({
	keyHolderFor: () => mockHolder,
}));
jest.mock("@/data/ids", () => ({ newClientId: () => "key-1" }));
const mockToast = { show: jest.fn(), dismiss: jest.fn() };
jest.mock("@/ui/Toast", () => ({ useToast: () => mockToast }));
jest.mock("@/ui/Glyph", () => ({ Glyph: () => null }));
jest.mock("@/ui/Sheet", () => {
	const { View } = require("react-native");
	const { BarNote } = require("@/ui/BarNote");
	return {
		Sheet: ({
			children,
			note,
			noteTone,
			visible,
		}: {
			noteTone?: "danger";
			children: unknown;
			note?: string | null;
			visible: boolean;
		}) =>
			visible ? (
				<View>
					{children}
					<BarNote text={note} tone={noteTone} />
				</View>
			) : null,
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
				testID={`field:${props.label}`}
				value={props.value}
			/>
		),
	};
});
jest.mock("@/ui/Button", () => {
	const { Pressable, Text } = require("react-native");
	return {
		Button: (props: { label: string; disabled?: boolean; onPress(): void }) => (
			<Pressable
				accessibilityState={{ disabled: !!props.disabled }}
				onPress={props.onPress}
				testID="submit"
			>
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
		useTranslations:
			(ns?: string) =>
			(key: string, values: Record<string, unknown> = {}) =>
				String(lookup(ns, key) ?? key).replace(/\{(\w+)\}/g, (_, name) =>
					String(values[name]),
				),
	};
});

const onClose = jest.fn();

async function render() {
	let root: { root: TestNode } | undefined;
	// It asks on opening whether the account has keys.
	await act(async () => {
		root = create(<PasswordSheet onClose={onClose} visible />);
	});
	if (!root) throw new Error("not rendered");
	const tree = root.root;
	const byId = (id: string) =>
		tree.findAll((n) => n.props.testID === id)[0] as TestNode;
	const type = (label: string, text: string) =>
		act(() => {
			(byId(`field:${label}`).props.onChangeText as (v: string) => void)(text);
		});
	const submit = async () => {
		await act(async () => {
			await (byId("submit").props.onPress as () => Promise<void>)();
		});
	};
	const disabled = () =>
		(byId("submit").props.accessibilityState as { disabled: boolean }).disabled;
	const texts = () =>
		tree
			.findAll((n) => typeof n.props.children === "string")
			.map((n) => n.props.children as string);
	const toneOf = (text: string) =>
		tree.findAll((n) => n.props.children === text && Boolean(n.props.tone))[0]
			?.props.tone;
	return { type, submit, disabled, texts, toneOf };
}

beforeEach(() => {
	mockChange.mockReset();
	mockKeyed.mockReset();
	mockKeyed.mockResolvedValue({ ok: true, keyed: false });
	mockRotate.mockReset();
	mockResolve.mockReset();
	mockResolve.mockResolvedValue({ ok: true, secret: "SECRET" });
	mockMake.mockReset();
	mockMake.mockResolvedValue({ ok: true, text: "CREDENTIAL" });
	mockUserId = "user-1";
	mockToast.show.mockReset();
	onClose.mockReset();
});

describe("PasswordSheet", () => {
	it("waits for every rule and a match, then changes the password once", async () => {
		mockChange.mockResolvedValue({ signedOut: 2 });
		const s = await render();
		expect(s.disabled()).toBe(true);
		expect(s.texts()).toContain("8 or more characters");
		s.type("Current password", "Old password 1");
		s.type("New password", "Battery staple 2");
		expect(s.disabled()).toBe(true);
		s.type("Confirm new password", "Battery staple 2");
		expect(s.disabled()).toBe(false);
		await s.submit();
		expect(mockChange).toHaveBeenCalledTimes(1);
		expect(mockResolve).toHaveBeenCalledWith({
			api: expect.objectContaining({ protection: mockProtection }),
			baseUrl: "https://retrospend.app",
			userId: "user-1",
			password: "Old password 1",
		});
		expect(mockMake).toHaveBeenCalledWith("Battery staple 2");
		expect(mockChange).toHaveBeenCalledWith(
			{ currentPassword: "SECRET", newPassword: "CREDENTIAL" },
			{ context: { idempotencyKey: "key-1" } },
		);
		expect(onClose).toHaveBeenCalled();
		expect(mockToast.show).toHaveBeenCalledWith({
			message: "Password changed. Your other devices are signed out.",
		});
	});

	it("keeps a refusal in the sheet in the words for its status", async () => {
		const s = await render();
		s.type("Current password", "Wrong 1");
		s.type("New password", "Battery staple 2");
		s.type("Confirm new password", "Battery staple 2");
		mockChange.mockRejectedValueOnce({ status: 400 });
		await s.submit();
		expect(s.texts()).toContain("The current password is wrong.");
		expect(s.toneOf("The current password is wrong.")).toBe("danger");
		mockChange.mockRejectedValueOnce({ status: 429 });
		await s.submit();
		expect(s.texts()).toContain("Too many tries. Try again later.");
		expect(onClose).not.toHaveBeenCalled();
	});

	it("sends nothing when there is no secret or no credential, and says why", async () => {
		const s = await render();
		s.type("Current password", "Old password 1");
		s.type("New password", "Battery staple 2");
		s.type("Confirm new password", "Battery staple 2");
		for (const [reason, words] of [
			["notMoved", "Not ready for the app"],
			[
				"serverTooOld",
				"This server is too old for this app. Ask the person who runs it to update.",
			],
			["unknown", "Couldn't change the password. Try again."],
		]) {
			mockResolve.mockResolvedValueOnce({ ok: false, reason });
			await s.submit();
			expect(s.texts()).toContain(words);
		}
		// The notice goes with the next try.
		expect(s.texts()).not.toContain("Not ready for the app");
		mockMake.mockResolvedValueOnce({ ok: false, reason: "weakPassword" });
		await s.submit();
		expect(s.texts()).toContain("The new password doesn't meet the rules.");
		expect(mockChange).not.toHaveBeenCalled();
	});

	it("words a protected account's refusal by its code, not its status", async () => {
		const s = await render();
		s.type("Current password", "Old password 1");
		s.type("New password", "Battery staple 2");
		s.type("Confirm new password", "Battery staple 2");
		mockChange.mockRejectedValueOnce({
			status: 403,
			code: "protected_password",
		});
		await s.submit();
		expect(s.texts()).toContain("Locked while Advanced protection is on.");
		expect(onClose).not.toHaveBeenCalled();
	});

	it("sends nothing when the account id is not known", async () => {
		mockUserId = undefined;
		mockKeyed.mockResolvedValue({ ok: true, keyed: true });
		const s = await render();
		s.type("Current password", "Old password 1");
		s.type("New password", "Battery staple 2");
		s.type("Confirm new password", "Battery staple 2");
		await s.submit();
		expect(mockKeyed).not.toHaveBeenCalled();
		expect(mockResolve).not.toHaveBeenCalled();
		expect(mockRotate).not.toHaveBeenCalled();
		expect(mockChange).not.toHaveBeenCalled();
		expect(s.texts()).toContain("Couldn't change the password. Try again.");
	});

	describe("a keyed account", () => {
		async function filled() {
			mockKeyed.mockResolvedValue({ ok: true, keyed: true });
			const s = await render();
			s.type("Current password", "Old password 1");
			s.type("New password", "Battery staple 2");
			s.type("Confirm new password", "Battery staple 2");
			return s;
		}

		it("takes the rotation, never the plain route, and says the change is done", async () => {
			mockRotate.mockResolvedValue({ ok: true });
			const s = await filled();
			await s.submit();
			expect(mockRotate).toHaveBeenCalledTimes(1);
			expect(mockRotate).toHaveBeenCalledWith({
				api: mockProtection,
				baseUrl: "https://retrospend.app",
				userId: "user-1",
				current: "Old password 1",
				next: "Battery staple 2",
				lookup: "lookup",
				newKey: expect.any(Function),
			});
			expect(mockChange).not.toHaveBeenCalled();
			expect(onClose).toHaveBeenCalled();
			expect(mockToast.show).toHaveBeenCalledWith({
				message: "Password changed. Your other devices are signed out.",
			});
		});

		it("asks for 14 characters", async () => {
			mockKeyed.mockResolvedValue({ ok: true, keyed: true });
			const s = await render();
			expect(s.texts()).toContain("14 or more characters");
			s.type("Current password", "Old password 1");
			for (const [next, disabled] of [
				["Abcdefghij123", true],
				["Abcdefghij1234", false],
			] as const) {
				s.type("New password", next);
				s.type("Confirm new password", next);
				expect(s.disabled()).toBe(disabled);
			}
		});

		it("fills a key holder that has no keys, and leaves a full one alone", async () => {
			mockRotate.mockResolvedValue({ ok: true });
			mockHolder.status.mockReturnValueOnce("none");
			await (await filled()).submit();
			expect(mockRotate.mock.calls[0]?.[0].adopt).toBe(mockHolder.adopt);
			await (await filled()).submit();
			expect(mockRotate.mock.calls[1]?.[0]).not.toHaveProperty("adopt");
		});

		it("keeps a refusal in the sheet in the words for its reason", async () => {
			const s = await filled();
			for (const [reason, text] of [
				["wrongPassword", "The current password is wrong."],
				["rateLimited", "Too many tries. Try again later."],
				["protectionRefused", "Couldn't change the password. Try again."],
				["weakPassword", "The new password doesn't meet the rules."],
				["unavailable", "Locked while Advanced protection is on."],
				[
					"keysMissing",
					"The server says this account has no protection keys now.",
				],
			] as const) {
				mockRotate.mockResolvedValueOnce({ ok: false, reason });
				await s.submit();
				expect(s.texts()).toContain(text);
			}
			expect(mockChange).not.toHaveBeenCalled();
			expect(onClose).not.toHaveBeenCalled();
			expect(mockToast.show).not.toHaveBeenCalled();
		});
	});

	it("sends nothing when it cannot tell whether the account is keyed", async () => {
		mockKeyed.mockResolvedValue({ ok: false, reason: "network" });
		const s = await render();
		s.type("Current password", "Old password 1");
		s.type("New password", "Battery staple 2");
		s.type("Confirm new password", "Battery staple 2");
		await s.submit();
		expect(mockChange).not.toHaveBeenCalled();
		expect(s.texts()).toContain(
			"Couldn't reach the server. Check your connection.",
		);
	});

	it("says when the new passwords differ", async () => {
		const s = await render();
		s.type("New password", "Battery staple 2");
		s.type("Confirm new password", "Battery staple 3");
		expect(s.texts()).toContain("The new passwords don't match");
	});
});
