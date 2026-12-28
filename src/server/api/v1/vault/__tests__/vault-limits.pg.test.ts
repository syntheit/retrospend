/**
 * What bounds POST /api/v1/vault/writes (E2EE F7b): the body cap before the
 * body is parsed (a declared length and a streamed one), a full legitimate
 * batch (10,000 writes, just under 24 MiB of ciphertext) going through, an
 * all-conflict full batch finishing inside the transaction timeout, and the
 * per-account write limit.
 */
import {
	contract,
	VAULT_MAX_BATCH_BYTES,
	VAULT_MAX_WRITES,
} from "@retrospend/api-contract";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { SECURITY_HEADERS } from "~/lib/security-headers";
import { resolvePrincipal } from "~/server/services/api-v1/principal.service";
import { until } from "~/server/services/sync/sync-test-support";
import { VAULT_WRITE_TIMEOUT_MS } from "~/server/services/vault/vault-api.service";
import { vaultRowsOf } from "~/server/services/vault/vault-db-support";
import {
	contextOf,
	type Sealer,
	sealer,
	writeOf,
} from "~/server/services/vault/vault-test-support";
import {
	answerV1,
	asKey,
	BASE,
	expectProblem,
} from "../../core/__tests__/harness";
import { RATE_LIMITS, tokenKey } from "../../rate-limit";
import { VAULT_WRITES_BODY_LIMIT } from "../body-limit";
import { VAULT_WRITE_LIMIT, vaultWriteKey } from "../index";
import {
	accountWithKeys,
	adminDb,
	cleanUpVaultTests,
	expectBody,
	ipFor,
	mobileHeaders,
	type Page,
	post,
	pull,
	toWire,
	webHeaders,
} from "./vault-route-support";

vi.mock("next/headers", () => ({
	headers: async () => new Headers(),
	cookies: async () => ({ get: () => undefined }),
}));

let seal: Sealer;
beforeAll(async () => {
	seal = await sealer();
});
afterAll(cleanUpVaultTests);

/** 10,000 records of this many sealed bytes fit 24 MiB (10,000 x 2490 = 24,900,000 of 25,165,824). */
const FULL_RECORD_BYTES = 58 + 38 * 64;

/** The note length whose sealed record is exactly `bytes` long (sealed size does not depend on the place). */
function noteLengthFor(seal: Sealer, bytes: number): number {
	const probe = contextOf("u", "probe", 0);
	for (let note = bytes - 160; note < bytes; note++)
		if (seal(probe, { note: "x".repeat(note) }).length === bytes) return note;
	throw new Error("no note length seals to that size");
}

function fullBatch(
	userId: string,
	ids: (i: number) => string,
	base: number,
	note: number,
) {
	return Array.from({ length: VAULT_MAX_WRITES }, (_, i) =>
		toWire(
			writeOf(seal, userId, ids(i), base, {
				record: { note: "x".repeat(note) },
			}),
		),
	);
}

/** A POST to the route with a hand-made body and headers, to control what is declared. */
async function rawPost(
	headers: Record<string, string>,
	body: BodyInit,
	extra: Record<string, string> = {},
	key = crypto.randomUUID(),
) {
	return answerV1(
		new Request(`${BASE}/vault/writes`, {
			method: "POST",
			headers: {
				...headers,
				"content-type": "application/json",
				"idempotency-key": key,
				...extra,
			},
			body,
			duplex: "half",
		} as RequestInit),
	);
}

/** A body with no declared length, and how much of it was asked for. */
function streamed(bytes: number) {
	const chunk = new TextEncoder().encode(" ".repeat(1024 * 1024));
	let given = 0;
	const body = new ReadableStream<Uint8Array>(
		{
			pull(controller) {
				if (given >= bytes) return controller.close();
				given += chunk.byteLength;
				controller.enqueue(chunk);
			},
		},
		{ highWaterMark: 0 },
	);
	return { body, given: () => given };
}

