/** The parity suite covers exactly the routes the router answers on the phone (protection/v1-places.ts). */
import { contract } from "@retrospend/api-contract";
import { listContractRoutes } from "@retrospend/api-contract/common";
import { placeOf } from "@retrospend/api-contract/protection-places";
import { expect, it } from "vitest";
import { ELSEWHERE, PHONE_ROUTES } from "./phone-routes";

const LOCKED =
	"Automatic income rules are locked; the parity suite runs them all the same";
/** Compared though the router does not answer them on the phone, and why. */
const EXTRA: Record<string, string> = {
	"budget.applyRule": LOCKED,
	"budget.previewApplyRule": LOCKED,
	"budget.createRule": LOCKED,
	"budget.updateRule": LOCKED,
	"budget.reorderRules": LOCKED,
	"budget.archiveRule": LOCKED,
	"entry.setDefaultRateType": "A plain column of the user row: the server's",
};
/** Answered on the phone and tested elsewhere. */
const ELSEWHERE_TESTED: Record<string, string> = {
	"projects.setAnalyticsExclusion":
		"In a shared group; src/test/device-server/protected-phone.pg.test.ts",
};

it("every phone route is held to the server, and no other", () => {
	const phone = listContractRoutes(contract)
		.filter((route) => placeOf(route) === "phone")
		.map((route) => route.key.join("."));
	const listed = Object.values(PHONE_ROUTES);
	expect(phone.filter((r) => !listed.includes(r)).sort()).toEqual(
		Object.keys(ELSEWHERE_TESTED).sort(),
	);
	expect(listed.filter((r) => !phone.includes(r)).sort()).toEqual(
		Object.keys(EXTRA).sort(),
	);
	expect(listed.filter((r) => Object.hasOwn(ELSEWHERE, r))).toEqual([]);
});
