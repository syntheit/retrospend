import { type SendBack, whileTurningOff } from "@retrospend/device-server";
import { accountScope } from "@/data/scope";
import type { Protection } from "@/protection/state";
import { createAccountApi } from "./account-api";

// The rows a turn-off gives back are the one thing of a protected account that
// leaves in the clear: only with the pass of that turn-off, only for its account.

jest.mock("@retrospend/device-server/bundle", () => ({}), { virtual: true });
jest.mock("expo-crypto", () => {
	const { randomBytes, randomUUID } =
		jest.requireActual<typeof import("node:crypto")>("node:crypto");
	return {
		randomUUID,
		getRandomBytesAsync: async (n: number) => new Uint8Array(randomBytes(n)),
	};
});
let mockToken: Promise<string> = Promise.resolve("token");
// Whose the token is was written down by the session; account-api-token.test.ts is about when it was not.
let mockTokenOf = "user-1";
/** What the proof of a token waits for. */
let mockProof: Promise<void> = Promise.resolve();
jest.mock("@/data/sqlite-store", () => ({
	phoneStore: {
		openedAccount: () => null,
		signedInAs: async () => {
			await mockProof;
			return {
				baseUrl: "https://example.test",
				meId: mockTokenOf,
				token: `tag of ${await mockToken}`,
			};
		},
	},
}));
jest.mock("./token-store", () => ({
	createTokenStore: () => ({ get: () => mockToken }),
	tokenTag: (token: string) => `tag of ${token}`,
}));

const BASE = "https://example.test";
const ME = "user-1";
const scope = accountScope(BASE, ME);

let sent: string[];
let protection: Protection;
let me: () => Response;
/** Who the session says is signed in; null while a sign-in is reading it. */
let signedIn: string | null;
const fetcher = async (input: RequestInfo | URL, init?: RequestInit) => {
	const request = new Request(input, init);
	const path = new URL(request.url).pathname;
	sent.push(`${request.method} ${path}`);
	return path.endsWith("/me") ? me() : Response.json({});
};
const api = () =>
	createAccountApi({
		baseUrl: BASE,
		meId: () => signedIn,
		protection: async () => protection,
		fetch: fetcher as typeof fetch,
	});

const codeOf = (call: Promise<unknown>) =>
	call.then(
		() => "answered",
		(error: { code?: string; message: string }) => error.code ?? error.message,
	);

beforeEach(() => {
	sent = [];
	signedIn = ME;
	mockToken = Promise.resolve("token");
	mockTokenOf = ME;
	mockProof = Promise.resolve();
	me = () => Response.json({ id: ME, protection: "OFF" });
});

describe("the rows a turn-off gives back", () => {
	const ROWS = [{ table: "Category", row: { id: "c", name: "Bakery" } }];
	const STAGED = "POST /api/v1/me/protection/off/rows";
	const refused = async (call: Promise<unknown> | undefined) =>
		expect(await codeOf(call as Promise<unknown>)).toMatch(/would send/);
	/** What the phone may believe about the account when the call comes. */
	const beliefs: Protection[] = ["protected", "unknown", "unprotected"];

	it("leave while the turn-off of that account runs, and no other way", async () => {
		protection = "protected";
		const client = api();
		await whileTurningOff(client, scope, async (sendBack) => {
			await sendBack(ROWS as never);
		});
		expect(sent).toEqual([STAGED]);
	});

	it.each(beliefs)(
		"never leave without a pass, for an account that is %s",
		async (belief) => {
			protection = belief;
			for (signedIn of [ME, null])
				await refused(api().protection.stageRows({ rows: ROWS } as never));
			expect(sent).toEqual([]);
		},
	);

	it.each(beliefs)(
		"never leave once the turn-off has ended, for an account that is %s",
		async (belief) => {
			let kept: SendBack | undefined;
			protection = "protected";
			await whileTurningOff(api(), scope, async (sendBack) => {
				kept = sendBack;
			});
			protection = belief;
			for (signedIn of [ME, null]) await refused(kept?.(ROWS as never));
			expect(sent).toEqual([]);
		},
	);

	it.each(beliefs)(
		"never leave under another session, or none, while it still runs, when that one is %s",
		async (belief) => {
			const client = api();
			await whileTurningOff(client, scope, async (sendBack) => {
				protection = belief;
				for (signedIn of ["user-2", null]) {
					// The phone's token is that account's own: only whose rows they are is wrong.
					mockTokenOf = signedIn ?? ME;
					await refused(sendBack(ROWS as never));
				}
			});
			expect(sent).toEqual([]);
		},
	);

	it("never leave when the account changes while the request is being made", async () => {
		protection = "protected";
		let token: (value: string) => void = () => undefined;
		mockToken = new Promise((done) => {
			token = done;
		});
		const client = api();
		await whileTurningOff(client, scope, async (sendBack) => {
			const call = codeOf(sendBack(ROWS as never));
			await new Promise((done) => setTimeout(done, 5));
			signedIn = "user-2";
			mockTokenOf = signedIn;
			token("token of user 2");
			expect(await call).toMatch(/would send/);
		});
		expect(sent).toEqual([]);
	});

	it("never leave with the token of the account before, when their owner signs in while it is proved", async () => {
		protection = "protected";
		let prove: () => void = () => undefined;
		mockProof = new Promise((done) => {
			prove = done;
		});
		// The turn-off is of user 2, whose rows these are; the token is still user 1's.
		const theirs = accountScope(BASE, "user-2");
		await whileTurningOff(api(), theirs, async (sendBack) => {
			const call = codeOf(sendBack(ROWS as never));
			await new Promise((done) => setTimeout(done, 5));
			signedIn = "user-2";
			prove();
			expect(await call).toMatch(/would send/);
		});
		expect(sent).toEqual([]);
	});

	it.each([
		["the turn-off ends", () => undefined],
		[
			"another account signs in",
			() => {
				signedIn = "user-2";
			},
		],
	])(
		"never leave when %s while the phone proves whose the token is",
		async (_name, change) => {
			protection = "protected";
			let prove: () => void = () => undefined;
			mockProof = new Promise((done) => {
				prove = done;
			});
			let call: Promise<string> | undefined;
			await whileTurningOff(api(), scope, async (sendBack) => {
				call = codeOf(sendBack(ROWS as never));
				await new Promise((done) => setTimeout(done, 5));
				change();
				// The second one is refused while its turn-off still runs.
				if (signedIn !== ME) prove();
				if (signedIn !== ME) await call;
			});
			prove();
			expect(await call).toMatch(/would send/);
			expect(sent).toEqual([]);
		},
	);
});
