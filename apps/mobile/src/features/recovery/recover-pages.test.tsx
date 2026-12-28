import { KeyFlowError, type RecoveryHandle } from "@retrospend/crypto/client";
import vectors from "@retrospend/crypto/vectors/keys.vectors.json";
import { useState } from "react";
import {
	act,
	disabled,
	flush,
	mount,
	pressAsync,
	type Tree,
	type as typeInto,
	words,
} from "../../../test/harness";
import { RecoverPages, type RecoverPagesProps } from "./RecoverPages";
import { focusAfterKey, focusAfterTyping } from "./RecoverSteps";

// Use your recovery key and Choose a new password on the phone: the nine groups,
// a paste, the proof before a password is asked for, and that what the proof
// opened is wiped on every way out. The pages only call back; the proof and
// the commit are the shared core's (packages/crypto/test).
jest.mock("@/protection/app-cover", () => ({
	holdCover: (...given: unknown[]) => {
		mockCover(...given);
		return () => undefined;
	},
	quietKeyboard: () => undefined,
	behindAnother: (open: () => Promise<unknown>) => open(),
}));
const mockCover = jest.fn();
jest.mock("@retrospend/api-contract", () =>
	jest.requireActual(
		"../../../../../packages/api-contract/src/account/password-rules",
	),
);
let mockHeader: { title: string; headerLargeTitle?: boolean };
jest.mock("expo-router", () => ({
	Stack: {
		Screen: ({ options }: { options: typeof mockHeader }) => {
			mockHeader = options;
			return null;
		},
	},
}));
let mockHeld = false;
jest.mock("expo-router/react-navigation", () => ({
	usePreventRemove: (hold: boolean) => {
		mockHeld = hold;
	},
}));
jest.mock("@/ui/Button", () => require("../../../test/native").buttonMock);
jest.mock("@/ui/Glyph", () => ({ Glyph: () => null }));

const KEY = vectors.recoveryKeys[2]?.text ?? "";
const GROUPS = KEY.split("-");
const PASSWORD = "Battery staple 2";

const begin = jest.fn();
const finish = jest.fn();
const onBack = jest.fn();
const onDone = jest.fn();
const handles: { wipe: jest.Mock }[] = [];
const handleOf = () => {
	const handle = { wipe: jest.fn() };
	handles.push(handle);
	return handle as unknown as RecoveryHandle;
};

// The pages inside a screen that can go away under them.
let setVisible: (visible: boolean) => void = () => undefined;
function Host(over: Partial<RecoverPagesProps>) {
	const [visible, set] = useState(true);
	setVisible = set;
	return visible ? (
		<RecoverPages
			begin={begin}
			finish={finish}
			onBack={onBack}
			onDone={onDone}
			{...over}
		/>
	) : null;
}
const show = (over: Partial<RecoverPagesProps> = {}) =>
	mount(<Host {...over} />);
const leaveScreen = () => act(async () => setVisible(false));
const ENTER = "Enter the 9 groups, or paste the whole key.";
const NEW_PASSWORD =
	"Your recovery key opened your data. Choose a new password.";

const group = (tree: Tree, n: number) =>
	tree.root.findAll(
		(node) =>
			node.props.accessibilityLabel === `Group ${n}` &&
			typeof node.props.onChangeText === "function",
	)[0];
const valueIn = (tree: Tree, n: number) => group(tree, n)?.props.value;
const typeGroup = (tree: Tree, n: number, text: string) =>
	typeInto(tree, `Group ${n}`, text);
const fillAll = (tree: Tree) => {
	for (let i = 0; i < 9; i++) typeGroup(tree, i + 1, GROUPS[i] ?? "");
};
const toPassword = async (tree: Tree) => {
	fillAll(tree);
	await pressAsync(tree, "Continue");
};
const fillPasswords = (tree: Tree, a = PASSWORD, b = PASSWORD) => {
	typeInto(tree, "New password", a);
	typeInto(tree, "New password again", b);
};

beforeEach(() => {
	for (const fn of [begin, finish, onBack, onDone]) fn.mockReset();
	handles.length = 0;
	begin.mockImplementation(async () => handleOf());
	finish.mockResolvedValue("set");
});

