/**
 * What makes two runs of the parity scenario equal. Ids and stamps a call
 * makes are the same on both sides (seeded UUIDs, one frozen clock) but for
 * cuids, which each side makes its own way: they are numbered in the order
 * they first show. A signed token is compared by what it signs.
 */
import { isSeeded } from "./seeded-ids";

const CUID = /\bc[0-9a-z]{24,25}\b/g;
const TOKEN = /^([\w-]{40,})\.[0-9a-f]{64}$/;

/**
 * Digests a setup's undo token holds over whole rows, some with a cuid for
 * their key. Undoing the setup on the same side proves each one.
 */
const DIGESTED_ROWS = new Set([
	"book_period",
	"budget_member",
	"envelope_category",
]);

/** Rewrites one side's values into what both sides must share. */
export function normalizer(known: ReadonlySet<string>) {
	const made = new Map<string, string>();
	const text = (v: string): unknown => {
		const token = TOKEN.exec(v);
		if (token)
			return {
				token: walk(
					JSON.parse(
						Buffer.from(token[1] as string, "base64url").toString("utf8"),
					),
				),
			};
		if (v.startsWith('{"')) return { json: walk(JSON.parse(v)) };
		return v.replace(CUID, (id) => {
			if (known.has(id) || isSeeded(id)) return id;
			if (!made.has(id)) made.set(id, `made#${made.size}`);
			return made.get(id) as string;
		});
	};
	const walk = (v: unknown): unknown => {
		if (typeof v === "string") return text(v);
		if (Array.isArray(v)) return v.map(walk);
		if (!v || typeof v !== "object") return v;
		return Object.fromEntries(
			Object.keys(v)
				.sort()
				.map((k) => [
					k,
					// A signature over a payload that has this side's cuids in it.
					k === "sig" || DIGESTED_ROWS.has(k)
						? "-"
						: walk((v as Record<string, unknown>)[k]),
				]),
		);
	};
	return walk;
}

/** Every cuid in a value: the ids that were there before a run. */
export const cuidsIn = (value: unknown): Set<string> =>
	new Set(JSON.stringify(value).match(CUID) ?? []);

const MOST_SHOWN = 6;

/** Where two values differ, as `path: server | phone`. */
export function differences(
	server: unknown,
	phone: unknown,
	path = "",
	out: string[] = [],
): string[] {
	if (out.length >= MOST_SHOWN) return out;
	if (
		server &&
		phone &&
		typeof server === "object" &&
		typeof phone === "object"
	) {
		const [a, b] = [server, phone] as Record<string, unknown>[];
		for (const k of new Set([...Object.keys(a ?? {}), ...Object.keys(b ?? {})]))
			differences(a?.[k], b?.[k], `${path}.${k}`, out);
	} else if (server !== phone)
		out.push(
			`${path}: server ${JSON.stringify(server)?.slice(0, 160)} | phone ${JSON.stringify(phone)?.slice(0, 160)}`,
		);
	return out;
}
