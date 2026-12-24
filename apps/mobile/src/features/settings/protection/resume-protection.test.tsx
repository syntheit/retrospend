import {
	act,
	flush,
	mount,
	press,
	type,
	world,
} from "../../../../test/harness";
import { accountScope } from "@/data/scope";
import {
	type ProtectionLifecycle,
	ProtectionLifecycleContext,
} from "@/protection/lifecycle-context";
import { ResumeProtection } from "./ResumeProtection";
import { RunSheet } from "./RunSheet";
import { protectionRun } from "./run";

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

it("goes on with turning on without a password, once the person says so", async () => {
	await start("on");
	expect(mockAlert.mock.calls[0]?.[0]).toBe(
		"Finish turning on Advanced protection?",
	);
	expect(turnOn).not.toHaveBeenCalled();
	await goOn();
	expect(turnOn).toHaveBeenCalledTimes(1);
	expect(mockPush).toHaveBeenCalledWith("/settings/protection");
});

it("asks for the password before it goes on with turning off", async () => {
	const tree = await start("off");
	await goOn();
	expect(mockPush).toHaveBeenCalledWith("/settings/protection");
	expect(turnOff).not.toHaveBeenCalled();
	type(tree, "Password", "right horse");
	press(tree, "Turn off");
	await flush();
	expect(mockUnlock.mock.calls[0]?.[0]).toBe("right horse");
	expect(turnOff).toHaveBeenCalledTimes(1);
});

it("does nothing for an account that signed out under the question", async () => {
	await start("on");
	await act(async () => protectionRun.keepOnly("someone else"));
	await goOn();
	expect(turnOn).not.toHaveBeenCalled();
	expect(mockPush).not.toHaveBeenCalled();
});
