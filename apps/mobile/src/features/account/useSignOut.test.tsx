import { act, renderHook, world } from "../../../test/harness";
import { useSignOut } from "./useSignOut";

type Button = { text?: string; style?: string; onPress?: () => void };
const mockAlert = jest.fn((_title: string, _text: string, _b: Button[]) => {});
jest.mock("@/ui/alert", () => ({
	showAlert: (title: string, text: string, buttons: Button[]) =>
		mockAlert(title, text, buttons),
}));

let mockKnown: "protected" | "unprotected" | "unknown" | null = "unprotected";
jest.mock("@/protection/useProtected", () => ({
	useProtected: () => mockKnown === "protected",
	useMayBeProtected: () => mockKnown !== "unprotected",
}));
jest.mock("@/lib/secure-store", () => ({ secureStore: {} }));

beforeEach(() => {
	mockAlert.mockClear();
	mockKnown = "unprotected";
});

async function ask(unsynced: number | null, lastCopy = false) {
	world.unsynced = unsynced;
	const { result } = await renderHook(() => useSignOut(undefined, lastCopy));
	await act(async () => result.current());
	const [, text, buttons] = mockAlert.mock.calls[0] ?? [];
	const confirm = buttons?.find((b) => b.style === "destructive");
	return {
		text,
		verb: confirm?.text,
		confirm: () => act(async () => confirm?.onPress?.()),
	};
}

it("signs out at once with nothing waiting", async () => {
	await ask(0);
	expect(mockAlert).not.toHaveBeenCalled();
	expect(world.signOut).toHaveBeenCalledWith({ discardUnsynced: 0 });
});

it("a count drops the changes on confirm", async () => {
	const { text, confirm } = await ask(2);
	expect(text).toContain("2 changes");
	await confirm();
	expect(world.signOut).toHaveBeenCalledWith({ discardUnsynced: 2 });
});

it("says this account's changes may go when they cannot be counted, and only the confirm signs out", async () => {
	const { text, confirm } = await ask(null);
	expect(text).toBe("Your unsent changes on this phone may be lost.");
	expect(world.signOut).not.toHaveBeenCalled();
	await confirm();
	expect(world.signOut).toHaveBeenCalledWith({
		discardUnsynced: Number.POSITIVE_INFINITY,
	});
});

it("says so when something of the account is still on the phone", async () => {
	world.signOut.mockResolvedValue("left");
	await ask(0);
	expect(mockAlert.mock.calls[0]?.[1]).toBe(
		"Some of your data is still on this phone.",
	);
});

it("a change that came after the count is asked about, and Change server waits for the answer", async () => {
	const after = jest.fn();
	world.unsynced = 0;
	world.signOut.mockImplementationOnce(async () => {
		world.unsynced = 1;
		return "unsent";
	});
	const { result } = await renderHook(() => useSignOut(after));
	await act(async () => result.current());
	expect(after).not.toHaveBeenCalled();
	const [, text, buttons] = mockAlert.mock.calls[0] ?? [];
	expect(text).toContain("1 change");
	await act(async () =>
		buttons?.find((b) => b.style === "destructive")?.onPress?.(),
	);
	expect(world.signOut).toHaveBeenLastCalledWith({ discardUnsynced: 1 });
	expect(after).toHaveBeenCalledTimes(1);
});

describe("a phone that may hold the only copy", () => {
	const ONLY =
		"This phone may hold the only copy of your entries. Signing out deletes it.";

	it("always asks, also with nothing waiting, and only the confirm signs out", async () => {
		const { text, verb, confirm } = await ask(0, true);
		expect(text).toBe(ONLY);
		// Nothing waits, so nothing is said to be discarded.
		expect(verb).toBe("Sign out");
		expect(world.signOut).not.toHaveBeenCalled();
		await confirm();
		expect(world.signOut).toHaveBeenCalledWith({ discardUnsynced: 0 });
	});

	it("says what is waiting as well", async () => {
		expect((await ask(2, true)).text).toBe(
			`${ONLY} 2 changes aren't synced yet. Signing out discards them.`,
		);
	});
});

describe("a protected account", () => {
	const PASSWORD = "To get back in you need your password.";
	const EITHER = "To get back in you need your password or your recovery key.";
	const sends = (sendsEmail?: boolean) => {
		world.api = {
			platform: { serverInfo: async () => ({ features: { sendsEmail } }) },
		} as never;
	};
	beforeEach(() => {
		mockKnown = "protected";
	});

	it("is always asked, with nothing waiting too, and only the confirm signs out", async () => {
		sends(true);
		const { text, verb, confirm } = await ask(0);
		expect(mockAlert.mock.calls[0]?.[0]).toBe("Sign out?");
		expect(text).toBe(EITHER);
		expect(verb).toBe("Sign out");
		expect(world.signOut).not.toHaveBeenCalled();
		await confirm();
		expect(world.signOut).toHaveBeenCalledWith({ discardUnsynced: 0 });
	});

	it.each([
		["sends none", false],
		["did not say", undefined],
	])(
		"is told of the key only where email comes: a server that %s",
		async (_, says) => {
			sends(says);
			expect((await ask(0)).text).toBe(PASSWORD);
		},
	);

	it.each(["unknown", null] as const)(
		"is asked while nobody can say (%s), and told of the password alone",
		async (known) => {
			mockKnown = known;
			sends(true);
			const { text } = await ask(0);
			expect(text).toBe(PASSWORD);
			expect(world.signOut).not.toHaveBeenCalled();
		},
	);

	it("is asked once, with what is waiting in the same question", async () => {
		sends(true);
		expect((await ask(2)).text).toBe(
			`2 changes aren't synced yet. Signing out discards them. ${EITHER}`,
		);
		expect(mockAlert).toHaveBeenCalledTimes(1);
	});
});
