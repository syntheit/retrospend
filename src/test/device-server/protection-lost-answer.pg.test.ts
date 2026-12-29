/**
 * The answers that got lost or crossed while protection was turned on or off:
 * a cut connection, a second phone, a restored server
 * (protection-switch-support.ts).
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes, randomUUID } from "node:crypto";
import { signInSecret } from "@retrospend/crypto";
import { describe, expect, it, vi } from "vitest";
import { handleV1Request } from "~/server/api/v1/handler";
import { resetPasswordHash } from "~/server/services/account-security.service";
import { keyedCredential } from "~/server/services/auth/credential";
import {
	addKeys,
	secretOf,
} from "~/server/services/protection/switch-test-support";
import {
	lockCredential,
	removeKeySet,
} from "~/server/services/protection-keys/password-writes";
import { holdLock, holdLockForTwo, lockSetOf } from "~/test/locks";
import type { Marker } from "../../../packages/device-account/src/durable-part";
import { settleOn, turnOn } from "../../../packages/device-account/src/switch";
import type { TurnResult } from "../../../packages/device-account/src/turn";
import { confirmedIn } from "../../../packages/device-sync/src";
import { headId } from "../../../packages/device-sync/src/records";
import { call } from "../../server/api/v1/core/__tests__/harness";
import {
	newKnows,
	newTag,
	stage,
	turnOff as turnOffDirectly,
} from "../../server/api/v1/protection/__tests__/switch-phone";
import { protectedSmall } from "../../server/api/v1/protection/__tests__/switch-small";
import { adminDb, openTransactionsEnded } from "../pg-harness";
import {
	freeRequests,
	hostFor,
	type Net,
	openPhone,
	primitives,
	remote,
} from "./phone-kit";
import {
	on,
	rowsOnServer,
	sessionOf,
	staged,
	stateOf,
	switchSuite,
	world,
} from "./protection-switch-support";

switchSuite();

vi.mock("next/headers", () => ({
	headers: async () => new Headers(),
	cookies: async () => ({ get: () => undefined, getAll: () => [] }),
}));
vi.mock("~/env", async (importOriginal) => {
	const actual = await importOriginal<typeof import("~/env")>();
	return {
		...actual,
		env: new Proxy(actual.env, {
			get: (target, key) =>
				key === "ADVANCED_PROTECTION_ENABLED" ? true : Reflect.get(target, key),
		}),
	};
});

const EMPTIED = "DELETE /api/v1/vault";
/** The vault's head as the server has it. */
async function headOf({
	input,
}: Pick<Awaited<ReturnType<typeof world>>, "input">) {
	const keys = (await hostFor(input)).keys();
	if (!keys) throw new Error("The keys are locked");
	return adminDb.vaultRecord.findFirstOrThrow({
		where: { userId: input.userId, id: headId(primitives, keys) },
	});
}

