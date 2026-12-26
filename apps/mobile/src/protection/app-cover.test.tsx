import "../../test/harness";
import { AppState, Platform, View } from "react-native";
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
jest.mock("../../modules/app-cover", () => ({
	AppCover: {
		set: (...given: unknown[]) => mockSet(...given),
		veil: async (color: number) => {
			mockSet("paint", typeof color);
			await mockDrawn;
		},
		unveil: () => mockSet("bare"),
	},
}));
beforeEach(() => {
	jest.useFakeTimers();
	mockSet.mockClear();
	mockDrawn = Promise.resolve();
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
	const listeners = new Set<(state: string) => void>();
	const goes = (state: string) => {
		Object.assign(AppState, { currentState: state });
		for (const listener of [...listeners]) listener(state);
	};
	const os = Platform.OS;
	beforeEach(() => {
		listeners.clear();
		Object.assign(AppState, { currentState: "active" });
		jest.spyOn(AppState, "addEventListener").mockImplementation(((
			_: string,
			listener: (state: string) => void,
		) => {
			listeners.add(listener);
			return { remove: () => listeners.delete(listener) };
		}) as never);
		Platform.OS = "android";
	});
	afterEach(() => {
		Platform.OS = os;
		jest.restoreAllMocks();
	});

	it("starts once the app is painted over, and that comes off when the app is back in front", async () => {
		const account = holdCover("white", false);
		let draw = () => {};
		mockDrawn = new Promise((done) => {
			draw = done;
		});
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
		draw();
		expect(await answer).toBe("shared");
		expect(mockSet.mock.calls).toEqual([...before, ["starts"]]);
		// The call answered as it started the other activity, which comes up now.
		goes("background");
		await jest.advanceTimersByTimeAsync(60_000);
		expect(mockSet).toHaveBeenCalledTimes(4);
		goes("active");
		await jest.advanceTimersByTimeAsync(0);
		expect(mockSet.mock.calls.slice(4)).toEqual([["bare"], ["white", false]]);
		account();
	});

	it("comes off a second after an answer when nothing ever came on top", async () => {
		const account = holdCover("white", false);
		await behindAnother(async () => undefined);
		await jest.advanceTimersByTimeAsync(999);
		expect(mockSet).not.toHaveBeenCalledWith("bare");
		await jest.advanceTimersByTimeAsync(1);
		expect(mockSet).toHaveBeenCalledWith("bare");
		account();
	});

	it("comes off at once when it could not be opened", async () => {
		const account = holdCover("white", false);
		await expect(
			behindAnother(() => Promise.reject(new Error("none"))),
		).rejects.toThrow("none");
		expect(mockSet.mock.calls.slice(-2)).toEqual([["bare"], ["white", false]]);
		account();
	});

	it("starts nothing when the app could not be painted over", async () => {
		const account = holdCover("white", false);
		mockDrawn = Promise.reject(new Error("no frame"));
		const open = jest.fn(async () => undefined);
		await expect(behindAnother(open)).rejects.toThrow("no frame");
		expect(open).not.toHaveBeenCalled();
		expect(mockSet.mock.calls.slice(-2)).toEqual([["bare"], ["white", false]]);
		account();
	});

	it("one that ends takes nothing from the next, which started right after it", async () => {
		const account = holdCover("white", false);
		await behindAnother(async () => undefined);
		let close = () => {};
		const second = behindAnother(
			() =>
				new Promise<void>((done) => {
					close = done;
				}),
		);
		await jest.advanceTimersByTimeAsync(LINGER_MS * 5);
		expect(mockSet).not.toHaveBeenCalledWith("bare");
		close();
		await second;
		await jest.advanceTimersByTimeAsync(1000);
		expect(mockSet).toHaveBeenCalledWith("bare");
		account();
	});

	it("changes nothing for an app that is not covered, nor on iOS", async () => {
		await behindAnother(async () => undefined);
		expect(mockSet).not.toHaveBeenCalled();
		Platform.OS = "ios";
		const account = holdCover("white", false);
		await behindAnother(async () => undefined);
		expect(mockSet).toHaveBeenCalledTimes(1);
		account();
	});
});
