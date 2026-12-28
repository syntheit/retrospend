import { accountScope } from "@/data/scope";
import {
	type ProtectionLifecycle,
	ProtectionLifecycleContext,
} from "@/protection/lifecycle-context";
import {
	act,
	flush,
	mount,
	press,
	type,
	world,
} from "../../../../test/harness";
import { ResumeProtection } from "./ResumeProtection";
import { RunSheet } from "./RunSheet";
import { protectionRun } from "./run";
import { TurnOnSheet } from "./TurnOnSheet";

// Opening the app with a turn-on or turn-off left unfinished.
const mockPush = jest.fn();
jest.mock("expo-router", () => ({
	router: { push: (to: string) => mockPush(to) },
}));
const mockAlert = jest.fn();
jest.mock("@/ui/alert", () => ({
	showAlert: (...a: unknown[]) => mockAlert(...a),
}));
jest.mock("@/ui/Sheet", () => require("../../../../test/native").sheetMock);
jest.mock("@/ui/Button", () => require("../../../../test/native").buttonMock);
jest.mock("@/ui/Glyph", () => ({ Glyph: () => null }));
jest.mock("@/ui/LoadingIndicator", () => ({ LoadingIndicator: () => null }));
jest.mock("@/crypto/native", () => ({ getPrimitives: jest.fn() }));
jest.mock("@/lib/secure-store", () => ({ secureStore: {} }));
const mockUnlock = jest.fn(async (_password: string) => undefined);
jest.mock("@/protection/key-holder", () => ({
	keyHolderFor: () => ({ unlock: mockUnlock }),
}));

const SCOPE = accountScope("https://example.test", "me1");
const turnOn = jest.fn(() => new Promise(() => undefined));
const turnOff = jest.fn(() => new Promise(() => undefined));

beforeEach(() => {
	jest.clearAllMocks();
	protectionRun.keepOnly(null);
	protectionRun.keepOnly(SCOPE);
	world.api = { protection: {}, platform: {} } as never;
});

async function start(left: "on" | "off" | null) {
	const lifecycle = {
		turnOn,
		turnOff,
		resumable: async () => left,
	} as unknown as ProtectionLifecycle;
	const tree = await mount(
		<ProtectionLifecycleContext.Provider value={lifecycle}>
			<ResumeProtection />
			<TurnOnSheet
				host="page"
				read={{
					status: "unfinished",
					isRead: true,
					reload: async () => undefined,
					keyMadeAt: undefined,
				}}
			/>
			<RunSheet />
		</ProtectionLifecycleContext.Provider>,
	);
	await flush();
	return tree;
}
const goOn = () => {
	const buttons = mockAlert.mock.calls[0]?.[2] as {
		text: string;
		onPress?: () => void;
	}[];
	return act(async () =>
		buttons.find((b) => b.text === "Continue")?.onPress?.(),
	);
};

it("asks nothing when nothing was left", async () => {
	await start(null);
	expect(mockAlert).not.toHaveBeenCalled();
});

it.each([
	["on", "Finish turning on Advanced protection?", "Turn on", turnOn],
	["off", "Finish turning off Advanced protection?", "Turn off", turnOff],
] as const)(
	"asks for the password before it goes on with turning %s",
	async (direction, question, label, turn) => {
		const tree = await start(direction);
		expect(mockAlert.mock.calls[0]?.[0]).toBe(question);
		await goOn();
		expect(mockPush).toHaveBeenCalledWith("/settings/protection");
		expect(turn).not.toHaveBeenCalled();
		const field = direction === "on" ? "Your new password" : "Your password";
		type(tree, field, "right horse");
		press(tree, label);
		await flush();
		expect(mockUnlock.mock.calls[0]?.[0]).toBe("right horse");
		expect(turn).toHaveBeenCalledTimes(1);
	},
);

it("does nothing for an account that signed out under the question", async () => {
	await start("on");
	await act(async () => protectionRun.keepOnly("someone else"));
	await goOn();
	expect(protectionRun.get("someone else")).toBeNull();
	expect(turnOn).not.toHaveBeenCalled();
	expect(mockPush).not.toHaveBeenCalled();
});
