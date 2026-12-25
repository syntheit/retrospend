// What a sync gets that is not in the vault: the rows the server still owns,
// and the rates.
import type { Core } from "./core";
import { fromVault, VaultFailure } from "./network";
import type { FullRow } from "./types";

/** `hold`: runs a step that changes a store, while no other opener took over. */
export function createPlain(
	core: Core,
	hold: <T>(work: () => Promise<T>) => Promise<T>,
) {
	const { host, log, rows } = core;

	/**
	 * The rows the server still owns, and its rates. Something pending was priced
	 * with the ones there are, and what the person was told has to come out again
	 * when it is sent: other rates wait for that.
	 */
	async function pullPlain(): Promise<"in step" | "wait" | "failed"> {
		const shared = await fromVault(() => host.rows.shared());
		await core.step(core.catchUp);
		const isPriced = log.rates() !== null && log.pending().length > 0;
		const rates = isPriced ? "wait" : await askedRates();
		return hold(async () => {
			const isShared = await rows.keepShared(shared);
			const use = typeof rates === "string" ? rates : await log.useOther(rates);
			if (use === "used") rows.forget();
			if (isShared || use === "used") core.changed();
			return use === "used" || use === "same" ? "in step" : use;
		});
	}
	/** Without them a sync still pulls and sends: the ones in use go on. */
	async function askedRates(): Promise<FullRow[] | "failed"> {
		try {
			return await fromVault(() => host.rows.rates());
		} catch (error) {
			if (!(error instanceof VaultFailure)) throw error;
			host.warn("The rates could not be asked for", String(error.status));
			return "failed";
		}
	}

	return pullPlain;
}
