import { authFailureOf } from "./errors";

describe("authFailureOf", () => {
	it.each([
		[{ status: 429 }, "rateLimited"],
		[{ status: 429, code: "SIGN_IN_TRIES" }, "tries"],
		[{ status: 429, code: "SIGN_IN_TRIES_NEW_DEVICE" }, "triesNewDevice"],
		[{ status: 401 }, "invalidCredentials"],
	] as const)("%j is %s", (error, reason) => {
		expect(authFailureOf(error)).toBe(reason);
	});
});