describe("Recovery, the key", () => {
	it("keeps Continue off until all nine groups are full, then proves the key as one text", async () => {
		const tree = await show();
		expect(words(tree)).toContain(ENTER);
		expect(disabled(tree, "Continue")).toBe(true);
		for (let i = 0; i < 8; i++) typeGroup(tree, i + 1, GROUPS[i] ?? "");
		expect(disabled(tree, "Continue")).toBe(true);
		typeGroup(tree, 9, GROUPS[8] ?? "");
		expect(disabled(tree, "Continue")).toBe(false);
		await pressAsync(tree, "Continue");
		expect(begin).toHaveBeenCalledWith(KEY);
	});

	it("fills all nine groups from a whole key pasted into any one of them, whatever the case and separators", async () => {
		const tree = await show();
		typeGroup(tree, 5, KEY.toLowerCase());
		for (let i = 0; i < 9; i++) expect(valueIn(tree, i + 1)).toBe(GROUPS[i]);
		expect(disabled(tree, "Continue")).toBe(false);
		// Spaces instead of hyphens, and the look-alikes read as the key reads them.
		const again = await show();
		typeGroup(again, 2, KEY.replaceAll("-", " "));
		for (let i = 0; i < 9; i++) expect(valueIn(again, i + 1)).toBe(GROUPS[i]);
	});

	it("fills from the group a partial paste lands in, and does not call one typed character a paste", async () => {
		const tree = await show();
		typeGroup(tree, 3, "AAAAAABBBBBB");
		expect(valueIn(tree, 3)).toBe("AAAAAA");
		expect(valueIn(tree, 4)).toBe("BBBBBB");
		expect(valueIn(tree, 2)).toBe("");
		// A seventh character typed into a full group is cut, not spilled over.
		typeGroup(tree, 3, "AAAAAAC");
		expect(valueIn(tree, 3)).toBe("AAAAAA");
		expect(valueIn(tree, 4)).toBe("BBBBBB");
	});

	it("says a typo and a wrong key under the groups and lets the person type again", async () => {
		const tree = await show();
		fillAll(tree);
		begin.mockRejectedValueOnce(new KeyFlowError("typo"));
		await pressAsync(tree, "Continue");
		expect(words(tree)).toContain("Check the key for a typo.");
		begin.mockRejectedValueOnce(new KeyFlowError("wrongRecoveryKey"));
		await pressAsync(tree, "Continue");
		expect(words(tree)).toContain(
			"This isn't your current key. Look for the file with the newest date.",
		);
		expect(handles).toHaveLength(0);
		expect(disabled(tree, "Continue")).toBe(false);
		// Typing a group clears the line.
		typeGroup(tree, 1, "ZZZZZZ");
		expect(words(tree)).not.toContain(
			"This isn't your current key. Look for the file with the newest date.",
		);
	});

	it("asks for the new password only after the key was proven", async () => {
		const tree = await show();
		expect(
			tree.root.findAll((n) => n.props.accessibilityLabel === "New password"),
		).toHaveLength(0);
		await toPassword(tree);
		expect(words(tree)).toContain(NEW_PASSWORD);
		// On the page, where it wraps: the system's large title is one line.
		const [title] = tree.root.findAll(
			(n) => n.props.accessibilityRole === "header",
		);
		expect(title?.props.children).toBe("Choose a new password");
		expect(title?.props.numberOfLines).toBeUndefined();
		expect(mockHeader).toEqual({ title: "", headerLargeTitle: false });
		expect(begin).toHaveBeenCalledTimes(1);
		expect(finish).not.toHaveBeenCalled();
	});
});

