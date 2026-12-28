// The sign-in secrets the turn-on keeps in memory for a next try, so that nobody
// types a password twice in five minutes. Each goes when its time is up, when it
// is dropped, and with the app leaving the screen, also when it was only on its
// way here then.

// Every runtime has them; this package's types name none.
declare function setTimeout(run: () => void, ms: number): unknown;
declare function clearTimeout(timer: unknown): void;

/** How long a sign-in secret stays in memory for a next try. The platform drops it sooner, when the app leaves the screen (`forgetSecrets`). */
export const KEPT_SECRET_MS = 5 * 60_000;

/** A sign-in secret kept for the next try, until its time is up or it is dropped. */
type Kept = { secret: string; until: number };
/** What there is of the two: `proof` is the current password's, which the server took at a sign-in, `next` the new one's, once the keys read back. */
type KeptAs = "proof" | "next";

export function keptSecrets() {
	const kept: Partial<Record<KeptAs, Kept>> = {};
	const timers: Partial<Record<KeptAs, unknown>> = {};
	let drops = 0;
	const drop = (as: KeptAs) => {
		clearTimeout(timers[as]);
		delete kept[as];
	};
	return {
		/** For `keep`: what is asked for now is not kept if the app leaves the screen before it is here. */
		since: () => drops,
		keep(as: KeptAs, secret: string, since: number) {
			drop(as);
			if (since !== drops) return;
			kept[as] = { secret, until: Date.now() + KEPT_SECRET_MS };
			timers[as] = setTimeout(() => drop(as), KEPT_SECRET_MS);
		},
		/** A timer can be late, when the phone slept: the clock counts too. */
		get(as: KeptAs): string | null {
			const it = kept[as];
			return it && Date.now() < it.until ? it.secret : null;
		},
		drop,
		dropAll() {
			drops++;
			drop("proof");
			drop("next");
		},
	};
}
export type KeptSecrets = ReturnType<typeof keptSecrets>;
