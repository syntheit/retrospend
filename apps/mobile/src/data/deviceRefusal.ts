// The one answer for a write the device did not book. A refusal by the
// device's own rules is said to the person and never written online, so an
// offline phone never ends in "Couldn't save" for a write it could have
// explained; anything else (no engine ready, a rate it lacks, a row it has not
// pulled, a move only the server handles) is the server's to decide.
// Categories and wealth writes share it. A budget movement does not: the
// engine answers it in one typed call (`MovementAnswer`) that already carries
// the refusal's code, reason and cap, and its "online" says why.

/** What an unbooked write turns into: refused with a reason, or the server's to decide. */
export type DeviceRefusalAnswer<R extends string> =
	| { settled: "refused"; reason: R }
	| { settled: "online" };

/**
 * `ask` reads the device's reason for the op it did not book (the engine's
 * dry run of the same booking). A failed read is "the server decides", never a
 * refusal.
 */
export async function unbooked<R extends string>(
	ask: () => Promise<R | null>,
): Promise<DeviceRefusalAnswer<R>> {
	let reason: R | null = null;
	try {
		reason = await ask();
	} catch {
		reason = null;
	}
	return reason ? { settled: "refused", reason } : { settled: "online" };
}