describe("who may send a body", () => {
	it("refuses a caller with no session or the wrong scope without reading a byte", async () => {
		const id = await accountWithKeys();
		const stranger = streamed(VAULT_WRITES_BODY_LIMIT);
		const res = await rawPost(ipFor(70), stranger.body);
		await expectProblem(res, 401, "unauthenticated");
		expect(stranger.given()).toBe(0);
		const key = await asKey(id, ["read"]);
		const limited = streamed(VAULT_WRITES_BODY_LIMIT);
		await expectProblem(
			await rawPost({ ...ipFor(70), ...key }, limited.body),
			403,
			"missing_scope",
		);
		expect(limited.given()).toBe(0);
	});

	it("refuses a write from another site, and an account or an address over its limit, without reading a byte", async () => {
		const id = await accountWithKeys();
		const phone = await mobileHeaders(id, 73);
		const foreign = streamed(VAULT_WRITES_BODY_LIMIT);
		await expectProblem(
			await rawPost(
				{ ...(await webHeaders(id, 73)), "sec-fetch-site": "cross-site" },
				foreign.body,
			),
			403,
			"forbidden",
		);
		expect(foreign.given()).toBe(0);
		const full = async (key: string, count: number) => {
			await adminDb.apiRateLimit.deleteMany({ where: { key } });
			// A minute ahead, so the window cannot end during the test.
			const windowStart = new Date(Date.now() + 60_000);
			await adminDb.apiRateLimit.create({ data: { key, windowStart, count } });
		};
		const caller = await resolvePrincipal(new Headers(phone));
		if (!caller.ok) throw new Error("not signed in");
		for (const [key, { limit }] of [
			[vaultWriteKey(id), VAULT_WRITE_LIMIT],
			[tokenKey(caller.principal), RATE_LIMITS.perToken],
			["ip:198.51.100.73", RATE_LIMITS.perIp],
		] as const) {
			await full(key, limit);
			const body = streamed(VAULT_WRITES_BODY_LIMIT);
			const res = await rawPost(phone, body.body);
			await expectProblem(res.clone(), 429, "rate_limited");
			expect(Number(res.headers.get("retry-after")), key).toBeGreaterThan(0);
			expect(body.given(), key).toBe(0);
			// One below it still goes through.
			await full(key, limit - 1);
			const last = await rawPost(phone, JSON.stringify({ writes: [] }));
			expect(last.status, key).not.toBe(429);
			await adminDb.apiRateLimit.deleteMany({ where: { key } });
		}
	});

	it("carries the headers the proxy would have set for every method on the path", async () => {
		for (const method of ["GET", "PUT", "DELETE", "PATCH", "HEAD"]) {
			const res = await answerV1(
				new Request(`${BASE}/vault/writes`, { method, headers: ipFor(74) }),
			);
			expect(Object.fromEntries(res.headers), method).toMatchObject(
				Object.fromEntries(
					Object.entries(SECURITY_HEADERS).map(([k, v]) => [
						k.toLowerCase(),
						v,
					]),
				),
			);
		}
	});

	it("counts the refused by address, so nobody can keep guessing", async () => {
		await adminDb.apiRateLimit.create({
			data: {
				key: "ip:198.51.100.71",
				// A minute ahead, so the window cannot end during the test.
				windowStart: new Date(Date.now() + 60_000),
				count: RATE_LIMITS.perIp.limit,
			},
		});
		const body = streamed(1);
		await expectProblem(
			await rawPost(ipFor(71), body.body),
			429,
			"rate_limited",
		);
	});

	it("stops reading at the cap, and carries the headers the proxy would have set", async () => {
		const id = await accountWithKeys();
		const big = streamed(4 * VAULT_WRITES_BODY_LIMIT);
		const res = await rawPost(await mobileHeaders(id, 72), big.body);
		await expectProblem(res.clone(), 413, "payload_too_large");
		expect(big.given()).toBeLessThan(VAULT_WRITES_BODY_LIMIT + 4 * 1024 * 1024);
		expect(Object.fromEntries(res.headers)).toMatchObject(
			Object.fromEntries(
				Object.entries(SECURITY_HEADERS).map(([k, v]) => [k.toLowerCase(), v]),
			),
		);
	});
});

