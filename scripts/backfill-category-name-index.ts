/**
 * Gives every category a name index, the keyed hash that keeps
 * names unique once they are ciphertext. Rows the app wrote before that
 * migration have none, and a migration cannot compute them: each user's hash
 * key comes from their data key, which only the app can open.
 *
 * Safe to run again and to interrupt: a user's rows are done in one
 * transaction, and rows with a current index are skipped. It rewrites one
 * column ("nameIndex"); names and everything else are untouched. It prints
 * counts and never a name or a user id.
 *
 * An index records the key it was made with. If a user's data key was
 * replaced (for example a restore of the main dump without the keystore made
 * a new one), their old indexes are stale: the app ignores them and compares
 * names instead, and this script only counts them. Run it with --recompute to
 * rewrite them.
 *
 * A category it cannot index because another category of the same person has
 * the same trimmed name is reported as a conflict and left alone; rename or
 * merge one of the two and run again. A user whose rows collided with a
 * category created at the same moment is skipped and reported; run again.
 *
 * Accounts with Advanced protection on are skipped and not counted.
 *
 * Needs the app's environment: DATABASE_URL (the owner role, as the app uses),
 * BETTER_AUTH_SECRET, and DATA_MASTER_KEY or DATA_MASTER_KEY_FILE.
 *
 * Usage:
 *   pnpm exec tsx scripts/backfill-category-name-index.ts                    # dry run
 *   pnpm exec tsx scripts/backfill-category-name-index.ts --apply            # fill the missing
 *   pnpm exec tsx scripts/backfill-category-name-index.ts --apply --recompute  # and repair stale ones
 */
import "./not-as-app";
import { getMasterKeyring } from "../src/server/crypto/master-key";
import { db } from "../src/server/db";
import { describeError } from "../src/server/error-code";
import { backfillCategoryNameIndexes } from "../src/server/services/category-name-index.service";
import { unprotectedAmong } from "../src/server/services/protection/unprotected";

const APPLY = process.argv.includes("--apply");
const RECOMPUTE = process.argv.includes("--recompute");

async function main() {
	const userIds = [...(await unprotectedAmong(db))];
	const unindexed = { nameIndex: null, userId: { in: userIds } };
	const [missing, users] = await Promise.all([
		db.category.count({ where: unindexed }),
		db.category.findMany({
			where: unindexed,
			distinct: ["userId"],
			select: { userId: true },
		}),
	]);
	console.log(
		`Categories without a name index: ${missing}, for ${users.length} users`,
	);
	if (!APPLY) {
		console.log("Dry run. Pass --apply to write.");
		return;
	}
	const masterKeyring = getMasterKeyring();
	if (!masterKeyring) {
		console.error("DATA_MASTER_KEY or DATA_MASTER_KEY_FILE is not set.");
		process.exit(1);
	}
	let done = 0;
	const total = await backfillCategoryNameIndexes(db, masterKeyring, {
		userIds,
		recompute: RECOMPUTE,
		onUser: () => {
			done += 1;
			if (done % 100 === 0) console.log(`Users done: ${done}`);
		},
	});
	console.log(`Updated: ${total.updated}`);
	console.log(`Conflicts left without an index: ${total.conflicts}`);
	console.log(`Stale indexes left (use --recompute): ${total.stale}`);
	console.log(
		`Users skipped by a concurrent create (run again): ${total.skippedUsers}`,
	);
	const left = await db.category.count({ where: unindexed });
	console.log(`Categories still without a name index: ${left}`);
}

main()
	.catch((error: unknown) => {
		console.error(
			`Backfill failed: ${describeError(error)}`,
		);
		process.exitCode = 1;
	})
	.finally(() => db.$disconnect());
