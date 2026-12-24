/**
 * Interactive transactions on the user-scoped client, on a real Postgres,
 * through the real protectedProcedure middleware (ctx.db is the scoped
 * client). Every write inside `userTransaction(ctx.db, ...)` must run on the
 * transaction's one connection: all of it commits, or none of it does.
 */
import { TRPCError } from "@trpc/server";
import { beforeAll, describe, expect, it } from "vitest";
import {
	createCallerFactory,
	createTRPCRouter,
	protectedProcedure,
} from "~/server/api/trpc";
import { userTransaction, withOwnerRole } from "~/server/db-tx";
import {
	arsUser,
	balanceOf,
	openAccount,
	seedArsRates,
} from "~/server/services/accounts/test-fixtures";
import { updateBalance } from "~/server/services/accounts/update-balance.mutation";
import { categoryNameIndexFor } from "~/server/services/category-name-index.service";
import { forUser } from "~/server/services/preview";
import {
	adminDb,
	createTestUser,
	FOREIGN_OWNER,
	fixtureDb,
	sealedSuite,
} from "~/test/pg-harness";
import { makeSession } from "~/test/trpc-test-utils";
import { wealthRouter } from "../api/routers/wealth";

const probe = createTRPCRouter({
	writeTwoThenThrow: protectedProcedure.mutation(({ ctx }) =>
		userTransaction(ctx.db, ctx.session.user.id, async (tx) => {
			const userId = ctx.session.user.id;
			// Each insert carries its name index, as category.service writes it.
			await tx.category.create({
				data: {
					name: "First",
					nameIndex: await categoryNameIndexFor(tx, "First"),
					color: "blue",
					userId,
				},
			});
			await tx.category.create({
				data: {
					name: "Second",
					nameIndex: await categoryNameIndexFor(tx, "Second"),
					color: "pink",
					userId,
				},
			});
			throw new TRPCError({ code: "BAD_REQUEST", message: "midway failure" });
		}),
	),
	readOwnWrites: protectedProcedure.mutation(({ ctx }) =>
		userTransaction(ctx.db, ctx.session.user.id, async (tx) => {
			const userId = ctx.session.user.id;
			const made = await tx.category.create({
				data: {
					name: "Mine",
					nameIndex: await categoryNameIndexFor(tx, "Mine"),
					color: "blue",
					userId,
				},
			});
			const seen = await tx.category.findUnique({ where: { id: made.id } });
			await tx.category.update({
				where: { id: made.id },
				data: {
					name: "Renamed",
					nameIndex: await categoryNameIndexFor(tx, "Renamed"),
				},
			});
			const renamed = await tx.category.findUnique({ where: { id: made.id } });
			const counted = await tx.category.count({ where: { userId } });
			// The row was last written by this very transaction, not a committed one.
			const [own] = await tx.$queryRaw<{ own: boolean }[]>`
				SELECT xmin::text = pg_current_xact_id()::xid::text AS own
				FROM "category" WHERE id = ${made.id}`;
			return {
				seen: seen?.name,
				renamed: renamed?.name,
				counted,
				writtenByThisTransaction: own?.own,
			};
		}),
	),
	// A service nested in a scoped $transaction (settlement.record) joins it.
	nestedInScoped: protectedProcedure
		.input((value: unknown) => value as { otherUserId?: string })
		.mutation(({ ctx, input }) =>
			ctx.db.$transaction((tx) =>
				userTransaction(
					tx,
					input.otherUserId ?? ctx.session.user.id,
					async (joined) => ({
						sameTx: joined === tx,
						role: (
							await joined.$queryRaw<
								{ role: string }[]
							>`SELECT current_user AS role`
						)[0]?.role,
					}),
				),
			),
		),
	touchOther: protectedProcedure
		.input((value: unknown) => value as { otherCategoryId: string })
		.mutation(({ ctx, input }) =>
			userTransaction(ctx.db, ctx.session.user.id, async (tx) => {
				const role = await tx.$queryRaw<
					{ role: string }[]
				>`SELECT current_user AS role`;
				const peeked = await tx.category.findUnique({
					where: { id: input.otherCategoryId },
				});
				// A column with no text: a bulk write may not set sealed text.
				const updated = await tx.category.updateMany({
					where: { id: input.otherCategoryId },
					data: { color: "red" },
				});
				return { role: role[0]?.role, peeked, updated: updated.count };
			}),
		),
	plantForOther: protectedProcedure
		.input((value: unknown) => value as { otherUserId: string })
		.mutation(({ ctx, input }) =>
			userTransaction(ctx.db, ctx.session.user.id, (tx) =>
				tx.category.create({
					data: { name: "Planted", color: "pink", userId: input.otherUserId },
				}),
			),
		),
});

const callerFor = (userId: string) =>
	createCallerFactory(probe)({
		session: makeSession({ id: userId }),
		db: adminDb,
		headers: new Headers(),
	});

// Sorted here: names may be sealed, and the database cannot sort those.
const namesOf = (userId: string) =>
	fixtureDb.category
		.findMany({ where: { userId } })
		.then((rows) => rows.map((row) => row.name).sort());