describe("the body cap", () => {
	it("refuses a declared length over the cap with 413 before anything runs", async () => {
		const id = await accountWithKeys();
		const headers = await mobileHeaders(id, 60);
		const key = "cap-declared";
		const res = await rawPost(
			headers,
			"{}",
			{ "content-length": String(VAULT_WRITES_BODY_LIMIT + 1) },
			key,
		);
		await expectProblem(res, 413, "payload_too_large");
		// No credential check, no idempotency row, no write.
		expect(
			await adminDb.idempotencyKey.count({ where: { userId: id, key } }),
		).toBe(0);
		expect(await vaultRowsOf(id)).toEqual([]);
	});

	it("cuts off a streamed body that never declares a length, with 413", async () => {
		const id = await accountWithKeys();
		const headers = await mobileHeaders(id, 61);
		const key = "cap-chunked";
		const chunk = new TextEncoder().encode(
			`{"writes":[${"0".repeat(1024 * 1024)}`,
		);
		let sent = 0;
		const body = new ReadableStream<Uint8Array>({
			pull(controller) {
				if (sent > VAULT_WRITES_BODY_LIMIT) controller.close();
				else {
					sent += chunk.byteLength;
					controller.enqueue(chunk);
				}
			},
		});
		const res = await rawPost(headers, body, {}, key);
		await expectProblem(res, 413, "payload_too_large");
		expect(
			await adminDb.idempotencyKey.count({ where: { userId: id, key } }),
		).toBe(0);
		expect(await vaultRowsOf(id)).toEqual([]);
	});

	it("never stores a streamed body over the cap even when its start is a valid batch", async () => {
		const id = await accountWithKeys();
		const headers = await mobileHeaders(id, 64);
		const key = "cap-valid-prefix";
		const enc = new TextEncoder();
		const valid = JSON.stringify({
			writes: [toWire(writeOf(seal, id, "prefix-1", 0))],
		});
		// The batch is complete JSON; whitespace after it is still JSON, so a
		// parser handed the prefix alone would accept it.
		const head = enc.encode(valid);
		const pad = enc.encode(" ".repeat(1024 * 1024));
		let sent = 0;
		const body = new ReadableStream<Uint8Array>({
			pull(controller) {
				if (sent === 0) {
					sent += head.byteLength;
					controller.enqueue(head);
				} else if (sent > VAULT_WRITES_BODY_LIMIT) controller.close();
				else {
					sent += pad.byteLength;
					controller.enqueue(pad);
				}
			},
		});
		const res = await rawPost(headers, body, {}, key);
		await expectProblem(res, 413, "payload_too_large");
		expect(
			await adminDb.idempotencyKey.count({ where: { userId: id, key } }),
		).toBe(0);
		expect(await vaultRowsOf(id)).toEqual([]);
	});

	it("leaves the cap to this route only: another JSON route takes a body of the same size", async () => {
		const id = await accountWithKeys();
		const headers = await mobileHeaders(id, 62);
		const res = await answerV1(
			new Request(`${BASE}/me/consent`, {
				method: "POST",
				headers: {
					...headers,
					"content-type": "application/json",
					"idempotency-key": "other-json",
				},
				body: JSON.stringify({
					junk: "x".repeat(VAULT_WRITES_BODY_LIMIT + 10),
				}),
			}),
		);
		// Whatever it answers, it is not the vault's 413.
		expect(res.status).not.toBe(413);
	});

	it("accepts a full batch: 10,000 writes, just under 24 MiB of ciphertext, and returns every record", async () => {
		const id = await accountWithKeys();
		const headers = await mobileHeaders(id, 63);
		const note = noteLengthFor(seal, FULL_RECORD_BYTES);
		const writes = fullBatch(
			id,
			(i) => `full-${String(i).padStart(5, "0")}`,
			0,
			note,
		);
		const size = JSON.stringify({ writes }).length;
		const ciphertextBytes = writes.reduce(
			(n, w) => n + Buffer.from(w.ciphertext as string, "base64url").length,
			0,
		);
		expect(ciphertextBytes).toBeGreaterThan(24_800_000);
		expect(ciphertextBytes).toBeLessThanOrEqual(VAULT_MAX_BATCH_BYTES);
		// A real full batch is close to the cap and under it.
		expect(size).toBeGreaterThan(34_000_000);
		expect(size).toBeLessThan(VAULT_WRITES_BODY_LIMIT);

		const started = Date.now();
		const res = await post(headers, writes);
		const took = Date.now() - started;
		expect(took).toBeLessThan(VAULT_WRITE_TIMEOUT_MS);
		const out = await expectBody<{
			results: { id: string; version: number }[];
		}>(res, contract.vault.writes);
		expect(out.results).toHaveLength(VAULT_MAX_WRITES);
		expect(out.results.every((r) => r.version === 1)).toBe(true);
		expect((await vaultRowsOf(id)).length).toBe(VAULT_MAX_WRITES);

		// Pulled back in pages of 1000, every byte as sent.
		const got = new Map<string, string | null>();
		let cursor: string | undefined;
		// The pull waits for every older transaction of the whole server, and the
		// race tests beside this file hold theirs for many seconds. Asked twice a
		// second, so the wait stays under the limit of requests.
		await until(
			async () => {
				await new Promise((resolve) => setTimeout(resolve, 500));
				return (await pull(headers, "?limit=1000")).records.length;
			},
			(n) => n === 1000,
			60_000,
		);
		for (let guard = 0; guard < 20; guard++) {
			const page: Page = await pull(
				headers,
				cursor
					? `?limit=1000&cursor=${encodeURIComponent(cursor)}`
					: "?limit=1000",
			);
			for (const r of page.records) got.set(r.id, r.ciphertext);
			cursor = page.cursor;
			if (!page.hasMore) break;
		}
		expect(got.size).toBe(VAULT_MAX_WRITES);
		for (const w of writes) expect(got.get(w.id)).toBe(w.ciphertext);
	}, 120_000);

	it("finishes an all-conflict full batch inside the transaction timeout, with every id listed", async () => {
		const id = await accountWithKeys();
		const headers = await mobileHeaders(id, 64);
		const note = noteLengthFor(seal, FULL_RECORD_BYTES);
		const ids = (i: number) => `clash-${String(i).padStart(5, "0")}`;
		expect((await post(headers, fullBatch(id, ids, 0, note))).status).toBe(200);

		// The same ids at base 0 again, with other bytes: each one is a conflict, none a replay.
		const again = fullBatch(id, ids, 0, note - 1);
		const started = Date.now();
		const res = await post(headers, again);
		const took = Date.now() - started;
		await expectProblem(res.clone(), 409, "conflict");
		expect((await res.json()).conflictIds).toHaveLength(VAULT_MAX_WRITES);
		expect(took).toBeLessThan(VAULT_WRITE_TIMEOUT_MS);
		// Nothing changed: still version 1 everywhere.
		expect((await vaultRowsOf(id)).every((r) => r.version === 1)).toBe(true);

		// The same batch over the rows as they are, then again as a lost answer is retried.
		const next = fullBatch(id, ids, 1, note);
		for (const name of ["update", "replay"]) {
			const from = Date.now();
			expect((await post(headers, next)).status, name).toBe(200);
			expect(Date.now() - from, name).toBeLessThan(VAULT_WRITE_TIMEOUT_MS);
			const rows = await vaultRowsOf(id);
			expect(rows.every((r) => r.version === 2)).toBe(true);
		}
	}, 120_000);
});

