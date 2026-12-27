import "../../scripts/not-as-app";
import "dotenv/config";
import { isCrypto } from "@retrospend/domain/currency-format";
import { getBestExchangeRate } from "~/server/api/routers/shared-currency";
import { db as prisma } from "~/server/db";
import { describeError } from "~/server/error-code";
import { unprotectedAmong } from "~/server/services/protection/unprotected";

async function main() {
	const dryRun = process.argv.includes("--dry-run");
	const today = new Date();
	today.setUTCHours(0, 0, 0, 0);

	console.log(`Starting wealth corruption fix. Dry run: ${dryRun}`);

	// A protected account's balances are not the server's to read or change.
	const theirs = { userId: { in: [...(await unprotectedAmong(prisma))] } };

	// Fetch the asset accounts to know their currencies
	const assets = await prisma.assetAccount.findMany({
		where: theirs,
		select: { id: true, currency: true },
	});

	const rates = new Map<string, number>();
	rates.set("USD", 1);

	console.log("Fetching current exchange rates...");
	const currencies = [...new Set(assets.map((a) => a.currency))];
	for (const currency of currencies) {
		if (currency === "USD") continue;
		const rateResult = await getBestExchangeRate(prisma, currency, today);
		if (rateResult) {
			rates.set(currency, rateResult.rate);
		}
	}

	// Fetch their snapshots
	console.log("Scanning asset snapshots...");
	const snapshots = await prisma.assetSnapshot.findMany({
		where: theirs,
		include: {
			account: {
				select: { id: true, currency: true },
			},
		},
	});

	let fixedCount = 0;
	const totalScanned = snapshots.length;

	for (const snap of snapshots) {
		if (snap.account.currency === "USD") continue;

		const rawBalance = snap.balance.toNumber();
		const balanceInUSD = snap.balanceInUSD.toNumber();
		const currentRate = rates.get(snap.account.currency);

		if (!currentRate) {
			console.warn(
				`[SKIP] No rate found for ${snap.account.currency} (Snapshot ${snap.id})`,
			);
			continue;
		}

		// RUBRIC: Cryptocurrencies: USD Value = Amount * Rate. Fiat Currencies: USD Value = Amount / Rate.
		const estimatedUSD = isCrypto(snap.account.currency)
			? rawBalance * currentRate
			: rawBalance / currentRate;

		/**
		 * The "Magic Fix" logic from wealth.ts:
		 * If balanceInUSD is more than 10x today's USD value, it's likely corrupted.
		 * (multiplied instead of divided bug)
		 */
		if (balanceInUSD > estimatedUSD * 10) {
			console.log(
				`[CORRECTING] Snapshot ${snap.id} [${snap.account.currency}]: Recorded=${balanceInUSD.toFixed(2)} USD, Corrected=${estimatedUSD.toFixed(2)} USD (Balance=${rawBalance})`,
			);

			if (!dryRun) {
				await prisma.assetSnapshot.update({
					where: { id: snap.id },
					data: { balanceInUSD: estimatedUSD },
				});
			}
			fixedCount++;
		}
	}

	console.log("\n-------------------------------------------");
	console.log(`Total scanned: ${totalScanned}`);
	console.log(`Total ${dryRun ? "identified" : "fixed"}: ${fixedCount}`);
	console.log("-------------------------------------------");
}

main()
	.catch((e) => {
		console.error(describeError(e));
		process.exit(1);
	})
	.finally(async () => {
		await prisma.$disconnect();
	});
