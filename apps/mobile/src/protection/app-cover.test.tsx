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
/** When the paint is on. */
let mockDrawn: Promise<void> = Promise.resolve();
jest.mock("../../modules/app-cover", () => ({
	AppCover: {
		set: (...given: unknown[]) => mockSet(...given),
		veil: async (color: number) => {
			mockSet("paint", typeof color);
			await mockDrawn;
		},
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

it("a protected account that comes in behind a secret on screen does not slow its cover", () => {
	const secret = holdCover("white", true);
	const account = holdCover("white", false);
	expect(mockSet).toHaveBeenLastCalledWith("white", true);
	secret();
	account();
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
	let account = () => {};
	beforeEach(() => {
		os = jest.replaceProperty(Platform, "OS", "android");
		account = holdCover("white", false);
		mockSet.mockClear();
	});
	afterEach(() => {
		account();
		os.restore();
	});
	const open = async () => {
		mockSet("starts");
		return "shared";
	};

	it("starts once the app has the paint on, and the rest is the native side's", async () => {
		let paint = () => {};
		mockDrawn = new Promise((done) => {
			paint = done;
		});
		const answer = behindAnother(open);
		await jest.advanceTimersByTimeAsync(0);
		expect(mockSet.mock.calls).toEqual([["paint", "number"]]);
		paint();
		expect(await answer).toBe("shared");
		await jest.advanceTimersByTimeAsync(60_000);
		expect(mockSet.mock.calls).toEqual([["paint", "number"], ["starts"]]);
	});

	it("starts also when the paint failed", async () => {
		mockDrawn = Promise.reject(new Error("no window"));
		expect(await behindAnother(open)).toBe("shared");
	});

	it("starts at once on iOS, and for an app that is not covered", async () => {
		os.restore();
		os = jest.replaceProperty(Platform, "OS", "ios");
		await behindAnother(open);
		os.restore();
		os = jest.replaceProperty(Platform, "OS", "android");
		account();
		mockSet.mockClear();
		await behindAnother(open);
		expect(mockSet.mock.calls).toEqual([["starts"]]);
	});
});