describe("the write limit", () => {
	it("allows the configured batches a minute per account, then answers 429 with Retry-After", async () => {
		const id = await accountWithKeys();
		const headers = await mobileHeaders(id, 65);
		// The limiter counts in fixed minute windows read from the clock, so on a
		// slow run the batches could straddle a boundary and the count would reset.
		// Pin the clock to the middle of the current window (only Date, so I/O timers run).
		const { windowMs } = VAULT_WRITE_LIMIT;
		const mid = Math.floor(Date.now() / windowMs) * windowMs + windowMs / 2;
		vi.useFakeTimers({ toFake: ["Date"], now: mid });
		try {
			for (let i = 0; i < VAULT_WRITE_LIMIT.limit; i++) {
				const res = await post(headers, [
					toWire(writeOf(seal, id, `rl-${i}`, 0)),
				]);
				expect(res.status, `write ${i}`).toBe(200);
			}
			const res = await post(headers, [
				toWire(writeOf(seal, id, "rl-over", 0)),
			]);
			await expectProblem(res.clone(), 429, "rate_limited");
			// Pinned at the middle of the window: the wait is exactly the other half.
			expect(Number(res.headers.get("retry-after"))).toBe(windowMs / 2000);
		} finally {
			vi.useRealTimers();
		}
		expect((await vaultRowsOf(id)).length).toBe(VAULT_WRITE_LIMIT.limit);
		// Another account is not held back by it.
		const other = await accountWithKeys();
		const ok = await post(await mobileHeaders(other, 66), [
			toWire(writeOf(seal, other, "rl-0", 0)),
		]);
		expect(ok.status).toBe(200);
		// Reads are not counted against it.
		expect((await pull(headers)).records).toBeDefined();
	}, 60_000);
});
