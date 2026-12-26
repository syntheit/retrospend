import { local as android } from "./local.android";
import { dismissShown } from "./shown";

const mockDismissAll = jest.fn();
jest.mock("../../modules/notify", () => ({
	RetrospendNotify: { dismissAll: () => mockDismissAll() },
}));
jest.mock("@/protection/app-cover", () => ({ behindAnother: jest.fn() }));
const mockApns = jest.fn(async () => undefined);
jest.mock("./apns", () => ({ apns: { dismissShown: () => mockApns() } }));
// What Metro picks on Android.
jest.mock("./local", () => ({
	get local() {
		return jest.requireActual("./local.android").local;
	},
}));

it("takes away what is shown on either platform", async () => {
	await dismissShown();
	expect(mockApns).toHaveBeenCalledTimes(1);
	expect(mockDismissAll).toHaveBeenCalledTimes(1);
	expect(android.supported).toBe(true);
});
