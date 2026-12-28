// The vault's head at another version, with the same words in it. Only while the
// account is not protected: a commit that turns protection on names the version
// it was made over, and the server takes it for no other (commit.ts,
// `lockVault`), so this is what makes one that was lost on the way worthless.
import { EMPTY_SUM, toBase64Url } from "@retrospend/crypto";
import { fromVault, persist } from "./network";
import { newPeriod } from "./period";
import { pullPages } from "./pull";
import { headId, openWire, type Payload, sealWrite } from "./records";
import type { Host, Keys } from "./types";

/**
 * A checksum that fits no records, not even none (checksum.ts reads a head
 * without one as that of an empty vault). The server may only say that there is
 * no head: a head for an empty vault, sealed here with nobody asked, would let it
 * hide every record of a turn-on that did land from the next phone. The next
 * turn-on writes a head of its own.
 */
const noVault = (p: Host["crypto"]): string =>
	toBase64Url(p.randomBytes(EMPTY_SUM.length));

/**
 * Ends once the head is known to stand at another version than `from`, which it
 * had before this was called. What it says stays, so that nothing is lost should
 * that very commit have landed first. Throws when it cannot be read.
 */
export async function moveHead(
	host: Pick<Host, "crypto" | "keys" | "sleep" | "vault">,
	from: number | undefined,
): Promise<void> {
	const p = host.crypto;
	const keys = (): Keys => {
		const now = host.keys();
		if (!now) throw new Error("The keys are locked");
		return now;
	};
	await persist(host, async () => {
		const id = headId(p, keys());
		const { wires } = await pullPages(host, undefined);
		const [now] = wires
			.filter((wire) => wire.id === id)
			.sort((a, b) => b.version - a.version);
		// The feed gives a record as it is now or, for a moment after a write, not at all.
		if (now && from !== undefined && now.version !== from) return false;
		let payload: Payload = {
			period: newPeriod(p),
			phones: {},
			sum: noVault(p),
		};
		if (now) {
			const opened = openWire(p, keys(), now);
			if ("bad" in opened) throw new Error("The head cannot be read");
			payload = opened.payload;
		}
		const base = now?.version ?? 0;
		const write = sealWrite(p, keys(), id, base, payload);
		await fromVault(() => host.vault.writes({ writes: [write] }));
		return base + 1 === from;
	});
}
