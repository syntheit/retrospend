import "../../test/harness";
import { Platform, View } from "react-native";
import { RecoveryKeyGrid } from "@/features/settings/protection/RecoveryKeyGrid";
import { TextField } from "@/ui/TextField";
import { act, mount } from "../../test/harness";
import { behindAnother, holdCover } from "./app-cover";
import { LINGER_MS } from "./useSecretCover";

// Who holds the native cover, and until when. What the two platforms do with it
// is only seen on a phone.

const mockSet = jest.fn();
/** When the paint is on screen. */
let mockDrawn: Promise<void> = Promise.resolve();
/** When the native side took it off: the person is back. */
let mockBack: Promise<void> = Promise.resolve();
jest.mock("../../modules/app-cover", () => ({
	AppCover: {
		set: (...given: unknown[]) => mockSet(...given),
		veil: async (color: number) => {
			mockSet("paint", typeof color);
			await mockDrawn;
		},
		unveil: async (failed: boolean) => {
			mockSet("over", failed);
			await mockBack;
		},
	},
}));
beforeEach(() => {
	jest.useFakeTimers();
	mockSet.mockClear();
	mockDrawn = Promise.resolve();
	mockBack = Promise.resolve();
});
afterEach(() => {
	jest.advanceTimersByTime(LINGER_MS);
	jest.useRealTimers();
});

it("one sheet that closes takes the cover from no other and not from a protected account", () => {
	const account = holdCover("white", false);
	const first = holdCover("white", true);
	const second = holdCover("white", true);
	expect(mockSet.mock.calls).toEqual([
		["white", false],
		["white", true],
	]);
	first();
	first();
	expect(mockSet).toHaveBeenCalledTimes(2);
	second();
	expect(mockSet).toHaveBeenLastCalledWith("white", false);
	account();
	expect(mockSet).toHaveBeenLastCalledWith(null, false);
});

it("an account whose protection ends leaves the cover to the secret on screen", () => {
	const account = holdCover("white", false);
	const secret = holdCover("white", true);
	account();
	expect(mockSet).toHaveBeenLastCalledWith("white", true);
	secret();
	expect(mockSet).toHaveBeenLastCalledWith(null, false);
});

const field = (more: object) => (
	<TextField label="A" onChangeText={() => undefined} value="" {...more} />
);
it.each([
	["a password", () => field({ secure: true })],
	["a group of the key", () => field({ secret: true })],
	[
		"the key",
		() => (
			<RecoveryKeyGrid keyText="000000-000000-000000-000000-000000-000000-000000-000000-00011C" />
		),
	],
])(
	"%s covers the app as it appears, and until a closing sheet is gone",
	async (_, Shown) => {
		const tree = await mount(<Shown />);
		expect(mockSet.mock.calls).toEqual([[expect.any(String), true]]);
		act(() => tree.unmount());
		jest.advanceTimersByTime(LINGER_MS - 1);
		expect(mockSet).toHaveBeenCalledTimes(1);
		jest.advanceTimersByTime(1);
		expect(mockSet).toHaveBeenLastCalledWith(null, false);
	},
);

it("any other field, and an account without protection, never touch it", async () => {
	await mount(<View>{field({})}</View>);
	expect(mockSet).not.toHaveBeenCalled();
});

describe("something of the system's over the app", () => {
	let os: { restore(): void };
	beforeEach(() => {
		os = jest.replaceProperty(Platform, "OS", "android");
	});
	afterEach(() => os.restore());
	const settle = () => jest.advanceTimersByTimeAsync(0);
	const later = () => {
		let done = () => {};
		const promise = new Promise<void>((resolve) => {
			done = resolve;
		});
		return { promise, done: () => done() };
	};

	it("starts once the app is painted over, and the windows stay marked until the paint is off", async () => {
		const account = holdCover("white", false);
		const [drawn, back] = [later(), later()];
		[mockDrawn, mockBack] = [drawn.promise, back.promise];
		const answer = behindAnother(async () => {
			mockSet("starts");
			return "shared";
		});
		await jest.advanceTimersByTimeAsync(5000);
		const before = [
			["white", false],
			["white", true],
			["paint", "number"],
		];
		// Not a moment before it is drawn.
		expect(mockSet.mock.calls).toEqual(before);
		drawn.done();
		expect(await answer).toBe("shared");
		// The answer does not wait for the return, and the mark does.
		await jest.advanceTimersByTimeAsync(60_000);
		expect(mockSet.mock.calls.slice(3)).toEqual([["starts"], ["over", false]]);
		back.done();
		await settle();
		expect(mockSet).toHaveBeenLastCalledWith("white", false);
		account();
	});

	it("says so when it could not be opened", async () => {
		const account = holdCover("white", false);
		await expect(
			behindAnother(() => Promise.reject(new Error("none"))),
		).rejects.toThrow("none");
		await settle();
		expect(mockSet.mock.calls.slice(-2)).toEqual([
			["over", true],
			["white", false],
		]);
		account();
	});

	it("starts nothing when the app could not be painted over", async () => {
		const account = holdCover("white", false);
		mockDrawn = Promise.reject(new Error("no frame"));
		const open = jest.fn(async () => undefined);
		await expect(behindAnother(open)).rejects.toThrow("no frame");
		await settle();
		expect(open).not.toHaveBeenCalled();
		expect(mockSet).toHaveBeenLastCalledWith("white", false);
		account();
	});

	it("one that ends says nothing for the next, which started before that", async () => {
		const account = holdCover("white", false);
		const [first, second] = [later(), later()];
		const calls = [
			behindAnother(() => first.promise),
			behindAnother(() => second.promise),
		];
		await settle();
		first.done();
		await calls[0];
		await settle();
		expect(mockSet).not.toHaveBeenCalledWith("over", false);
		expect(mockSet).not.toHaveBeenLastCalledWith("white", false);
		second.done();
		await calls[1];
		await settle();
		expect(mockSet).toHaveBeenCalledWith("over", false);
		expect(mockSet).toHaveBeenLastCalledWith("white", false);
		account();
	});

	it("a native side that fails leaves no mark behind", async () => {
		const account = holdCover("white", false);
		mockBack = Promise.reject(new Error("gone"));
		await behindAnother(async () => undefined);
		await settle();
		expect(mockSet).toHaveBeenLastCalledWith("white", false);
		account();
	});

	it("changes nothing for an app that is not covered, nor on iOS", async () => {
		await behindAnother(async () => undefined);
		expect(mockSet).not.toHaveBeenCalled();
		os.restore();
		os = jest.replaceProperty(Platform, "OS", "ios");
		const account = holdCover("white", false);
		await behindAnother(async () => undefined);
		expect(mockSet).toHaveBeenCalledTimes(1);
		account();
	});
});
