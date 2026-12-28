import { EnableFailure } from "@retrospend/crypto/client";
import vectors from "@retrospend/crypto/vectors/keys.vectors.json";
import { EnableSheet, type EnableSheetProps } from "./EnableSheet";

// The enable sheet's view states, one step at a time: what changes, the new
// password, the ways back in, saving the recovery key, retyping two groups,
// confirming it is you, and the end, where the notice says the keys are made
// and nothing is sealed yet. The sheet only calls back; these tests drive it
// the way a person does and read what it shows.
const renderer = require("react-test-renderer");
const { act, create } = renderer;

interface TestNode {
	type: unknown;
	props: Record<string, unknown>;
	findAll(match: (node: TestNode) => boolean): TestNode[];
}

jest.mock("@/protection/app-cover", () => ({
	holdCover: (...given: unknown[]) => {
		mockCover(...given);
		return () => undefined;
	},
	quietKeyboard: () => undefined,
	behindAnother: (open: () => Promise<unknown>) => open(),
}));
const mockCover = jest.fn();
jest.mock("@/crypto/native", () => ({ getPrimitives: jest.fn() }));
// The app's own toast, and the one of the sheet, which is over it.
const mockToast = { show: jest.fn(), dismiss: jest.fn() };
const mockSheetToast = { show: jest.fn(), dismiss: jest.fn() };
jest.mock("@/ui/Toast", () => {
	const { createContext, useContext } = require("react");
	const Shown = createContext(null);
	return {
		useToast: () => useContext(Shown) ?? mockToast,
		ToastProvider: ({ children }: { children: unknown }) => (
			<Shown.Provider value={mockSheetToast}>{children}</Shown.Provider>
		),
	};
});
jest.mock("@/ui/Glyph", () => ({ Glyph: () => null }));
jest.mock("@/ui/Sheet", () => {
	const { View, Text } = require("react-native");
	const { BarNote } = require("@/ui/BarNote");
	return {
		useSheetBodySize: () => ({}),
		Sheet: ({
			children,
			footer,
			title,
			visible,
			onClose,
			locked,
			systemBack,
			note,
		}: {
			note?: string | null;
			children: unknown;
			footer: unknown;
			title: string;
			visible: boolean;
			onClose: () => void;
			locked?: boolean;
			systemBack?: () => void;
		}) =>
			visible ? (
				<View>
					<Text
						accessibilityState={{ disabled: !!locked }}
						onPress={onClose}
						testID="sheet-close"
					>
						{title}
					</Text>
					{systemBack ? (
						<Text onPress={systemBack} testID="system-back">
							Back
						</Text>
					) : null}
					{children}
					<View testID="footer">
						<BarNote text={note} />
						{footer}
					</View>
				</View>
			) : null,
	};
});
jest.mock("@/ui/TextField", () => {
	const { TextInput, Text } = require("react-native");
	return {
		FieldError: ({ children }: { children: string }) => <Text>{children}</Text>,
		TextField: (props: {
			label: string;
			value: string;
			invalid?: boolean;
			onChangeText(v: string): void;
		}) => (
			<TextInput
				accessibilityState={{ invalid: !!props.invalid }}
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
		Button: (props: {
			label: string;
			disabled?: boolean;
			busy?: boolean;
			onPress(): void;
		}) => (
			<Pressable
				accessibilityState={{ disabled: !!props.disabled, busy: !!props.busy }}
				onPress={props.onPress}
				testID={`button:${props.label}`}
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
			(ns?: string) => (key: string, values?: Record<string, unknown>) =>
				String(lookup(ns, key) ?? key).replace(
					/\{(\w+)\}/g,
					(_, name: string) => String(values?.[name]),
				),
	};
});
const mockCopy = jest.fn();
const mockSave = jest.fn();
jest.mock("./recoveryKeyActions", () => ({
	copyRecoveryKey: (...a: unknown[]) => mockCopy(...a),
	saveRecoveryKeyFile: (...a: unknown[]) => mockSave(...a),
}));

// A vector whose nine groups are all different, so a wrong group is never
// accidentally another group's twin.
const found = vectors.recoveryKeys.find((k) => {
	const groups = k.text.split("-");
	return new Set(groups).size === groups.length;
});
if (!found) throw new Error("no vector with nine different groups");
const KEY = found.text;
const GROUPS = KEY.split("-");
const PASSWORD = "Battery staple 2";

const makeKeys = jest.fn();
const saveKeys = jest.fn();
// Every draft makeKeys hands out, so a test can say whose wipe ran.
const drafts: {
	keyText: string;
	wipe: jest.Mock;
	mayBeStored: jest.Mock;
}[] = [];
const draftOf = () => {
	const draft = {
		keyText: KEY,
		wipe: jest.fn(),
		mayBeStored: jest.fn(() => false),
	};
	drafts.push(draft);
	return draft;
};
const onClose = jest.fn();

function render(extra: Partial<EnableSheetProps> = {}) {
	const element = (visible: boolean) => (
		<EnableSheet
			account="ana@example.com"
			makeKeys={makeKeys}
			onClose={onClose}
			// Always the first candidate, so Back's "new groups" is visible.
			random={() => 0}
			save={saveKeys}
			twoFactor={false}
			visible={visible}
			{...extra}
		/>
	);
	let root: { root: TestNode; update(e: unknown): void } | undefined;
	act(() => {
		root = create(element(true));
	});
	if (!root) throw new Error("not rendered");
	const tree = root.root;
	const find = (id: string) =>
		tree.findAll((n) => n.props.testID === id)[0] as TestNode | undefined;
	const must = (id: string): TestNode => {
		const node = find(id);
		if (!node) throw new Error(`nothing with id ${id}`);
		return node;
	};
	const seeWhich = async () => {
		const link = tree.findAll(
			(n) => n.props.label === "See which" && "onPress" in n.props,
		)[0];
		await act(async () => (link?.props.onPress as () => void)?.());
	};
	const press = async (label: string) => {
		const node = find(`button:${label}`);
		if (!node) throw new Error(`no button ${label}`);
		// Not awaited: a run that is still pending (the busy state) must not hang the press.
		await act(async () => {
			(node.props.onPress as () => void)();
		});
	};
	const type = (label: string, text: string) =>
		act(() => {
			(must(`field:${label}`).props.onChangeText as (v: string) => void)(text);
		});
	const disabled = (label: string) =>
		(
			find(`button:${label}`)?.props.accessibilityState as
				| { disabled: boolean }
				| undefined
		)?.disabled;
	const texts = () =>
		tree
			// Host nodes only, so a word is counted once, not once per wrapper.
			.findAll(
				(n) =>
					typeof n.type === "string" && typeof n.props.children === "string",
			)
			.map((n) => n.props.children as string);
	const title = () => find("sheet-close")?.props.children as string | undefined;
	const setVisible = (visible: boolean) =>
		act(() => root?.update(element(visible)));
	return {
		find,
		must,
		press,
		seeWhich,
		type,
		disabled,
		texts,
		title,
		setVisible,
	};
}

type Screen = ReturnType<typeof render>;

async function toMethods(s: Screen) {
	await s.press("Continue");
	s.type("New password", PASSWORD);
	s.type("Confirm new password", PASSWORD);
	await s.press("Continue");
}

async function toConfirmKey(s: Screen) {
	await toMethods(s);
	await s.press("Create key");
	await s.press("I saved it");
}

async function toConfirmYou(s: Screen) {
	await toConfirmKey(s);
	// random() is 0 and no pair came before: groups 1 and 2.
	s.type("Group 1", GROUPS[0] as string);
	s.type("Group 2", GROUPS[1] as string);
	await s.press("Continue");
	await s.press("Continue");
}

beforeEach(() => {
	for (const fn of [makeKeys, saveKeys, onClose, mockCopy, mockSave])
		fn.mockReset();
	mockToast.show.mockReset();
	mockSheetToast.show.mockReset();
	drafts.length = 0;
	makeKeys.mockImplementation(async () => draftOf());
	saveKeys.mockResolvedValue(undefined);
});

// Android's Back closed the sheet and dropped the key the person was reading.
it("Android's Back goes where the footer's Back goes, and only where there is one", async () => {
	const s = render();
	expect(s.find("system-back")).toBeUndefined();
	await toConfirmKey(s);
	const back = async () => {
		const onPress = s.must("system-back").props.onPress as () => void;
		await act(async () => onPress());
	};
	const at = s.title();
	await back();
	expect(s.title()).not.toBe(at);
	expect(s.texts()).toContain(GROUPS[0]);
	expect(onClose).not.toHaveBeenCalled();
});

describe("EnableSheet, what changes", () => {
	it("P35: says what changes, that shared data stays visible, and what stays, and cancels", async () => {
		const s = render();
		expect(s.title()).toBe("Turn on Advanced protection");
		expect(s.texts()).toEqual(
			expect.arrayContaining([
				"What this changes",
				"Your budgets, Wealth and expenses that are not shared or in a project are locked with a key only your devices hold.",
				"Projects, even ones only you are in, and shared expenses stay visible to the server and the people in them.",
				"Older server backups keep a copy until they expire, 30 days by default.",
				"Some features turn off.",
				"What stays the same",
				"Your data and figures.",
			]),
		);
		await s.press("Cancel");
		expect(onClose).toHaveBeenCalledTimes(1);
	});

	it("keeps See which and its list with what changes, above what stays", async () => {
		const s = render();
		const order = () => {
			const texts = s.texts();
			return (word: string) => texts.indexOf(word);
		};
		expect(order()("See which")).toBeLessThan(order()("What stays the same"));
		await s.seeWhich();
		expect(order()("Webhooks")).toBeGreaterThan(-1);
		expect(order()("Webhooks")).toBeLessThan(order()("What stays the same"));
	});

	it("lists what turns off in place", async () => {
		const s = render();
		await s.seeWhich();
		expect(s.texts()).toContain("Webhooks");
		expect(s.texts()).not.toContain("See which");
	});
});

describe("EnableSheet, new password", () => {
	it("asks for a password that was never used in Retrospend", async () => {
		const s = render();
		await s.press("Continue");
		expect(s.texts()).toContain(
			"This password unlocks your data and can't be reset by email. Use one you have never used in Retrospend.",
		);
	});

	it("waits for every rule and two matching entries", async () => {
		const s = render();
		await s.press("Continue");
		expect(s.title()).toBe("Set a new password");
		expect(s.disabled("Continue")).toBe(true);
		s.type("New password", "Abcdefghij123");
		s.type("Confirm new password", "short");
		expect(s.disabled("Continue")).toBe(true);
		s.type("New password", PASSWORD);
		expect(s.texts()).toContain("The new passwords don't match");
		expect(s.disabled("Continue")).toBe(true);
		s.type("Confirm new password", PASSWORD);
		expect(s.texts()).not.toContain("The new passwords don't match");
		expect(s.disabled("Continue")).toBe(false);
	});

	it("shows the busy state while the keys are made, then drops the password", async () => {
		let release: (r: unknown) => void = () => undefined;
		makeKeys.mockReturnValue(new Promise((r) => (release = r)));
		const s = render();
		await s.press("Continue");
		s.type("New password", PASSWORD);
		s.type("Confirm new password", PASSWORD);
		await s.press("Continue");
		expect(makeKeys).toHaveBeenCalledTimes(1);
		expect(makeKeys).toHaveBeenCalledWith(PASSWORD);
		// The label changes and a second press does nothing.
		expect(s.disabled("Making your keys")).toBe(true);
		await s.press("Making your keys");
		expect(makeKeys).toHaveBeenCalledTimes(1);
		await act(async () => release(draftOf()));
		expect(s.title()).toBe("Add a way to get back in");
		// Back to the password: the keys are wiped, once, and the fields are empty.
		await s.press("Back");
		expect(drafts[0]?.wipe).toHaveBeenCalledTimes(1);
		expect(s.find("field:New password")?.props.value).toBe("");
		expect(s.find("field:Confirm new password")?.props.value).toBe("");
	});

	it("ends on a final code from makeKeys, with its words and only Close", async () => {
		makeKeys.mockRejectedValue(new EnableFailure("notOffered"));
		const s = render();
		await s.press("Continue");
		s.type("New password", PASSWORD);
		s.type("Confirm new password", PASSWORD);
		await s.press("Continue");
		expect(s.texts()).toContain("Advanced protection is not available here.");
		expect(s.find("button:Continue")).toBeUndefined();
		await s.press("Close");
		expect(onClose).toHaveBeenCalledTimes(1);
	});

	it("says nothing of a recovery key on the way back when none was saved", async () => {
		const s = render();
		await toMethods(s);
		await s.press("Back");
		expect(s.title()).toBe("Set a new password");
		expect(s.texts().join(" ")).not.toContain("no longer counts");
	});

	it("keeps the person here with the failure words when the keys cannot be made", async () => {
		makeKeys.mockRejectedValue(new Error("not made"));
		const s = render();
		await s.press("Continue");
		s.type("New password", PASSWORD);
		s.type("Confirm new password", PASSWORD);
		await s.press("Continue");
		expect(s.title()).toBe("Set a new password");
		expect(s.texts()).toContain("Couldn't finish. Try again.");
		expect(s.disabled("Continue")).toBe(false);
	});
});

describe("EnableSheet, ways back in", () => {
	it("offers the recovery key now and the others with their reason", async () => {
		const s = render();
		await toMethods(s);
		expect(s.texts()).toEqual(
			expect.arrayContaining([
				"Recovery key",
				"Another device",
				"Trusted person",
			]),
		);
		expect(s.texts().filter((x) => x === "Not available yet")).toHaveLength(2);
		// Continue stays off until the key is saved and confirmed.
		expect(s.disabled("Continue")).toBe(true);
		expect(s.find("button:Create key")).toBeDefined();
	});
});

describe("EnableSheet, save the key", () => {
	it("shows the nine groups, copies the key and saves the file", async () => {
		const s = render();
		await toMethods(s);
		await s.press("Create key");
		expect(s.title()).toBe("Save your recovery key");
		for (const group of GROUPS) expect(s.texts()).toContain(group);
		expect(s.texts()).toContain("Group 9");

		await s.press("Copy");
		expect(mockCopy).toHaveBeenCalledWith(KEY);
		expect(mockSheetToast.show).toHaveBeenLastCalledWith({ message: "Copied" });

		mockSave.mockResolvedValue(true);
		await s.press("Save to Files");
		expect(mockSheetToast.show).toHaveBeenLastCalledWith({
			message: "Key saved",
		});
		// Nothing goes to the toast the sheet covers.
		expect(mockToast.show).not.toHaveBeenCalled();
		expect(mockSave).toHaveBeenCalledTimes(1);
		const [labels, file] = mockSave.mock.calls[0] as [
			Record<string, string>,
			{ keyText: string; account: string },
		];
		expect(file).toEqual({ keyText: KEY, account: "ana@example.com" });
		expect(labels).toEqual({
			title: "Retrospend recovery key",
			account: "Account",
			made: "Made",
			key: "Recovery key",
			keepSafe:
				"Without this key or your password, nobody can open your protected data, not even the server.",
		});
	});

	it.each([
		["no place was chosen", false],
		["nobody knows (iOS)", null],
	])("does not say the key is saved when %s", async (_, answer) => {
		const s = render();
		await toMethods(s);
		await s.press("Create key");
		mockSave.mockResolvedValue(answer);
		await s.press("Save to Files");
		expect(mockSheetToast.show).not.toHaveBeenCalled();
		expect(s.texts()).not.toContain("Couldn't finish. Try again.");
	});

	it.each([
		["Save to Files", () => mockSave.mockRejectedValue(new Error("full"))],
		["Copy", () => mockCopy.mockRejectedValue(new Error("no clipboard"))],
	] as const)("says so when %s fails", async (button, fails) => {
		const s = render();
		await toMethods(s);
		await s.press("Create key");
		fails();
		await s.press(button);
		expect(mockSheetToast.show).not.toHaveBeenCalled();
		expect(s.texts()).toContain("Couldn't finish. Try again.");
	});

	it("goes back to the ways without confirming", async () => {
		const s = render();
		await toMethods(s);
		await s.press("Create key");
		await s.press("Back");
		expect(s.title()).toBe("Add a way to get back in");
		expect(s.disabled("Continue")).toBe(true);
	});
});

describe("EnableSheet, confirm the key", () => {
	it("asks for two groups by number and refuses a wrong one", async () => {
		const s = render();
		await toConfirmKey(s);
		expect(s.title()).toBe("Confirm your key");
		expect(s.texts()).toContain("Type group 1 and group 2.");
		expect(s.disabled("Continue")).toBe(true);

		s.type("Group 1", GROUPS[0] as string);
		// The second group's neighbor, not the group.
		s.type("Group 2", GROUPS[2] as string);
		await s.press("Continue");
		expect(s.title()).toBe("Confirm your key");
		expect(s.texts()).toContain("Does not match");
		expect(
			(
				s.must("field:Group 2").props.accessibilityState as {
					invalid: boolean;
				}
			).invalid,
		).toBe(true);
		expect(
			(
				s.must("field:Group 1").props.accessibilityState as {
					invalid: boolean;
				}
			).invalid,
		).toBe(false);
	});

	it("reads a group the way the key is read, then marks the key done", async () => {
		const s = render();
		await toConfirmKey(s);
		// Lower case and a trailing space do not matter.
		s.type("Group 1", `${(GROUPS[0] as string).toLowerCase()} `);
		s.type("Group 2", GROUPS[1] as string);
		await s.press("Continue");
		expect(s.title()).toBe("Add a way to get back in");
		expect(s.texts()).toContain("Done");
		expect(s.find("button:Create key")).toBeUndefined();
		expect(s.disabled("Continue")).toBe(false);
	});

	it("draws two new groups after Back", async () => {
		const s = render();
		await toConfirmKey(s);
		expect(s.texts()).toContain("Type group 1 and group 2.");
		await s.press("Back");
		await s.press("I saved it");
		expect(s.texts()).not.toContain("Type group 1 and group 2.");
		expect(s.texts()).toContain("Type group 1 and group 3.");
	});
});

describe("P36: no key that was not confirmed", () => {
	it("nothing reaches the server before the person typed what they were shown, and a restart on the way leaves nothing", async () => {
		const s = render();
		await toConfirmKey(s);
		// The groups of another key.
		s.type("Group 1", GROUPS[2] as string);
		s.type("Group 2", GROUPS[3] as string);
		await s.press("Continue");
		expect(s.title()).toBe("Confirm your key");
		expect(s.find("button:Save")).toBeUndefined();
		s.setVisible(false);
		expect(drafts[0]?.wipe).toHaveBeenCalled();
		expect(saveKeys).not.toHaveBeenCalled();

		// The app starts again: a new key, shown and asked for from the beginning.
		const again = render();
		expect(again.title()).not.toBe("Confirm it's you");
		await toConfirmYou(again);
		expect(saveKeys).not.toHaveBeenCalled();
		again.type("Password", "old password");
		await again.press("Save");
		expect(saveKeys).toHaveBeenCalledTimes(1);
		expect(saveKeys.mock.calls[0]?.[0]).toBe(drafts[1]);
	});
});

describe("EnableSheet, confirm it is you", () => {
	it("asks for the password only, and sends it with an empty code", async () => {
		const s = render();
		await toConfirmYou(s);
		expect(s.title()).toBe("Confirm it's you");
		expect(s.texts()).toContain("Enter your old password, not the new one.");
		expect(s.find("field:Authentication code")).toBeUndefined();
		expect(s.disabled("Save")).toBe(true);
		s.type("Password", "old password");
		await s.press("Save");
		expect(saveKeys).toHaveBeenCalledWith(drafts[0], {
			password: "old password",
			code: null,
		});
	});

	it("also asks for the code when two-factor is on", async () => {
		const s = render({ twoFactor: true });
		await toConfirmYou(s);
		s.type("Password", "old password");
		expect(s.disabled("Save")).toBe(true);
		s.type("Authentication code", "123456");
		expect(s.disabled("Save")).toBe(false);
		await s.press("Save");
		expect(saveKeys).toHaveBeenCalledWith(drafts[0], {
			password: "old password",
			code: "123456",
		});
	});

	it("waits for the whole six digit code, not any code", async () => {
		const s = render({ twoFactor: true });
		await toConfirmYou(s);
		s.type("Password", "old password");
		for (const short of ["1", "12345"]) {
			s.type("Authentication code", short);
			expect(s.disabled("Save")).toBe(true);
			await s.press("Save");
		}
		expect(saveKeys).not.toHaveBeenCalled();
		s.type("Authentication code", "123456");
		expect(s.disabled("Save")).toBe(false);
	});

	it("shows the busy state and ignores a second press", async () => {
		let release: (r: unknown) => void = () => undefined;
		saveKeys.mockReturnValue(new Promise((r) => (release = r)));
		const s = render();
		await toConfirmYou(s);
		s.type("Password", "old password");
		await s.press("Save");
		expect(s.disabled("Saving")).toBe(true);
		await s.press("Saving");
		expect(saveKeys).toHaveBeenCalledTimes(1);
		await act(async () => release({ ok: true }));
		expect(s.title()).toBe("Password and key saved");
	});

	it.each([
		["wrongPassword", "Wrong password"],
		["wrongCode", "That code didn't work"],
		["tooMany", "Too many tries, wait a minute and try again."],
		["failed", "Couldn't finish. Try again."],
	] as const)(
		"keeps %s on the step and lets the person try again",
		async (reason, words) => {
			saveKeys.mockRejectedValue(new EnableFailure(reason));
			const s = render();
			await toConfirmYou(s);
			s.type("Password", "old password");
			await s.press("Save");
			expect(s.texts()).toContain(words);
			expect(s.title()).toBe("Confirm it's you");
			expect(s.disabled("Save")).toBe(false);
		},
	);

	const SAME =
		"That's your new password. Enter the old one. If they're the same, go back and choose another.";

	it("the new password typed for the old one keeps the step, the keys and the recovery key", async () => {
		saveKeys.mockRejectedValueOnce(new EnableFailure("samePassword"));
		const s = render({ twoFactor: true });
		await toConfirmYou(s);
		s.type("Password", PASSWORD);
		s.type("Authentication code", "123456");
		await s.press("Save");
		expect(s.title()).toBe("Confirm it's you");
		expect(s.texts()).toContain(SAME);
		expect(s.texts().join(" ")).not.toContain("no longer counts");
		expect(s.find("field:Password")?.props.value).toBe("");
		expect(drafts[0]?.wipe).not.toHaveBeenCalled();
		// The old one saves the very keys the person has the recovery key of.
		s.type("Password", "old password");
		await s.press("Save");
		expect(makeKeys).toHaveBeenCalledTimes(1);
		expect(saveKeys.mock.calls[1]?.[0]).toBe(drafts[0]);
		expect(s.title()).toBe("Password and key saved");
	});

	it("choosing another new password voids the recovery key, says so, and makes one of its own", async () => {
		saveKeys.mockRejectedValueOnce(new EnableFailure("samePassword"));
		const s = render();
		await toConfirmYou(s);
		s.type("Password", PASSWORD);
		await s.press("Save");
		await s.press("Back");
		expect(drafts[0]?.wipe).not.toHaveBeenCalled();
		await s.press("Back");
		expect(s.title()).toBe("Set a new password");
		expect(s.texts()).toContain("The recovery key you saved no longer counts.");
		expect(drafts[0]?.wipe).toHaveBeenCalledTimes(1);
		s.type("New password", "Correct horse 34");
		s.type("Confirm new password", "Correct horse 34");
		await s.press("Continue");
		expect(s.texts().join(" ")).not.toContain("no longer counts");
		expect(s.disabled("Continue")).toBe(true);
		await s.press("Create key");
		await s.press("I saved it");
		s.type("Group 1", GROUPS[0] as string);
		s.type("Group 2", GROUPS[1] as string);
		await s.press("Continue");
		await s.press("Continue");
		s.type("Password", PASSWORD);
		await s.press("Save");
		expect(saveKeys.mock.calls[1]?.[0]).toBe(drafts[1]);
		expect(s.title()).toBe("Password and key saved");
	});

	it("going back after an answer that never came says to keep the recovery key: it may be the one that counts", async () => {
		saveKeys.mockRejectedValueOnce(new EnableFailure("failed"));
		const s = render();
		await toConfirmYou(s);
		drafts[0]?.mayBeStored.mockReturnValue(true);
		s.type("Password", "old password");
		await s.press("Save");
		await s.press("Back");
		await s.press("Back");
		expect(s.title()).toBe("Set a new password");
		expect(s.texts()).toContain(
			"Keep the recovery key you saved, it may still count.",
		);
		expect(s.texts().join(" ")).not.toContain("no longer counts");
	});

	it("shows the notice, and no way to the web, for an account that has not moved; trying again clears it", async () => {
		saveKeys.mockRejectedValueOnce(new EnableFailure("notMoved"));
		const s = render();
		await toConfirmYou(s);
		s.type("Password", "old password");
		await s.press("Save");
		expect(s.texts()).toContain("Not ready for the app");
		expect(s.texts().join(" ")).toContain(
			"Don't enter your password on the web",
		);
		expect(s.texts()).not.toContain("Sign in once on the web, then try again.");
		saveKeys.mockRejectedValueOnce(new EnableFailure("serverTooOld"));
		await s.press("Save");
		expect(s.texts()).not.toContain("Not ready for the app");
		expect(s.texts()).toContain(
			"This server is too old for this app. Ask the person who runs it to update.",
		);
	});

	it("reads anything that is not an EnableFailure as a plain failure", async () => {
		saveKeys.mockRejectedValue(new Error("boom"));
		const s = render();
		await toConfirmYou(s);
		s.type("Password", "old password");
		await s.press("Save");
		expect(s.texts()).toContain("Couldn't finish. Try again.");
		expect(s.disabled("Save")).toBe(false);
	});

	it.each([
		["notOffered", "Advanced protection is not available here."],
		[
			"checkFailed",
			"Your new password is set, but your keys couldn't be checked.",
		],
		[
			"deviceRecordNotSaved",
			"Your new password is set, so sign in again on this device.",
		],
	] as const)(
		"ends on %s with the words and a way to close, not to retry",
		async (reason, words) => {
			saveKeys.mockRejectedValue(new EnableFailure(reason));
			const s = render();
			await toConfirmYou(s);
			s.type("Password", "old password");
			await s.press("Save");
			expect(s.texts()).toContain(words);
			expect(s.find("button:Save")).toBeUndefined();
			await s.press("Close");
			expect(onClose).toHaveBeenCalledTimes(1);
			expect(drafts[0]?.wipe).toHaveBeenCalledTimes(1);
		},
	);
});

describe("EnableSheet, the end", () => {
	async function toDone() {
		const s = render();
		await toConfirmYou(s);
		s.type("Password", "old password");
		await s.press("Save");
		return s;
	}

	it("says that protection is not on yet", async () => {
		const s = await toDone();
		expect(s.title()).toBe("Password and key saved");
		expect(s.texts()).toContain(
			"Protection isn't on yet. Turning it on locks your data outside projects and shared expenses.",
		);
		// Keys are set and protection stays off: nothing here says it is on.
		expect(s.texts().join(" ")).not.toMatch(/is on\b(?!\.)|turned on/i);
	});

	it("says Password and key saved once, closes and drops the draft on Done", async () => {
		const s = await toDone();
		expect(mockToast.show).not.toHaveBeenCalled();
		// Saving never wipes: the keys are wiped when the sheet closes.
		expect(drafts[0]?.wipe).not.toHaveBeenCalled();
		await s.press("Done");
		expect(mockToast.show).toHaveBeenCalledWith({
			message: "Password and key saved",
		});
		expect(onClose).toHaveBeenCalledTimes(1);
		expect(drafts[0]?.wipe).toHaveBeenCalledTimes(1);
	});
});

describe("EnableSheet, nothing stays in a closed sheet", () => {
	/** Types a password and presses Continue, which sends makeKeys. */
	async function sendKeys(s: Screen) {
		s.type("New password", PASSWORD);
		s.type("Confirm new password", PASSWORD);
		await s.press("Continue");
	}
	/** A makeKeys call the test settles by hand, in either order. */
	function slow() {
		let resolve: (d: unknown) => void = () => undefined;
		let reject: (e: unknown) => void = () => undefined;
		const promise = new Promise((res, rej) => {
			resolve = res;
			reject = rej;
		});
		makeKeys.mockReturnValueOnce(promise);
		return { resolve, reject };
	}
	const settle = (fn: () => void) => act(async () => fn());

	it("wipes the draft it holds when closed on the way", async () => {
		const s = render();
		await toMethods(s);
		await act(async () => {
			(s.must("sheet-close").props.onPress as () => void)();
		});
		expect(drafts).toHaveLength(1);
		expect(drafts[0]?.wipe).toHaveBeenCalledTimes(1);
		expect(onClose).toHaveBeenCalledTimes(1);
	});

	it("wipes the draft when the parent hides the sheet, once, and starts again clean", async () => {
		const s = render();
		await toMethods(s);
		await s.press("Create key");
		s.setVisible(false);
		expect(drafts[0]?.wipe).toHaveBeenCalledTimes(1);
		s.setVisible(true);
		expect(s.title()).toBe("Turn on Advanced protection");
		await s.press("Continue");
		expect(s.find("field:New password")?.props.value).toBe("");
		await s.press("Back");
		await s.press("Continue");
		// The old key text is gone: Back through the steps never shows it.
		expect(s.texts()).not.toContain(GROUPS[0]);
		expect(drafts[0]?.wipe).toHaveBeenCalledTimes(1);
	});

	it("wipes the old draft when a new one replaces it", async () => {
		const s = render();
		await toMethods(s);
		await s.press("Back");
		// Back already wiped the first; the second is made fresh.
		expect(drafts[0]?.wipe).toHaveBeenCalledTimes(1);
		await sendKeys(s);
		expect(drafts).toHaveLength(2);
		expect(drafts[1]?.wipe).not.toHaveBeenCalled();
	});

	it("a draft that arrives late wipes only itself, and the reopened sheet keeps its own", async () => {
		const old = slow();
		const s = render();
		await s.press("Continue");
		await sendKeys(s);
		s.setVisible(false);
		s.setVisible(true);
		await s.press("Continue");
		await sendKeys(s);
		expect(s.title()).toBe("Add a way to get back in");
		const lateDraft = draftOf();
		await settle(() => old.resolve(lateDraft));
		expect(lateDraft.wipe).toHaveBeenCalledTimes(1);
		// The reopened sheet's draft is untouched and is the one saved.
		expect(drafts[0]?.wipe).not.toHaveBeenCalled();
		expect(s.title()).toBe("Add a way to get back in");
		await s.press("Create key");
		await s.press("I saved it");
		s.type("Group 1", GROUPS[0] as string);
		s.type("Group 2", GROUPS[1] as string);
		await s.press("Continue");
		await s.press("Continue");
		s.type("Password", "old password");
		await s.press("Save");
		expect(saveKeys.mock.calls[0]?.[0]).toBe(drafts[0]);
	});

	it("a draft that arrives before the reopened sheet's own is wiped and the other stays current", async () => {
		const old = slow();
		const fresh = slow();
		const s = render();
		await s.press("Continue");
		await sendKeys(s);
		s.setVisible(false);
		s.setVisible(true);
		await s.press("Continue");
		await sendKeys(s);
		const lateDraft = draftOf();
		const freshDraft = draftOf();
		// The old job answers first this time, then the reopened sheet's.
		await settle(() => old.resolve(lateDraft));
		expect(lateDraft.wipe).toHaveBeenCalledTimes(1);
		await settle(() => fresh.resolve(freshDraft));
		expect(freshDraft.wipe).not.toHaveBeenCalled();
		expect(s.title()).toBe("Add a way to get back in");
		await s.press("Back");
		expect(freshDraft.wipe).toHaveBeenCalledTimes(1);
		expect(lateDraft.wipe).toHaveBeenCalledTimes(1);
	});

	it("drops a late failure of the keys after the sheet was reopened", async () => {
		const old = slow();
		const s = render();
		await s.press("Continue");
		await sendKeys(s);
		s.setVisible(false);
		s.setVisible(true);
		await s.press("Continue");
		expect(s.title()).toBe("Set a new password");
		await settle(() => old.reject(new Error("closed")));
		expect(s.texts()).not.toContain("Couldn't finish. Try again.");
		expect(s.title()).toBe("Set a new password");
	});

	it("does not leave the reopened sheet stuck busy from the closed job", async () => {
		const old = slow();
		const s = render();
		await s.press("Continue");
		await sendKeys(s);
		s.setVisible(false);
		s.setVisible(true);
		await s.press("Continue");
		await sendKeys(s);
		expect(makeKeys).toHaveBeenCalledTimes(2);
		expect(s.title()).toBe("Add a way to get back in");
		// The old one finishing must not clear a newer job's flag either.
		await settle(() => old.resolve(draftOf()));
		expect(s.title()).toBe("Add a way to get back in");
	});

	it("a late save leaves the newer draft and screen alone", async () => {
		let reject: (e: unknown) => void = () => undefined;
		saveKeys.mockReturnValueOnce(new Promise((_, r) => (reject = r)));
		const s = render();
		await toConfirmYou(s);
		s.type("Password", "old password");
		await s.press("Save");
		s.setVisible(false);
		const first = drafts[0];
		expect(first?.wipe).toHaveBeenCalledTimes(1);
		s.setVisible(true);
		// The reopened sheet makes its own keys and reaches the same step.
		await toConfirmYou(s);
		expect(s.title()).toBe("Confirm it's you");
		await settle(() => reject(new EnableFailure("wrongPassword")));
		// Not shown as this sheet's refusal, not moved, no draft wiped by it.
		expect(s.title()).toBe("Confirm it's you");
		expect(s.texts()).not.toContain("Couldn't finish. Try again.");
		expect(s.texts()).not.toContain("Wrong password");
		expect(drafts[1]?.wipe).not.toHaveBeenCalled();
		expect(first?.wipe).toHaveBeenCalledTimes(1);
	});

	it("drops a late save failure and a late copy after the sheet was reopened", async () => {
		let failSave: (e: unknown) => void = () => undefined;
		let doneCopy: () => void = () => undefined;
		const s = render();
		await toMethods(s);
		await s.press("Create key");
		mockSave.mockReturnValue(new Promise((_, r) => (failSave = r)));
		mockCopy.mockReturnValue(new Promise<void>((r) => (doneCopy = r)));
		await s.press("Save to Files");
		await s.press("Copy");
		s.setVisible(false);
		s.setVisible(true);
		await s.press("Continue");
		expect(s.title()).toBe("Set a new password");
		await settle(() => {
			failSave(new Error("closed"));
			doneCopy();
		});
		expect(s.texts()).not.toContain("Couldn't finish. Try again.");
		expect(mockToast.show).not.toHaveBeenCalled();
		expect(mockSheetToast.show).not.toHaveBeenCalled();
	});
});

describe("EnableSheet, the app switcher", () => {
	it("covers the app from the moment it opens, before any key is made", async () => {
		mockCover.mockClear();
		render();
		expect(mockCover).toHaveBeenCalledWith(expect.any(String), true);
	});
});

describe("EnableSheet, a running job is not cut off", () => {
	it("is locked and refuses a swipe down or back while the keys are made, then closes when it is done", async () => {
		let release: (r: unknown) => void = () => undefined;
		makeKeys.mockReturnValue(new Promise((r) => (release = r)));
		const s = render();
		const locked = () =>
			(
				s.find("sheet-close")?.props.accessibilityState as
					| { disabled: boolean }
					| undefined
			)?.disabled;
		await s.press("Continue");
		s.type("New password", PASSWORD);
		s.type("Confirm new password", PASSWORD);
		expect(locked()).toBe(false);
		await s.press("Continue");
		expect(locked()).toBe(true);
		// The sheet's onClose is what the platform calls for a swipe or back.
		await act(async () => {
			(s.must("sheet-close").props.onPress as () => void)();
		});
		expect(onClose).not.toHaveBeenCalled();
		await act(async () => release(draftOf()));
		expect(drafts[0]?.wipe).not.toHaveBeenCalled();
		expect(locked()).toBe(false);
		await act(async () => {
			(s.must("sheet-close").props.onPress as () => void)();
		});
		expect(onClose).toHaveBeenCalledTimes(1);
		expect(drafts[0]?.wipe).toHaveBeenCalledTimes(1);
	});
});

it("says first what a server without email means for a forgotten password, and nothing otherwise", () => {
	const line =
		"This server sends no email, so a forgotten password can't be recovered, even with your recovery key.";
	expect(render({ noEmail: true }).texts()).toContain(line);
	expect(render().texts()).not.toContain(line);
});
