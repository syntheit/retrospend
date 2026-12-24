import { mount, renderHook, world } from "../../test/harness";
import { accountScope } from "../data/scope";
import {
	LOCKED_FEATURES,
	LockedList,
} from "../features/settings/protection/LockedList";
import { useDataExport } from "../features/settings/security/useDataExport";
import { lockedRoute } from "./locked-routes";
import { protectionState } from "./state";

jest.mock("@/lib/secure-store", () => ({
	secureStore: {
		getItemAsync: async () => null,
		setItemAsync: async () => undefined,
	},
}));
jest.mock("@/auth/server-connection", () => ({
	useServerConnection: () => ({
		connection: { status: "connected", baseUrl: "https://example.test" },
	}),
}));
jest.mock("@/auth/token-store", () => ({ createTokenStore: jest.fn() }));

it("takes what is locked from the route split", () => {
	for (const feature of LOCKED_FEATURES)
		expect([feature.route, lockedRoute(feature.route)]).toEqual([
			feature.route,
			true,
		]);
	expect(lockedRoute("expenses.create")).toBe(false);
	expect(lockedRoute("payments.create")).toBe(false);
	expect(lockedRoute("nothing.here")).toBe(true);
});

it("lists every locked feature with its reason", async () => {
	const tree = await mount(<LockedList />);
	const json = JSON.stringify(
		(tree as never as { toJSON(): unknown }).toJSON(),
	);
	expect(json).toContain("CSV and AI import");
	expect(json).toContain("Income rules");
	expect(json).toContain("Off while protected");
});

it("says why a server export is off on a protected account, and asks the server for nothing", async () => {
	const request = jest.fn();
	world.api = { exports: { request } } as never;
	await protectionState.learn(accountScope("https://example.test", "me1"), {
		protection: "ON",
	});
	const { result } = await renderHook(() => useDataExport());
	await expect(result.current.run("expenses")).resolves.toBe(true);
	expect(world.toast.show).toHaveBeenCalledWith({
		message: "Off while protected",
	});
	expect(request).not.toHaveBeenCalled();
});