describe("Recovery, the new password", () => {
	it("waits for the rules and two matching entries, then sets it with the handle begin made", async () => {
		const tree = await show();
		await toPassword(tree);
		expect(disabled(tree, "Save and sign in")).toBe(true);
		fillPasswords(tree, "Abcdefghij123", "Abcdefghij123");
		expect(disabled(tree, "Save and sign in")).toBe(true);
		fillPasswords(tree, PASSWORD, "Battery staple 3");
		expect(disabled(tree, "Save and sign in")).toBe(true);
		fillPasswords(tree);
		expect(disabled(tree, "Save and sign in")).toBe(false);
		await pressAsync(tree, "Save and sign in");
		expect(finish).toHaveBeenCalledWith(handles[0], { password: PASSWORD });
		expect(onDone).toHaveBeenCalledWith("set", PASSWORD);
	});

	it("passes a spent link on, so the person is told to sign in", async () => {
		finish.mockResolvedValue("linkSpent");
		const tree = await show();
		await toPassword(tree);
		fillPasswords(tree);
		await pressAsync(tree, "Save and sign in");
		expect(onDone).toHaveBeenCalledWith("linkSpent", PASSWORD);
	});

	it("shows the working label while Argon2id runs, and presses nothing twice", async () => {
		let release: (v: string) => void = () => undefined;
		finish.mockReturnValue(new Promise((r) => (release = r)));
		const tree = await show();
		await toPassword(tree);
		fillPasswords(tree);
		await pressAsync(tree, "Save and sign in");
		expect(disabled(tree, "Setting your password")).toBe(true);
		expect(finish).toHaveBeenCalledTimes(1);
		await act(async () => release("set"));
		expect(onDone).toHaveBeenCalledTimes(1);
	});

	it("goes back to the key with the password gone when the proof no longer stands", async () => {
		const tree = await show();
		await toPassword(tree);
		fillPasswords(tree);
		finish.mockRejectedValueOnce(new KeyFlowError("conflict"));
		await pressAsync(tree, "Save and sign in");
		expect(words(tree)).toContain("Your keys changed. Start again.");
		expect(words(tree)).toContain(ENTER);
		// What the proof opened is wiped, and no password is left in the sheet.
		expect(handles[0]?.wipe).toHaveBeenCalledTimes(1);
		expect(
			tree.root.findAll((n) => n.props.accessibilityLabel === "New password"),
		).toHaveLength(0);
	});

	it("locks both password fields once a commit may have gone through, and the retry sends through the same handle", async () => {
		const tree = await show();
		await toPassword(tree);
		fillPasswords(tree);
		finish.mockRejectedValueOnce(new KeyFlowError("unconfirmed"));
		await pressAsync(tree, "Save and sign in");
		expect(words(tree)).toContain("We couldn't confirm it. Try again.");
		// The wait is over: the next press sends the same request.
		for (const label of ["New password", "New password again"])
			expect(group2(tree, label)?.props.editable).toBe(false);
		await pressAsync(tree, "Save and sign in");
		expect(finish).toHaveBeenCalledTimes(2);
		expect(finish.mock.calls[1]?.[0]).toBe(handles[0]);
	});

	it("keeps the password editable after a refusal that sent nothing", async () => {
		const tree = await show();
		await toPassword(tree);
		fillPasswords(tree);
		finish.mockRejectedValueOnce(new KeyFlowError("rateLimited"));
		await pressAsync(tree, "Save and sign in");
		expect(words(tree)).toContain(
			"Too many tries, wait a minute and try again.",
		);
		expect(group2(tree, "New password")?.props.editable).not.toBe(false);
	});

	it("ends on its words with only the way back when the link is gone", async () => {
		const tree = await show();
		await toPassword(tree);
		fillPasswords(tree);
		finish.mockRejectedValueOnce(new KeyFlowError("tokenExpired"));
		await pressAsync(tree, "Save and sign in");
		expect(words(tree)).toContain("This link has expired or was already used.");
		expect(
			tree.root.findAll(
				(n) => n.props.accessibilityLabel === "Save and sign in",
			),
		).toHaveLength(0);
		expect(handles[0]?.wipe).toHaveBeenCalledTimes(1);
		await pressAsync(tree, "Back");
		expect(words(tree)).toContain(ENTER);
	});
});

const group2 = (tree: Tree, label: string) =>
	tree.root.findAll(
		(n) =>
			n.props.accessibilityLabel === label &&
			typeof n.props.onChangeText === "function",
	)[0];

