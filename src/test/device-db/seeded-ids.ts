/**
 * The same "random" UUIDs on both sides, so an answer sorted by an id the call
 * just made compares exactly. State sits on globalThis because the device side
 * runs a second copy of every module (device-side.ts).
 */
interface Seed {
	/** The ledger: two in one database must not make the same ids. */
	ledger: number;
	call: number;
	made: number;
}
const holder = globalThis as unknown as { deviceDbSeed?: Seed | null };

/** Starts the ids of one call over a ledger. */
export function seedIds(ledger: number, call: number): void {
	holder.deviceDbSeed = { ledger, call, made: 0 };
}

/** Gives real random ids back. */
export function stopSeeding(): void {
	holder.deviceDbSeed = null;
}

const PREFIX = "5eed";
export const isSeeded = (id: string) => id.startsWith(PREFIX);

/** The next UUID of the call, or null when none is running. */
export function seededUuid(): string | null {
	const seed = holder.deviceDbSeed;
	if (!seed) return null;
	const n = seed.made++;
	let state = (seed.call * 7919 + n * 104_729 + 12_345) >>> 0;
	const digit = () => {
		state = (Math.imul(state ^ (state >>> 13), 1_103_515_245) + 12_345) >>> 0;
		return ((state >>> 16) & 15).toString(16);
	};
	const hex = (length: number) => Array.from({ length }, digit).join("");
	const place = (x: number) => String(x % 10_000).padStart(4, "0");
	return `${PREFIX}${place(seed.ledger)}-${hex(4)}-4${hex(3)}-8${hex(3)}-${place(seed.call)}${place(n)}${hex(4)}`;
}