describe("userTransaction on the protected procedure's scoped client", () => {
	it("leaves no rows when the work throws after two writes", async () => {
		const { user } = await createTestUser();

		await expect(callerFor(user.id).writeTwoThenThrow()).rejects.toThrow(
			"midway failure",
		);

		expect(await namesOf(user.id)).toEqual([]);
	});

	it("reads its own writes inside the transaction", async () => {
		const { user } = await createTestUser();

		const result = await callerFor(user.id).readOwnWrites();

		expect(result).toEqual({
			seen: "Mine",
			renamed: "Renamed",
			counted: 1,
			writtenByThisTransaction: true,
		});
		expect(await namesOf(user.id)).toEqual(["Renamed"]);
	});

	it("lets a service nest userTransaction inside a scoped $transaction for the same user only", async () => {
		const alice = await createTestUser();
		const bob = await createTestUser();

		expect(await callerFor(alice.user.id).nestedInScoped({})).toEqual({
			sameTx: true,
			role: "retrospend_app",
		});
		await expect(
			callerFor(alice.user.id).nestedInScoped({ otherUserId: bob.user.id }),
		).rejects.toThrow(/cannot switch users/);
	});

	it("still enforces RLS on every query inside it", async () => {
		const alice = await createTestUser();
		const bob = await createTestUser();
		const bobCategory = await fixtureDb.category.create({
			data: { name: "Rent", color: "blue", userId: bob.user.id },
		});

		const result = await callerFor(alice.user.id).touchOther({
			otherCategoryId: bobCategory.id,
		});

		expect(result).toEqual({
			role: "retrospend_app",
			peeked: null,
			updated: 0,
		});
		await expect(
			callerFor(alice.user.id).plantForOther({ otherUserId: bob.user.id }),
		).rejects.toThrow(sealedSuite ? FOREIGN_OWNER : /row-level security/);
		expect(await namesOf(bob.user.id)).toEqual(["Rent"]);
	});
});

describe("account edits through the web router", () => {
	beforeAll(seedArsRates);

	it("wealth.updateAsset finishes well under the 5 s transaction timeout", async () => {
		const { user } = await arsUser();
		const id = await openAccount(user.id, "Savings", "CASH", "ARS", 1000);
		const caller = createCallerFactory(wealthRouter)({
			session: makeSession({ id: user.id }),
			db: adminDb,
			headers: new Headers(),
		});

		const started = Date.now();
		await caller.updateAsset({
			id,
			name: "Renamed savings",
			type: "CASH",
			currency: "ARS",
			balance: 1500,
			isLiquid: true,
		});

		expect(Date.now() - started).toBeLessThan(3000);
		const account = await fixtureDb.assetAccount.findUniqueOrThrow({
			where: { id },
		});
		expect(account.name).toBe("Renamed savings");
		expect(await balanceOf(id)).toBe("1500");
	});
});

describe("previews", () => {
	beforeAll(seedArsRates);

	it("a dry run leaves no rows and no event", async () => {
		const { user } = await arsUser();
		const id = await openAccount(user.id, "Savings", "CASH", "ARS", 1000);
		const eventsBefore = await adminDb.apiEvent.count({
			where: { userId: user.id },
		});
		const legsBefore = await adminDb.accountLeg.count({
			where: { accountId: id },
		});

		const preview = await forUser(user.id).preview(updateBalance, {
			accountId: id,
			balance: "990",
		});

		expect(preview.changes.length).toBeGreaterThan(0);
		expect(await balanceOf(id)).toBe("1000");
		expect(await adminDb.accountLeg.count({ where: { accountId: id } })).toBe(
			legsBefore,
		);
		expect(await adminDb.apiEvent.count({ where: { userId: user.id } })).toBe(
			eventsBefore,
		);
	});
});

describe("withOwnerRole", () => {
	const roleOf = async (tx: Pick<typeof adminDb, "$queryRaw">) =>
		(await tx.$queryRaw<{ role: string }[]>`SELECT current_user AS "role"`)[0]
			?.role;

	it("runs the work as the owner and the rest of the transaction as the app role again", async () => {
		const { user } = await createTestUser();
		const seen = await userTransaction(adminDb, user.id, async (tx) => [
			await roleOf(tx as never),
			await withOwnerRole(tx, () => roleOf(tx as never)),
			await roleOf(tx as never),
		]);
		expect(seen).toEqual([
			"retrospend_app",
			"retrospend_owner",
			"retrospend_app",
		]);
	});

	it("drops back when the work throws and the caller goes on", async () => {
		const { user } = await createTestUser();
		const after = await userTransaction(adminDb, user.id, async (tx) => {
			await withOwnerRole(tx, async () => {
				throw new Error("refused");
			}).catch(() => undefined);
			return roleOf(tx as never);
		});
		expect(after).toBe("retrospend_app");
	});

	it("refuses a client that is not an open user transaction", async () => {
		await expect(
			withOwnerRole(adminDb as never, async () => "ran"),
		).rejects.toThrow(/inside a userTransaction only/);
		await expect(
			adminDb.$transaction((tx) => withOwnerRole(tx, async () => "ran")),
		).rejects.toThrow(/inside a userTransaction only/);
	});
});
