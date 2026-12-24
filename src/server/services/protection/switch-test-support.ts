/** Accounts for the tests that turn protection on and off: a full ledger with a row in every sealed table. */
import { signInSecret, wrapKey } from "@retrospend/crypto";
import { createWebPrimitives } from "@retrospend/crypto/web";
import { hashPassword } from "better-auth/crypto";
import { P13_PROFILES } from "~/test/device-ledger";
import {
	type ParityLedger,
	SMALL_SIZE,
	seedParityLedger,
} from "~/test/parity/ledger";
import { type SharedLinks, seedRest } from "~/test/parity/seed-rest";
import { adminDb } from "~/test/pg-harness";
import { Prisma } from "~prisma";
import { applyKeyChanges } from "../protection-keys/protection-keys.service";
import { hashRecoveryProof } from "../protection-keys/validate";
import { clearVault, wrapFixtureKey } from "../vault/vault-db-support";

export interface FullAccount {
	ledger: ParityLedger;
	links: SharedLinks;
}

/** The instant the figures of a full account are read at. */
export const CLOCK = new Date("2026-10-14T15:00:00Z");

/** An account whose home currency is ARS, with rows everywhere. Rates must be seeded. */
export async function fullAccount(seed = 3): Promise<FullAccount> {
	const ledger = await seedParityLedger({
		seed,
		size: { ...SMALL_SIZE, expenses: 60, legs: 20, snapshots: 10 },
		profile: P13_PROFILES["ARS home, alias zone, official default"] as never,
		clocks: [CLOCK],
	});
	const links = await seedRest(ledger);
	// The parity seed files Bob's own expenses under this person's categories,
	// which no route allows a contributor: a turn-off would not either.
	await adminDb.sharedTransaction.updateMany({
		where: {
			createdById: ledger.bobId,
			categoryId: { in: [...ledger.categoryIds] },
		},
		data: { categoryId: null },
	});
	return { ledger, links };
}

/** Sets the state alone, as a test's shortcut: no row is sealed or deleted. */
export const setProtection = (userId: string, state: "ON" | "OFF") =>
	adminDb.user.update({
		where: { id: userId },
		data: {
			protectionState: state,
			...(state === "ON" && {
				monthlyIncome: null,
				monthlyIncomeCurrency: "USD",
				defaultAccounts: Prisma.DbNull,
			}),
		},
	});

const keyed: string[] = [];
const secrets = new Map<string, string>();

/** The sign-in secret `addKeys` gave the account. */
export const secretOf = (userId: string): string => {
	const secret = secrets.get(userId);
	if (!secret) throw new Error("addKeys first");
	return secret;
};

/** Removes the vault rows and keys these tests made: the rollback tests of those tables need them empty. */
export async function cleanUpKeys(): Promise<void> {
	await clearVault(keyed);
	await adminDb.protectionKeyWrap.deleteMany({
		where: { userId: { in: keyed } },
	});
}

/**
 * A key set as enable leaves one: the recovery wrap with its proof, unless
 * `recovery` is false, and the collection key the vault fixtures seal under.
 */
export async function addKeys(
	userId: string,
	{ recovery = true }: { recovery?: boolean } = {},
): Promise<void> {
	keyed.push(userId);
	const p = await createWebPrimitives();
	const wrap = (role: "ak-password" | "ak-recovery" | "private-key") => ({
		role,
		targetId: userId,
		wrapped: wrapKey(p, p.randomBytes(32), role, userId, p.randomBytes(32)),
	});
	await adminDb.$transaction((tx) =>
		applyKeyChanges(
			tx,
			userId,
			{
				baseVersion: 0,
				set: {
					kdfSalt: p.randomBytes(16),
					kdfMemoryKiB: 65536,
					kdfPasses: 3,
					publicKey: p.boxKeypair().publicKey,
				},
				recoveryHash: hashRecoveryProof(signInSecret(p.randomBytes(32))),
				put: [wrap("ak-password"), wrap("ak-recovery"), wrap("private-key")],
				remove: [],
			},
			"enable",
		),
	);
	await wrapFixtureKey(userId);
	const secret = signInSecret(p.randomBytes(32));
	secrets.set(userId, secret);
	await adminDb.account.create({
		data: {
			userId,
			accountId: userId,
			providerId: "credential",
			password: await hashPassword(secret),
		},
	});
	if (!recovery)
		await adminDb.protectionKeyWrap.deleteMany({
			where: { userId, role: "ak-recovery" },
		});
}