describe("turning on", () => {
	it("a commit whose answer was lost is asked about, never sent as another one", async () => {
		const w = await world();
		const keys: (string | null)[] = [];
		let online = true;
		w.net.before = (request) => {
			if (!online) throw new TypeError("Network request failed");
			if (request.url.endsWith("/me/protection/on"))
				keys.push(request.headers.get("idempotency-key"));
		};
		w.net.after = (request) => {
			if (!request.url.endsWith("/me/protection/on")) return;
			if (keys.length === 2) online = false;
			throw new TypeError("Network request failed");
		};
		// It happened, and this phone cannot know: it says so and remembers.
		expect(await w.on()).toEqual({ ok: false, reason: "offline" });
		expect(new Set(keys).size).toBe(1);
		expect(w.marker()).toMatchObject({ flow: "on", sent: keys[0] });
		expect(await stateOf(w.userId)).toBe("ON");
		expect(await w.on()).toEqual({ ok: false, reason: "offline" });
		expect(w.marker()).toMatchObject({ flow: "on", sent: keys[0] });
		online = true;
		w.net.sent.length = 0;
		expect(await w.on()).toEqual({ ok: true });
		expect(w.net.sent).toEqual(["GET /api/v1/me"]);
	}, 240_000);

	it("a turn-on that was lost on the way stays noted until the vault was emptied, and then comes to nothing when it arrives late, though the same rows are there again under a head of the same version", async () => {
		const w = await world();
		let late: Request | undefined;
		w.net.before = (request) => {
			if (request.url.endsWith("/me/protection/on")) late ??= request.clone();
			if (late) throw new TypeError("Network request failed");
		};
		expect(await w.on()).toEqual({ ok: false, reason: "offline" });
		const lost = w.marker();
		expect(lost).toEqual({ flow: "on", sent: expect.any(String) });

		// The server says OFF, and it proves nothing: the head is still the one it named.
		const head = await headOf(w);
		w.net.sent.length = 0;
		w.net.before = (request) => {
			if (request.method === "DELETE")
				throw new TypeError("Network request failed");
		};
		expect(await w.on()).toEqual({ ok: false, reason: "offline" });
		expect(w.net.sent).not.toContain("POST /api/v1/vault/writes");
		expect(w.marker()).toEqual(lost);
		const rows = await rowsOnServer(w);

		// The next one gets as far as comparing the figures.
		w.net.before = undefined;
		const stop = new AbortController();
		expect(
			await w.on({
				signal: stop.signal,
				onProgress: ({ step }) => step === "verifying" && stop.abort(),
			}),
		).toEqual({ ok: false, reason: "failed", detail: "stopped" });
		expect(w.marker()).toBeNull();
		const now = await headOf(w);
		expect(now).toMatchObject({ id: head.id, version: head.version });
		expect(now.ciphertext).not.toEqual(head.ciphertext);
		const answer = await handleV1Request((late as unknown as Request).clone());
		expect(answer.status).toBe(409);
		expect(await answer.json()).toMatchObject({ reason: "stale" });
		expect(await stateOf(w.userId)).toBe("OFF");
		expect(await rowsOnServer(w)).toEqual(rows);
	}, 300_000);

	it.each([
		["DELETE", "/vault", "before"],
		["DELETE", "/vault", "after"],
		["POST", "/vault/writes", "before"],
		["POST", "/vault/writes", "after"],
		["POST", "/me/protection/on", "before"],
		["POST", "/me/protection/on", "after"],
	] as const)(
		"an app that is killed at %s %s, %s the server did it, turns on at the next try",
		async (method, path, when) => {
			const w = await world({ bare: true });
			let kept: Marker | null = null;
			let isDead = false;
			const marker = {
				get: async () => kept,
				// A dead app writes nothing down.
				set: async (next: Marker | null) => {
					if (!isDead) kept = next;
				},
			};
			const dies = (request: Request) => {
				isDead ||=
					request.method === method && request.url.endsWith(`/api/v1${path}`);
				if (isDead) throw new TypeError("Network request failed");
			};
			w.net[when] = dies;
			await w.on({ marker });
			expect(isDead).toBe(true);
			const isCommit = path === "/me/protection/on";
			expect(kept).toEqual({
				flow: "on",
				...(isCommit && { sent: expect.any(String) }),
			});
			const isOn = isCommit && when === "after";
			expect(await stateOf(w.userId)).toBe(isOn ? "ON" : "OFF");

			isDead = false;
			w.net[when] = undefined;
			await openTransactionsEnded();
			await freeRequests();
			expect(await w.on({ marker })).toEqual({ ok: true });
			expect(await stateOf(w.userId)).toBe("ON");
			const phone = await openPhone(w.input);
			expect(await phone.store.sync()).toMatchObject({
				status: "ok",
				issues: 0,
			});
		},
		120_000,
	);

	describe("a turn-on that was lost on the way, and nobody wants to turn on any more", () => {
		/** The run is over, the connection is back and its commit is still under way. */
		async function lost() {
			const w = await world();
			let late: Request | undefined;
			w.net.before = (request) => {
				if (request.url.endsWith("/me/protection/on")) late ??= request.clone();
				if (late) throw new TypeError("Network request failed");
			};
			expect(await w.on()).toEqual({ ok: false, reason: "offline" });
			expect(await w.settleOn()).toBe("retry");
			expect(w.marker()).toEqual({ flow: "on", sent: expect.any(String) });
			w.net.before = undefined;
			w.net.sent.length = 0;
			const arrives = () =>
				handleV1Request((late as unknown as Request).clone());
			return { w, arrives };
		}
		/** It comes to nothing when it arrives, and nothing on the phone waits for it. */
		async function isOver({ w, arrives }: Awaited<ReturnType<typeof lost>>) {
			expect(w.marker()).toBeNull();
			const answer = await arrives();
			expect(answer.status).toBeGreaterThanOrEqual(400);
			expect(answer.status).toBeLessThan(500);
			expect(await stateOf(w.userId)).toBe("OFF");
			return answer;
		}
		const hash = () => keyedCredential(signInSecret(randomBytes(32)));

		it("the vault is emptied, nothing else is sent, and turning on works later", async () => {
			const it = await lost();
			expect(await it.w.settleOn()).toBe("settled");
			expect(it.w.net.sent).toEqual([EMPTIED, "GET /api/v1/me"]);
			expect((await isOver(it)).status).toBe(409);
			expect(await it.w.on()).toEqual({ ok: true });
		}, 300_000);

		it("after a password reset by email took the keys", async () => {
			const it = await lost();
			const { userId } = it.w;
			await resetPasswordHash({
				userId,
				hashed: hash(),
				by: { kind: "email" },
				whenNoCredential: "not_found",
			});
			await it.w.signInAgain();
			expect(await it.w.settleOn()).toBe("settled");
			await isOver(it);
		}, 300_000);

		it("after another phone made new keys", async () => {
			const it = await lost();
			const { userId } = it.w;
			// What enable does with `replace`, over the same functions.
			await adminDb.$transaction(async (tx) => {
				await lockCredential(tx, userId);
				await removeKeySet(tx, userId);
				await tx.account.deleteMany({ where: { userId } });
			});
			await addKeys(userId);
			expect(await it.w.settleOn()).toBe("settled");
			await isOver(it);
		}, 300_000);

		it("with a vault that is gone, as after another phone turned it on and off", async () => {
			const it = await lost();
			await adminDb.vaultRecord.deleteMany({ where: { userId: it.w.userId } });
			expect(await it.w.settleOn()).toBe("settled");
			await isOver(it);
		}, 300_000);

		it("that landed meanwhile is followed: no word of the vault is lost", async () => {
			const { w, arrives } = await lost();
			expect((await arrives()).status).toBeLessThan(300);
			expect(await w.settleOn()).toBe("settled");
			expect(w.marker()).not.toBeNull();
			expect(w.net.sent).toEqual([EMPTIED]);
			// Even when it is at work by then, as the emptying waits for it.
			const other = await lost();
			const [landed, settled] = await holdLockForTwo(
				lockSetOf(other.w.userId),
				other.arrives,
				() => other.w.settleOn(),
			);
			expect(landed.status).toBeLessThan(300);
			expect(settled).toBe("settled");
			expect(other.w.marker()).not.toBeNull();
			await openTransactionsEnded();
			await freeRequests();
			const phone = await openPhone(other.w.input);
			expect((await phone.store.sync()).status).toBe("ok");
			expect(await phone.store.issues()).toEqual([]);
		}, 400_000);
	});

	it("another phone settles an old turn-on of its own after each upload of this one: three tries, then changed, and no row is touched", async () => {
		const w = await world();
		const theirs = await sessionOf(w.userId);
		const api = remote(() => theirs);
		const settle = async () => {
			let marker: Marker | null = { flow: "on", sent: "lost" };
			const settled = await settleOn({
				...(await w.parts({ api })),
				marker: {
					get: async () => marker,
					set: async (next) => {
						marker = next;
					},
				},
			});
			expect([settled, marker]).toEqual(["settled", null]);
		};
		expect(await w.on({ authKey: "A".repeat(43) })).toMatchObject({
			reason: "password",
		});
		const rows = await rowsOnServer(w);
		let isTheirs = true;
		w.net.after = async (request, response) => {
			if (isTheirs && request.url.endsWith("/vault/writes") && response.ok)
				await settle();
		};
		w.net.sent.length = 0;
		expect(await w.on()).toEqual({
			...{ ok: false, reason: "changed", detail: "conflict" },
			nothingSent: true,
		});
		expect(w.net.sent.filter((r) => r === EMPTIED)).toHaveLength(3);
		expect(w.marker()).toBeNull();
		expect(await stateOf(w.userId)).toBe("OFF");
		expect(await rowsOnServer(w)).toEqual(rows);
		isTheirs = false;
		await freeRequests();
		expect(await w.on()).toEqual({ ok: true });
	}, 300_000);

	it("another phone turned it on first: that one's session ends and its next try ends well; over the same session, the first does", async () => {
		const w = await world();
		const other = await sessionOf(w.userId);
		const theirApi = remote(() => other);
		const theirs = async () =>
			turnOn(
				await w.parts({
					api: theirApi,
					host: await hostFor({ ...w.input, api: theirApi }),
					marker: { get: async () => null, set: async () => undefined },
				}),
			);
		let turned: TurnResult | undefined;
		w.net.before = async (request) => {
			if (request.url.endsWith("/me/protection/on") && !turned)
				turned = await theirs();
		};
		const cut = await w.on();
		expect(turned).toEqual({ ok: true });
		// Signed out by it: the app goes to sign-in, and nothing is said of a budget.
		expect(cut).toEqual({
			ok: false,
			reason: "failed",
			detail: "unauthenticated",
		});
		expect(w.marker()).toBeNull();
		await w.signInAgain();
		w.net.sent.length = 0;
		expect(await w.on()).toEqual({ ok: true });
		expect(w.net.sent).toEqual(["GET /api/v1/me"]);

		// The same with one session on both, as after a restored backup: conflict.
		const twin = await world();
		let first: TurnResult | undefined;
		twin.net.before = async (request) => {
			if (!request.url.endsWith("/me/protection/on") || first) return;
			first = { ok: false, reason: "failed" };
			first = await twin.on({
				marker: { get: async () => null, set: async () => undefined },
			});
		};
		expect(await twin.on()).toEqual({ ok: true });
		expect(first).toEqual({ ok: true });
		expect(await stateOf(twin.userId)).toBe("ON");
	}, 300_000);
});

