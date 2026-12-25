import { createTRPCClient, TRPCClientError, type TRPCLink } from "@trpc/client";
import { observable } from "@trpc/server/observable";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { REDACTED, redactSecrets } from "~/lib/redact-secrets";
import type { AppRouter } from "~/server/api/root";
import { appLoggerLink } from "../logger-link";

// What the browser console gets from a call that carries passwords.
const answers = (fail: boolean): TRPCLink<AppRouter> => {
	return () => () =>
		observable((observer) => {
			if (fail) observer.error(TRPCClientError.from(new Error("refused")));
			else {
				observer.next({
					result: { type: "data", data: { newPassword: "R3set" } },
				});
				observer.complete();
			}
		});
};
const INPUT = {
	currentPassword: "Typed secret 1",
	newPassword: "rsc1:argon2id:65536:3:salt:secret",
};
const call = (fail: boolean) =>
	createTRPCClient<AppRouter>({
		links: [appLoggerLink(), answers(fail)],
	})
		.profile.moveSignIn.mutate(INPUT)
		.catch(() => undefined);

const log = vi.spyOn(console, "log");
const error = vi.spyOn(console, "error");
beforeEach(() => {
	log.mockReset().mockImplementation(() => undefined);
	error.mockReset().mockImplementation(() => undefined);
});
afterEach(() => vi.unstubAllEnvs());

const printed = () => JSON.stringify([log.mock.calls, error.mock.calls]);

describe("the tRPC log in the browser console", () => {
	it("names a failed call in production without its passwords", async () => {
		vi.stubEnv("NODE_ENV", "production");
		await call(true);
		expect(error).toHaveBeenCalledTimes(1);
		expect(printed()).toContain("profile.moveSignIn");
		expect(printed()).toContain(REDACTED);
		for (const secret of Object.values(INPUT))
			expect(printed()).not.toContain(secret);
	});

	it("prints neither what a call took nor what it gave back while developing", async () => {
		vi.stubEnv("NODE_ENV", "development");
		await call(false);
		expect(log).toHaveBeenCalledTimes(2);
		for (const secret of [...Object.values(INPUT), "R3set"])
			expect(printed()).not.toContain(secret);
	});

	it("takes out a reset link's token too, which the request fingerprint keeps", async () => {
		vi.stubEnv("NODE_ENV", "production");
		const reset = { token: "live-reset-token", newPassword: "x" };
		await createTRPCClient<AppRouter>({
			links: [appLoggerLink(), answers(true)],
		})
			.auth.resetPassword.mutate(reset)
			.catch(() => undefined);
		expect(printed()).toContain("auth.resetPassword");
		expect(printed()).not.toContain(reset.token);
		expect(redactSecrets(reset)).toEqual({ ...reset, newPassword: REDACTED });
	});

	it("prints nothing for a call that worked in production", async () => {
		vi.stubEnv("NODE_ENV", "production");
		await call(false);
		expect(printed()).toBe("[[],[]]");
	});
});
