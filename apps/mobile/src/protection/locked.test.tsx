import { contract } from "@retrospend/api-contract";
import { listContractRoutes } from "@retrospend/api-contract/common";
import { placeOf } from "@retrospend/api-contract/protection-places";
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

it("locks exactly the routes the router refuses, for every route of the contract", () => {
	for (const route of listContractRoutes(contract)) {
		const name = route.key.join(".");
		expect([name, lockedRoute(name)]).toEqual([
			name,
			placeOf(route) === "locked",
		]);
	}
	// Placed by V1_ALLOWED and by being public, not by a group.
	expect(lockedRoute("platform.me")).toBe(false);
	expect(lockedRoute("platform.serverInfo")).toBe(false);
	expect(lockedRoute("nothing.here")).toBe(true);
	for (const feature of LOCKED_FEATURES)
		expect([feature.route, lockedRoute(feature.route)]).toEqual([
			feature.route,
			true,
		]);
});

it("lists every locked feature, and says why over the list, not in each row", async () => {
	const tree = await mount(<LockedList />);
	const json = JSON.stringify(
		(tree as never as { toJSON(): unknown }).toJSON(),
	);
	expect(json).toContain("CSV and AI import");
	expect(json).toContain("Webhooks");
	// The server answers these for a protected account, and rules run on the phone.
	for (const open of ["Invite codes", "feedback", "ncome rules"])
		expect(json).not.toContain(open);
	expect(json).not.toContain("Off while protected");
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