describe("turning off, and the export", () => {
	it("another phone turned it off first: ends well, and never drops what only this one has", async () => {
		const w = await on();
		const other = await openPhone(w.input);
		await other.store.sync();
		let first: TurnResult | undefined;
		w.net.before = async (request) => {
			if (!request.url.endsWith("/me/protection/off") || first) return;
			first = { ok: false, reason: "failed" };
			first = await w.off(
				{ marker: { get: async () => null, set: async () => undefined } },
				other,
			);
		};
		expect(await w.off()).toEqual({ ok: true });
		expect(first).toEqual({ ok: true });
		expect(await stateOf(w.userId)).toBe("OFF");

		// A third phone, signed in again since, with a write nobody else has.
		await w.signInAgain();
		expect(await w.off({ unsent: async () => 1 })).toEqual({
			ok: false,
			reason: "unsent_changes",
		});
		expect(await w.off({ authKey: null })).toEqual({
			ok: false,
			reason: "password",
		});
		expect(await w.off()).toEqual({ ok: true });
	}, 300_000);

	it("a server restored from before protection was on says OFF and has nothing: the phone gives up nothing", async () => {
		const w = await on();
		await adminDb.vaultRecord.deleteMany({ where: { userId: w.userId } });
		await adminDb.user.update({
			where: { id: w.userId },
			data: { protectionState: "OFF" },
		});
		expect(await adminDb.expense.count({ where: { userId: w.userId } })).toBe(
			0,
		);
		expect(await w.off()).toEqual({ ok: false, reason: "server_incomplete" });
		expect(await w.settle()).toBeNull();
	}, 240_000);

	/** Loses the commit's request, or only its answer, and the connection with it. */
	function cut(net: Net, lost: "request" | "answer") {
		let late: Request | undefined;
		const isCommit = (r: Request) => r.url.endsWith("/me/protection/off");
		net.before = (request) => {
			if (lost === "request" && isCommit(request)) late ??= request.clone();
			if (late) throw new TypeError("Network request failed");
		};
		net.after = (request) => {
			if (!isCommit(request)) return;
			late = request;
			throw new TypeError("Network request failed");
		};
		return {
			online() {
				net.before = undefined;
				net.after = undefined;
			},
			/** The request that was lost reaches the server after all. */
			arrives: () => handleV1Request((late as Request).clone()),
		};
	}
	const write = (phone: Awaited<ReturnType<typeof openPhone>>, title: string) =>
		phone.store.write({
			key: randomUUID(),
			route: ["expenses", "create"],
			input: { title, amount: "10", currency: "ARS", date: "2026-12-01" },
			at: new Date().toISOString(),
			seed: "s".repeat(43),
		});

	it("a commit that never arrived: the phone goes on once the head is raised, and the old commit is refused when it comes late", async () => {
		const w = await on();
		const connection = cut(w.net, "request");
		expect(await w.off()).toEqual({ ok: false, reason: "offline" });
		expect(w.marker()?.sent).toBeDefined();
		expect(await w.settle()).toBeNull();
		connection.online();
		expect(await w.settle()).toBe("on");

		expect((await write(w.phone, "After it")).ok).toBe(true);
		expect((await w.phone.store.sync()).status).toBe("ok");
		const late = await connection.arrives();
		expect(late.status).toBe(409);
		expect(await late.json()).toMatchObject({
			code: "protection_rows_changed",
		});
		expect(await stateOf(w.userId)).toBe("ON");
	}, 300_000);

	it("a commit that never arrived, and a server restored since: the head is raised to the very version it named, and it is refused all the same", async () => {
		const w = await on();
		const backup = await adminDb.vaultRecord.findMany({
			where: { userId: w.userId },
		});
		expect((await write(w.phone, "Lost in the restore")).ok).toBe(true);
		expect((await w.phone.store.sync()).status).toBe("ok");
		const connection = cut(w.net, "request");
		expect(await w.off()).toEqual({ ok: false, reason: "offline" });
		const named = await headOf(w);
		connection.online();

		await adminDb.vaultRecord.deleteMany({ where: { userId: w.userId } });
		for (const data of backup) await adminDb.vaultRecord.create({ data });
		// The feed answers 410 to a cursor cut under another key set.
		await adminDb.$executeRaw`
			UPDATE "protection_key_set" SET "createdAt" = "createdAt" + interval '1 second'
			WHERE "userId" = ${w.userId}`;
		await openTransactionsEnded();
		// What the restore took is the person's to decide on; the doubt is over.
		expect(await w.settle()).toBe("on");
		const raised = await headOf(w);
		expect(raised).toMatchObject({ id: named.id, version: named.version });
		expect(raised.ciphertext).not.toEqual(named.ciphertext);
		expect(await w.phone.store.issues()).toMatchObject([{ kind: "set_aside" }]);

		const late = await connection.arrives();
		expect(late.status).toBe(409);
		expect(await stateOf(w.userId)).toBe("ON");
	}, 300_000);

	it("a commit whose answer was lost: the phone that sent it follows, and so does a second one", async () => {
		const w = await on();
		const second = await openPhone(w.input);
		await second.store.sync();
		const connection = cut(w.net, "answer");
		expect(await w.off()).toEqual({ ok: false, reason: "offline" });
		connection.online();
		expect(await stateOf(w.userId)).toBe("OFF");
		expect(await w.settle()).toBe("off");
		await w.signInAgain();
		expect(await w.off({}, second)).toEqual({ ok: true });
	}, 300_000);

	it("a connection lost while the rows go back leaves none of them on the server once it is there again", async () => {
		const w = await on();
		let pages = 0;
		w.net.before = (request) => {
			if (request.url.endsWith("/protection/off/rows")) pages++;
			// What was left before is asked away first, then one page gets there.
			if (pages > 2) throw new TypeError("Network request failed");
		};
		expect(await w.off()).toEqual({ ok: false, reason: "offline" });
		expect(await staged(w.userId)).toBeGreaterThan(0);
		await w.clean();
		expect(await staged(w.userId)).toBeGreaterThan(0);
		w.net.before = undefined;
		await w.clean();
		expect(await staged(w.userId)).toBe(0);
	}, 300_000);

	it("a commit whose answer was lost, and protection on again since: the phone goes on in the new vault only on its receipt", async () => {
		const w = await on();
		const connection = cut(w.net, "answer");
		expect(await w.off()).toEqual({ ok: false, reason: "offline" });
		connection.online();
		expect(await stateOf(w.userId)).toBe("OFF");
		// The marker is this phone's; the one that turns it on has its own.
		const own = { get: async () => null, set: async () => undefined };
		await adminDb.$executeRaw`DELETE FROM "api_rate_limit"`;
		expect(await w.on({ marker: own })).toEqual({ ok: true });
		await openTransactionsEnded();

		const receipts = await adminDb.protectionReceipt.findMany({
			where: { userId: w.userId },
		});
		await adminDb.protectionReceipt.deleteMany({ where: { userId: w.userId } });
		const rows = (await confirmedIn(w.phone.host, w.phone.cache)).rows.length;
		expect(await w.settle()).toBeNull();
		expect((await confirmedIn(w.phone.host, w.phone.cache)).rows).toHaveLength(
			rows,
		);
		await adminDb.protectionReceipt.createMany({ data: receipts });
		expect(await w.settle()).toBe("on");
		let status = "";
		for (let i = 0; i < 5 && status !== "ok"; i++)
			({ status } = await w.phone.store.sync());
		expect(status).toBe("ok");
		expect((await write(w.phone, "In the new period")).ok).toBe(true);
		expect((await w.phone.store.sync()).status).toBe("ok");
	}, 400_000);

	it("a second turn-off never forgets the first: its commit comes to nothing when it arrives late", async () => {
		const w = await on();
		const connection = cut(w.net, "request");
		expect(await w.off()).toEqual({ ok: false, reason: "offline" });
		connection.online();
		// The second one gets as far as giving the rows back.
		w.net.before = (request) => {
			if (request.method === "POST" && request.url.endsWith("/off/rows"))
				throw new TypeError("Network request failed");
		};
		// It settled the first one before it began, so it can say that nothing was sent.
		expect(await w.off()).toEqual({
			ok: false,
			nothingSent: true,
			reason: "offline",
		});
		w.net.before = undefined;
		expect(w.marker()).toBeNull();
		expect((await write(w.phone, "In between")).ok).toBe(true);
		expect((await connection.arrives()).status).toBe(409);
		expect(await stateOf(w.userId)).toBe("ON");
	}, 300_000);

	it("off, on and off again while a phone was away: it holds its own changes, follows each period only on its receipt, and loses nothing", async () => {
		const w = await on();
		const away = await openPhone(w.input);
		await away.store.sync();
		expect((await write(away, "Made while away")).ok).toBe(true);
		const receipts = async () =>
			(await w.input.api.protection.state()).receipts;
		const titles = async (phone: typeof away) => {
			const outcome = await phone.store.read({
				route: ["expenses", "list"],
				input: { limit: 200, filter: "range=all" },
			});
			return outcome.ok
				? (outcome.value as { items: { title: string }[] }).items.map(
						(e) => e.title,
					)
				: [];
		};
		const before = (await titles(away)).length;

		expect(await w.off()).toEqual({ ok: true });
		await adminDb.$executeRaw`DELETE FROM "api_rate_limit"`;
		expect(await w.on()).toEqual({ ok: true });
		await openTransactionsEnded();
		// ON, but of another period: nothing goes in or out before the proof.
		expect(await away.store.sync()).toMatchObject({ otherPeriod: true });
		expect(await titles(away)).toHaveLength(before);
		expect(await away.store.period.startOver([])).toBe(false);
		expect(await titles(away)).toHaveLength(before);

		const later = await openPhone(w.input);
		await later.store.sync();
		expect(await w.off({}, later)).toEqual({ ok: true });
		// OFF again: the receipt of its own period is still there, among others.
		const given = await receipts();
		expect(given).toHaveLength(2);
		expect(await away.store.period.fits(given)).toBe(true);
		expect(await away.store.period.fits(given.slice(0, 1))).toBe(false);

		await adminDb.$executeRaw`DELETE FROM "api_rate_limit"`;
		expect(await w.on()).toEqual({ ok: true });
		await openTransactionsEnded();
		expect(await away.store.period.startOver(await receipts())).toBe(true);
		let status = "";
		for (let i = 0; i < 5 && status !== "ok"; i++)
			({ status } = await away.store.sync());
		expect(status).toBe("ok");
		expect(await titles(away)).toHaveLength(before);
		expect(
			(await titles(away)).filter((t) => t === "Made while away"),
		).toHaveLength(1);
		await openTransactionsEnded();
		const fresh = await openPhone(w.input);
		await fresh.store.sync();
		expect(await titles(fresh)).toContain("Made while away");
	}, 400_000);
});

