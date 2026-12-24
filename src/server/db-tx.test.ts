import { afterEach, describe, expect, it, vi } from "vitest";
import type { Prisma, PrismaClient } from "~prisma";
import {
	allowUnregisteredClientsForTests,
	inPreview,
	insidePreview,
	inTransaction,
	keystoreTransaction,
	outsideTransaction,
	registerClient,
	registerKeystoreClient,
	TransactionTimeoutError,
	userTransaction,
} from "./db-tx";

/** A client whose transaction hands out a tx that records each statement and when it ran. */
function fakeClient() {
	const log: string[] = [];
	const tx = {
		$executeRaw: vi.fn(
			async (sql: TemplateStringsArray, ...values: unknown[]) => {
				log.push(`sql ${sql.join("?")} ${JSON.stringify(values)}`);
				return 1;
			},
		),
	} as unknown as Prisma.TransactionClient;
	const client = {
		$transaction: vi.fn(async (fn: (tx: Prisma.TransactionClient) => unknown) =>
			fn(tx),
		),
	} as unknown as Pick<PrismaClient, "$transaction">;
	return { client, tx, log };
}

/** A fake that db-core.ts would have registered: its crypto client is itself. */
function registeredClient() {
	const made = fakeClient();
	const ready = vi.fn(async () => {});
	registerClient(made.client, () => ({ client: made.client, ready }));
	return { ...made, ready };
}

afterEach(() => allowUnregisteredClientsForTests());

describe("userTransaction", () => {
	it("sets the RLS user and role before the work runs, in the same transaction", async () => {
		const { client, tx, log } = registeredClient();

		const result = await userTransaction(client, "user-1", async (inner) => {
			expect(inner).toBe(tx);
			log.push("work");
			return 42;
		});

		expect(result).toBe(42);
		expect(log).toHaveLength(2);
		expect(log[0]).toContain("set_config('app.current_user_id', ?, true)");
		expect(log[0]).toContain("set_config('role', 'retrospend_app', true)");
		expect(log[0]).toContain('["user-1"]');
		expect(log[1]).toBe("work");
	});

	it("lets the work's error reach the caller so the transaction rolls back", async () => {
		const { client } = registeredClient();
		const failure = new Error("nope");

		await expect(
			userTransaction(client, "user-1", async () => {
				throw failure;
			}),
		).rejects.toBe(failure);
	});

	it("passes the isolation level and timeout to Prisma", async () => {
		const { client } = registeredClient();
		const options = {
			isolationLevel: "RepeatableRead",
			timeout: 15_000,
		} as const;

		await userTransaction(client, "user-1", async () => null, options);

		expect(client.$transaction).toHaveBeenCalledWith(
			expect.any(Function),
			options,
		);
	});

	it("leaves the transaction scope for work outside it, and marks only preview work", async () => {
		const { client } = registeredClient();
		const seen: boolean[] = [];

		await userTransaction(client, "user-1", () =>
			insidePreview(async () => {
				seen.push(inPreview(), inTransaction());
				await outsideTransaction(async () => seen.push(inTransaction()));
			}),
		);
		await userTransaction(client, "user-1", async () => {
			seen.push(inPreview());
		});

		expect(seen).toEqual([true, true, false, false]);
		expect(inPreview()).toBe(false);
	});

	it("waits for the user's keys before it opens the transaction", async () => {
		const { client, ready } = registeredClient();
		await userTransaction(client, "user-1", async () => null);
		expect(ready).toHaveBeenCalledTimes(1);
		expect(ready.mock.invocationCallOrder[0]).toBeLessThan(
			(client.$transaction as ReturnType<typeof vi.fn>).mock
				.invocationCallOrder[0] as number,
		);
	});

	it("throws for a client that db.ts did not build, and runs no query", async () => {
		allowUnregisteredClientsForTests(false);
		const { client } = fakeClient();
		await expect(
			userTransaction(client, "user-1", async () => 1),
		).rejects.toThrow(/needs the client from db.ts/);
		expect(client.$transaction).not.toHaveBeenCalled();
	});
});

