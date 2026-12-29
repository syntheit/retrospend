/**
 * The vault routes in memory (src/server/services/vault), for the unit run:
 * versions compared and swapped, all or nothing, the same bytes again answered
 * as stored, a feed in write order that says nothing of an emptying, 410 after a
 * restore. The pg run uses the
 * real ones.
 */
import {
	VAULT_MAX_BATCH_BYTES,
	VAULT_MAX_WRITES,
	type VaultChangesDto,
} from "@retrospend/api-contract/vault";
import type { Backend } from "./backend";

/** Where a sealed record names its key: after the format and the algorithm. */
export const KEY_AT = 2;
/** And its nonce, somewhere in it. */
export const NONCE_AT = 20;

type Stored = VaultChangesDto["records"][number] & { seq: number };

const problem = (status: number, code: string) =>
	Object.assign(new Error(code), { status, code });

export async function memoryBackend(): Promise<Backend> {
	let stored = new Map<string, Stored>();
	let epoch = 0;
	let seq = 0;
	/** The newest write the feed gives while a transaction is open. */
	let cut = Number.POSITIVE_INFINITY;
	const wait = () => new Promise<void>((r) => setTimeout(r, 0));
	const backend: Backend = {
		userId: "user_1",
		pageSize: 5,
		vault: {
			async changes({ cursor }) {
				await wait();
				const [from = "0", since = "0"] = cursor?.split(".") ?? [];
				if (cursor && Number(from) !== epoch)
					throw problem(410, "sync_reset_required");
				const later = [...stored.values()]
					.filter((r) => r.seq > Number(since) && r.seq <= cut)
					.sort((a, b) => a.seq - b.seq);
				const page = later.slice(0, backend.pageSize);
				const at = page.at(-1)?.seq ?? Number(since);
				return {
					records: page.map(({ seq: _seq, ...record }) => record),
					cursor: `${epoch}.${at}`,
					hasMore: later.length > page.length,
				};
			},
			async writes({ writes }) {
				await wait();
				// What the server takes in one upload (services/vault validate.ts).
				const bytes = writes.reduce(
					(sum, { ciphertext }) =>
						sum + Math.floor(((ciphertext?.length ?? 0) * 3) / 4),
					0,
				);
				if (writes.length > VAULT_MAX_WRITES || bytes > VAULT_MAX_BATCH_BYTES)
					throw problem(400, "invalid_input");
				const next = new Map(stored);
				const conflictIds: string[] = [];
				for (const { baseVersion, ...w } of writes) {
					const old = stored.get(w.id);
					const version = baseVersion + 1;
					if (old?.version === version && old.ciphertext === w.ciphertext)
						continue;
					if ((old?.version ?? 0) !== baseVersion) conflictIds.push(w.id);
					next.set(w.id, { ...w, version, deletedAt: null, seq: ++seq });
				}
				if (conflictIds.length > 0)
					throw Object.assign(problem(409, "conflict"), {
						data: { conflictIds },
					});
				stored = next;
				return {};
			},
			async empty() {
				await wait();
				const removed = stored.size;
				stored = new Map();
				return { removed };
			},
		},
		async restore(records) {
			epoch++;
			stored = new Map(records.map((r) => [r.id, { ...r, seq: ++seq }]));
		},
		async damage(id, { key, nonce, raised, silent } = {}) {
			const old = stored.get(id) as Stored;
			const bytes = Buffer.from(old.ciphertext as string, "base64url");
			const at = key ? KEY_AT : nonce ? NONCE_AT : bytes.length - 1;
			bytes[at] = 255 - (bytes[at] as number);
			stored.set(id, {
				...old,
				version: old.version + (raised ? 1 : 0),
				ciphertext: bytes.toString("base64url"),
				seq: silent ? old.seq : ++seq,
			});
		},
		async hold() {
			cut = seq;
			return async () => {
				cut = Number.POSITIVE_INFINITY;
			};
		},
		settle: wait,
	};
	return backend;
}