describe("Recovery, every way out wipes what the proof opened", () => {
	it("Back from the password wipes the handle and what was typed, and leads to the key; from there it leaves", async () => {
		const tree = await show();
		await toPassword(tree);
		fillPasswords(tree);
		await pressAsync(tree, "Back");
		expect(handles[0]?.wipe).toHaveBeenCalledTimes(1);
		expect(onBack).not.toHaveBeenCalled();
		await flush();
		expect(words(tree)).toContain(ENTER);
		expect(valueIn(tree, 1)).toBe("");
		await pressAsync(tree, "Back");
		expect(onBack).toHaveBeenCalledTimes(1);
	});

	it("unmounting wipes the handle", async () => {
		const tree = await show();
		await toPassword(tree);
		act(() => tree.unmount());
		expect(handles[0]?.wipe).toHaveBeenCalledTimes(1);
	});

	it("a proof that arrives after the screen is gone is wiped and never shown", async () => {
		let release: (h: RecoveryHandle) => void = () => undefined;
		begin.mockReturnValue(new Promise((r) => (release = r)));
		const tree = await show();
		fillAll(tree);
		await pressAsync(tree, "Continue");
		await leaveScreen();
		await act(async () => setVisible(true));
		const late = handleOf();
		await act(async () => release(late));
		expect(late.wipe).toHaveBeenCalledTimes(1);
		// The pages opened again are at the first one: the late proof did not move them on.
		expect(words(tree)).toContain(ENTER);
	});

	it("a commit that finished after the screen is gone still tells the caller the password is set", async () => {
		let release: (v: "set") => void = () => undefined;
		finish.mockReturnValue(new Promise((r) => (release = r)));
		const tree = await show();
		await toPassword(tree);
		fillPasswords(tree);
		await pressAsync(tree, "Save and sign in");
		await leaveScreen();
		await act(async () => release("set"));
		expect(onDone).toHaveBeenCalledWith("set", PASSWORD);
	});
});

describe("Recovery, a running job is not cut off", () => {
	it("offers no way back while the key is proven or the commit runs", async () => {
		begin.mockReturnValueOnce(new Promise(() => {}));
		const first = await show();
		fillAll(first);
		await pressAsync(first, "Continue");
		expect(disabled(first, "Back")).toBe(true);
		// Nor in the header, by a swipe or with Android's Back.
		expect(mockHeld).toBe(true);

		finish.mockReturnValue(new Promise(() => {}));
		const tree = await show();
		await toPassword(tree);
		fillPasswords(tree);
		expect(mockHeld).toBe(false);
		await pressAsync(tree, "Save and sign in");
		expect(disabled(tree, "Back")).toBe(true);
		expect(mockHeld).toBe(true);
		expect(handles[0]?.wipe).not.toHaveBeenCalled();
	});

	it("a commit that is refused after the screen is gone is dropped: nothing is reported as set", async () => {
		let fail: (e: unknown) => void = () => undefined;
		finish.mockReturnValue(new Promise((_, reject) => (fail = reject)));
		const tree = await show();
		await toPassword(tree);
		fillPasswords(tree);
		await pressAsync(tree, "Save and sign in");
		await leaveScreen();
		await act(async () => fail(new KeyFlowError("rateLimited")));
		expect(onDone).not.toHaveBeenCalled();
	});
});

describe("Recovery, the app switcher", () => {
	it("covers the app from the moment it opens", async () => {
		mockCover.mockClear();
		await show();
		expect(mockCover).toHaveBeenCalledWith(expect.any(String), true);
	});
});

describe("Recovery, the groups", () => {
	it("says Next on every group but the last, which says Done", async () => {
		const tree = await show();
		const fields = tree.root.findAll(
			(n) =>
				typeof n.type === "string" &&
				typeof n.props.onChangeText === "function" &&
				typeof n.props.accessibilityLabel === "string" &&
				n.props.accessibilityLabel.startsWith("Group "),
		);
		expect(fields).toHaveLength(9);
		for (const field of fields.slice(0, 8))
			expect(field.props.returnKeyType).toBe("next");
		expect(fields[8]?.props.returnKeyType).toBe("done");
	});

	it("moves to the next group once one is full, and not before, and not past the ninth", () => {
		expect(focusAfterTyping(0, "ABCDE")).toBeNull();
		expect(focusAfterTyping(0, "ABCDEF")).toBe(1);
		expect(focusAfterTyping(4, "abcdef")).toBe(5);
		expect(focusAfterTyping(8, "ABCDEF")).toBeNull();
	});

	it("steps back on Backspace in an empty group only", () => {
		expect(focusAfterKey(3, "Backspace", "")).toBe(2);
		expect(focusAfterKey(3, "Backspace", "A")).toBeNull();
		expect(focusAfterKey(3, "a", "")).toBeNull();
		expect(focusAfterKey(0, "Backspace", "")).toBeNull();
	});
});