describe("turning off", () => {
	it("a phone waits while an earlier turn-off of its account is at work, and then goes on", async () => {
		const p = await on();
		// Another account, whose turn-off holds the line.
		const other = await protectedSmall();
		await stage(other.phone, other.rows);
		// Requests sent while the lock is held must not count as inside its transaction.
		const asRequest = AsyncLocalStorage.snapshot();
		const headers = await sessionOf(p.userId);
		// A turn-off of this account whose answer nobody waits for any more. It
		// is refused when its turn comes: it names rows that nothing staged.
		const lost = () =>
			call("/me/protection/off", {
				method: "POST",
				headers,
				idempotent: true,
				body: {
					authKey: secretOf(p.userId),
					head: { id: randomUUID(), version: 1, seal: "A".repeat(32) },
					digest: "A".repeat(43),
					receipt: { head: 1, tag: newTag(), knows: newKnows() },
				},
			});
		const answers: number[] = [];
		// The earlier one arrives just before the phone's own commit.
		p.net.before = async (request) => {
			if (!request.url.endsWith("/me/protection/off") || earlier) return;
			earlier = asRequest(lost);
			await new Promise((r) => setTimeout(r, 1_000));
		};
		p.net.after = (request, response) => {
			if (request.url.endsWith("/me/protection/off"))
				answers.push(response.status);
		};
		let earlier: Promise<Response> | undefined;
		let mine: Promise<TurnResult> | undefined;
		const first = await holdLock(
			(tx) =>
				tx.$queryRaw`SELECT 1 FROM "user" WHERE "id" = ${other.userId} FOR NO KEY UPDATE`,
			async () => {
				mine = asRequest(() => p.off());
				for (let i = 0; i < 600 && answers.length === 0; i++)
					await new Promise((r) => setTimeout(r, 100));
				expect(answers[0]).toBe(409);
			},
			() => turnOffDirectly(other.phone, other.rows),
		);
		expect(first.status).toBe(200);
		expect((await earlier)?.status).toBe(409);
		expect(await mine).toEqual({ ok: true });
		expect(answers.at(-1)).toBe(200);
		expect(await stateOf(p.userId)).toBe("OFF");
	}, 240_000);
});