describe("userTransaction inside an open one", () => {
	it("joins the open transaction for the same user: no new transaction, no second RLS statement", async () => {
		allowUnregisteredClientsForTests(false);
		const { client, tx, log } = registeredClient();
		await userTransaction(client, "user-1", async (outer) => {
			const inner = await userTransaction(outer, "user-1", async (joined) => {
				expect(joined).toBe(tx);
				return "inner";
			});
			expect(inner).toBe("inner");
		});
		expect(client.$transaction).toHaveBeenCalledTimes(1);
		expect(log).toHaveLength(1);
	});

	it("refuses another user inside the open transaction", async () => {
		allowUnregisteredClientsForTests(false);
		const { client } = registeredClient();
		await expect(
			userTransaction(client, "user-1", (outer) =>
				userTransaction(outer, "user-2", async () => 1),
			),
		).rejects.toThrow(/cannot switch users/);
	});

	describe("once the transaction has ended", () => {
		/** A unit mock: its `$transaction` passes the client itself as tx. */
		const selfTxClient = () => {
			const client = {
				$executeRaw: vi.fn(async () => 1),
				$transaction: vi.fn(async (fn: (tx: unknown) => unknown) => fn(client)),
			};
			return client as unknown as Pick<PrismaClient, "$transaction">;
		};

		it("no longer joins the client after the work returned", async () => {
			const client = selfTxClient();
			await userTransaction(client, "user-1", async () => 1);
			await userTransaction(client, "user-2", async () => 2);
			expect(client.$transaction).toHaveBeenCalledTimes(2);
		});

		it("no longer joins the client after the work threw", async () => {
			const client = selfTxClient();
			await expect(
				userTransaction(client, "user-1", async () => {
					throw new Error("boom");
				}),
			).rejects.toThrow("boom");
			await userTransaction(client, "user-2", async () => 2);
			expect(client.$transaction).toHaveBeenCalledTimes(2);
		});
	});

	it("does not let a keystore transaction pass as a user transaction", async () => {
		allowUnregisteredClientsForTests(false);
		const { client } = fakeClient();
		registerKeystoreClient(client);
		await expect(
			keystoreTransaction(client, "user-1", (tx) =>
				userTransaction(
					tx as unknown as Pick<PrismaClient, "$transaction">,
					"user-1",
					async () => 1,
				),
			),
		).rejects.toThrow(/needs the client from db.ts/);
	});
});

describe("keystoreTransaction", () => {
	it("runs a registered keystore client as the user, with no key load", async () => {
		const { client, log } = fakeClient();
		registerKeystoreClient(client);
		await keystoreTransaction(client, "user-1", async () => {
			log.push("work");
		});
		expect(log[0]).toContain("set_config('app.current_user_id', ?, true)");
		expect(log[1]).toBe("work");
	});

	it("throws for any other client, registered for users or not", async () => {
		const plain = fakeClient();
		await expect(
			keystoreTransaction(plain.client, "user-1", async () => 1),
		).rejects.toThrow(/keystoreDb only/);
		const crypto = registeredClient();
		await expect(
			keystoreTransaction(crypto.client, "user-1", async () => 1),
		).rejects.toThrow(/keystoreDb only/);
		expect(plain.client.$transaction).not.toHaveBeenCalled();
		expect(crypto.client.$transaction).not.toHaveBeenCalled();
	});
});

describe("a transaction that ran out of time", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	/** Runs work that throws `error` after `ms`, by the clock the check reads. */
	async function failingAfter(ms: number, error: unknown, timeout?: number) {
		const { client } = registeredClient();
		let now = 1_000;
		vi.spyOn(performance, "now").mockImplementation(() => now);
		return userTransaction(
			client,
			"user-1",
			async () => {
				now += ms;
				throw error;
			},
			timeout === undefined ? undefined : { timeout },
		).catch((e: unknown) => e);
	}
	// What the work makes of an expired transaction's empty answers, not a Prisma error.
	const crash = new TypeError("Cannot read properties of null");

	it("throws one typed error, whatever the work made of it, and keeps the cause", async () => {
		const thrown = await failingAfter(15_000, crash, 15_000);
		expect(thrown).toBeInstanceOf(TransactionTimeoutError);
		expect((thrown as Error).cause).toBe(crash);
		// Prisma's own limit holds where none is given.
		expect(await failingAfter(5_000, crash)).toBeInstanceOf(
			TransactionTimeoutError,
		);
	});

	it("leaves an error in time as it is", async () => {
		expect(await failingAfter(14_000, crash, 15_000)).toBe(crash);
		expect(await failingAfter(4_000, crash)).toBe(crash);
	});

	it("names a transaction that got no connection in time, and no other failure to begin", async () => {
		const failing = async (error: unknown) => {
			const client = {
				$transaction: async () => {
					throw error;
				},
			} as unknown as Pick<PrismaClient, "$transaction">;
			registerClient(client, () => ({ client, ready: async () => {} }));
			return userTransaction(client, "user-1", async () => 1).catch(
				(e: unknown) => e,
			);
		};
		const noConnection = Object.assign(new Error("Unable to start"), {
			code: "P2028",
		});
		expect(await failing(noConnection)).toBeInstanceOf(TransactionTimeoutError);
		expect(await failing(crash)).toBe(crash);
	});
});
