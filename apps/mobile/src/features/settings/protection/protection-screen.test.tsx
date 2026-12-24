import { act, mount, type TestNode, world } from "../../../../test/harness";
import { accountScope } from "@/data/scope";
import {
	type ProtectionLifecycle,
	ProtectionLifecycleContext,
} from "@/protection/lifecycle-context";
import { protectionState } from "@/protection/state";
import { ProtectionScreen } from "./ProtectionScreen";
import { protectionRun } from "./run";
import { useProtectionRow } from "./useProtectionRow";

jest.mock("@/lib/secure-store", () => ({
	secureStore: {
		getItemAsync: async () => null,
		setItemAsync: async () => undefined,
	},
}));
jest.mock("@/crypto/native", () => ({ getPrimitives: jest.fn() }));
jest.mock("@/auth/enable", () => ({ phoneEnableCallbacks: () => null }));
jest.mock("@/auth/new-key", () => ({ phoneNewKeyCallbacks: () => null }));
jest.mock("@/protection/key-holder", () => ({
	keyHolderFor: () => ({ adopt: jest.fn(), unlock: jest.fn() }),
}));
jest.mock("./EnableSheet", () => ({ EnableSheet: () => null }));
jest.mock("./NewKeySheet", () => ({ NewKeySheet: () => null }));
jest.mock("@/features/entry/SyncIssues", () => ({ SyncIssues: () => null }));
jest.mock("@/ui/Sheet", () => require("../../../../test/native").sheetMock);
jest.mock("@/ui/Button", () => require("../../../../test/native").buttonMock);
jest.mock("@/ui/Glyph", () => ({ Glyph: () => null }));
jest.mock("@/ui/Screen", () => ({
	Screen: ({ children }: { children: unknown }) => children,
}));
jest.mock("@/features/settings/webPages", () => ({ openWebPage: jest.fn() }));

const lifecycle = {
	status: () => ({
		sync: "offline",
		issues: 3,
		lastSyncedAt: null,
	}),
	subscribe: () => () => undefined,
} as unknown as ProtectionLifecycle;

const scope = accountScope("https://example.test", "me1");
const json = (tree: unknown) =>
	JSON.stringify((tree as { toJSON(): unknown }).toJSON());
const wrap = (child: React.ReactElement) => (
	<ProtectionLifecycleContext.Provider value={lifecycle}>
		{child}
	</ProtectionLifecycleContext.Provider>
);

function Row() {
	return useProtectionRow().row;
}

it("shows the confirm from the page's button, and nothing before it", async () => {
	protectionRun.keepOnly(scope);
	const tree = await mount(wrap(<ProtectionScreen />));
	expect(protectionRun.get(scope)).toBeNull();
	const turnOn = tree.root.findAll((n) => n.props.label === "Turn on")[0];
	act(() => ((turnOn as TestNode).props.onPress as () => void)());
	expect(protectionRun.get(scope)).toEqual({
		phase: "confirm",
		direction: "on",
	});
});

it("offers only Turn on while protection is off", async () => {
	const tree = await mount(wrap(<ProtectionScreen />));
	expect(json(tree)).toContain("Turn on");
	expect(json(tree)).not.toContain("Export your data");
});

it("shows the state, sync, issues, export and turn off once protected", async () => {
	await protectionState.learn(scope, { protection: "ON" });
	const tree = await mount(wrap(<ProtectionScreen />));
	for (const words of [
		"Turn off",
		"Last sync",
		"Offline",
		"Sync issues",
		'"3"',
		"Export your data",
		"Not available while protected",
		"Projects, even ones only you are in, and shared expenses stay visible",
	])
		expect(json(tree)).toContain(words);
});

it("says Syncing, and no time, while the phone is not known to be up to date", async () => {
	await protectionState.learn(scope, { protection: "ON" });
	const syncing = {
		...lifecycle,
		status: () => ({
			sync: "syncing",
			issues: 0,
			lastSyncedAt: "2026-12-24T10:00:00.000Z",
		}),
	} as unknown as ProtectionLifecycle;
	const tree = await mount(
		<ProtectionLifecycleContext.Provider value={syncing}>
			<ProtectionScreen />
		</ProtectionLifecycleContext.Provider>,
	);
	expect(json(tree)).toContain('"Syncing"');
	expect(json(tree)).not.toContain("Dec 24");
});

it("keeps the Security row for a protected account with no server answer", async () => {
	await protectionState.learn(scope, { protection: "ON" });
	world.api = undefined;
	const tree = await mount(wrap(<Row />));
	expect(json(tree)).toContain("Advanced protection");
	expect(json(tree)).toContain('"On"');
});
