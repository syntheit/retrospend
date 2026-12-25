// Calls to the vault, and what a failed one means.
import type { Host } from "./types";

export const MAX_TRIES = 8;
const FIRST_WAIT_MS = 500;
const LONGEST_WAIT_MS = 30_000;

/** How long to wait after the nth try in a row: about a minute over all of them. */
export const waitAfter = (tries: number) =>
	Math.min(FIRST_WAIT_MS * 2 ** (tries - 1), LONGEST_WAIT_MS);

/** Any failed vault call. A failure of the phone's own stores is never one. */
export class VaultFailure extends Error {
	override readonly name = "VaultFailure";
	readonly status: number | undefined;
	readonly code: string | undefined;
	readonly retryAfter: number | undefined;
	constructor(cause: unknown) {
		super("The vault did not take the call");
		const { status, code, data } = (cause ?? {}) as {
			status?: number;
			code?: string;
			data?: { retryAfter?: number };
		};
		this.status = status;
		this.code = code;
		this.retryAfter = data?.retryAfter;
	}
	/** The rows moved on. */
	get conflict() {
		return this.status === 409 && this.code === "conflict";
	}
	/** A conflict, or too much sent at once: the same work can be tried again. */
	get passing() {
		return this.conflict || this.status === 429;
	}
	/** The account holds as much as it may: only an upload that adds nothing goes in. */
	get full() {
		return this.code === "vault_full";
	}
	get startOver() {
		return this.status === 410;
	}
}

export async function fromVault<T>(call: () => Promise<T>): Promise<T> {
	try {
		return await call();
	} catch (cause) {
		throw new VaultFailure(cause);
	}
}

/**
 * Runs `step` until it answers false. A conflict or a rate limit waits and runs
 * it again, a limited number of times in a row; any other failure is thrown.
 */
export async function persist(
	host: Pick<Host, "sleep">,
	step: () => Promise<boolean>,
): Promise<void> {
	let tries = 0;
	for (;;) {
		try {
			if (!(await step())) return;
			tries = 0;
		} catch (error) {
			if (
				!(error instanceof VaultFailure) ||
				!error.passing ||
				++tries >= MAX_TRIES
			)
				throw error;
			await host.sleep(
				error.retryAfter ? error.retryAfter * 1000 : waitAfter(tries),
			);
		}
	}
}
