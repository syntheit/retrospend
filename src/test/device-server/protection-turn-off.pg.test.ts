/**
 * Turning protection off as the phone does it, and the export, end to end
 * (protection-switch-support.ts).
 */

import { randomUUID } from "node:crypto";
import { callOn } from "@retrospend/api-client";
import { describe, expect, it, vi } from "vitest";
import { holdLock } from "~/test/locks";
import {
	personalReads,
	type Read,
} from "../../../packages/device-account/src/reads";
import type { OnParts } from "../../../packages/device-account/src/switch";
import type { Receipt } from "../../../packages/device-sync/src";
import { adminDb, openTransactionsEnded } from "../pg-harness";
import { onOneDay } from "./one-day";
import { freeRequests, openPhone } from "./phone-kit";
import {
	on,
	PROFILE,
	rowsOnServer,
	staged,
	stateOf,
	switchSuite,
	textOf,
	type world,
	zoneOf,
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

describe("turning off, and the export", () => {
	/** The server's answer to each of these, as an ordinary client gets it. */
	async function answersOf(
		w: Awaited<ReturnType<typeof world>>,
		reads: readonly Read[],
	) {
		await adminDb.$executeRaw`DELETE FROM "api_rate_limit"`;
		const answers = new Map<string, unknown>();
		for (const { route, input, leaveOut = [] } of reads) {
			const answer = await callOn(w.input.api)(route.split("."), input, {
				context: {},
			}).then(
				(value) => ({ value }),
				(error: { code?: string }) => ({ refused: error.code }),
			);
			const { value } = answer as { value?: Record<string, unknown> };
			for (const field of leaveOut) delete value?.[field];
			// Turning off stores an account's picture again, at another address.
			const plain = JSON.parse(JSON.stringify(answer), (_key, v) =>
				v?.kind === "IMAGE" ? { kind: v.kind } : v,
			);
			answers.set(`${route} ${JSON.stringify(input) ?? ""}`, plain);
		}
		return answers;
	}
	/** What the server answers whether protection is on or not: each person's balance, each project's total. */
	async function sharedReads(
		w: Awaited<ReturnType<typeof world>>,
	): Promise<Read[]> {
		const { api } = w.input;
		const people = await api.people.list({});
		const projects = await api.projects.list({});
		const found = (value: unknown, is: (row: object) => boolean) => {
			const rows = new Map<string, Record<string, unknown>>();
			JSON.stringify(value, (_key, v) => {
				if (v && typeof v === "object" && "id" in v && is(v))
					rows.set(String(v.id), v);
				return v;
			});
			return [...rows.values()];
		};
		return [
			{ route: "people.list", input: {} },
			{ route: "projects.list", input: {} },
			...found(people, (r) => "type" in r).map(({ type, id }) => ({
				route: "people.get",
				input: { type, id },
			})),
			...found(projects, () => true).map(({ id }) => ({
				route: "projects.summary",
				input: { id },
			})),
		];
	}

	it("P45: the export made on the phone holds what the server's held, file by file", async () => {
		const w = await on();
		const outcome = await w.phone.store.read({
			route: ["phone", "export"],
			input: undefined,
		});
		if (!outcome.ok) throw new Error(outcome.error.code);
		const { base64, filename } = outcome.value as {
			base64: string;
			filename: string;
		};
		expect(filename).toBe(w.before.export.filename);
		const mine = await textOf(base64);
		const {
			"user_profile.csv": profile,
			// Kept in the clear on the server, so no phone holds them.
			"invite_codes.csv": _codes,
			"notification_preferences.csv": _notices,
			...theirs
		} = await textOf(w.before.export.bytes);
		const { "user_profile.csv": myProfile, ...files } = mine;
		expect(Object.keys(files).sort()).toEqual(Object.keys(theirs).sort());
		// The server's queries leave some orders open.
		const lines = (csv = "") => csv.split("\n").sort();
		for (const name of Object.keys(theirs))
			expect(lines(files[name]), name).toEqual(lines(theirs[name]));
		// The address and the role stay on the server too.
		const [header, values] = [profile, myProfile].map((csv) =>
			(csv ?? "").split("\n"),
		);
		expect(values?.[0]).toBe(header?.[0]);
		expect(values?.[1]).toContain(w.userId);
		expect(mine["expenses.csv"]?.split("\n").length).toBeGreaterThan(60);
	}, 240_000);

	it.each(["/sync/shared-rows", "/rates/daily", "/vault/changes"])(
		"waits, and does not say offline, when the request limit is used up at %s",
		async (path) => {
			const w = await on();
			let isUsedUp = false;
			w.net.before = async (request) => {
				if (isUsedUp || !request.url.includes(path)) return;
				isUsedUp = true;
				await adminDb.$executeRaw`UPDATE "api_rate_limit" SET "count" = 300 WHERE "key" LIKE 'tok:%'`;
			};
			expect(await w.off()).toEqual({ ok: true });
			expect(isUsedUp).toBe(true);
		},
		240_000,
	);

	it("P41: every figure is after turning off what it was before turning on, and people and projects are the same in between", async () => {
		// The account's own zone, where its days begin.
		await onOneDay(PROFILE.timeZone as string, async () => {
			const w = await on();
			const own = personalReads(w.before.rows as never, Date.now(), "UTC");
			expect(await w.off()).toEqual({ ok: true });
			// This account's figures, asked while it is an ordinary one.
			const shared = await sharedReads(w);
			const [mine, theirs] = [
				await answersOf(w, own),
				await answersOf(w, shared),
			];

			await adminDb.$executeRaw`DELETE FROM "api_rate_limit"`;
			const marker = { get: async () => null, set: async () => undefined };
			expect(await w.on({ marker })).toEqual({ ok: true });
			// Which category a shared cost has is the person's own, and sealed now.
			const amounts = (answers: Map<string, unknown>) =>
				JSON.parse(
					JSON.stringify([...answers], (key, value) =>
						/category/i.test(key) ? undefined : value,
					),
				);
			expect(amounts(await answersOf(w, shared))).toEqual(amounts(theirs));
			await openTransactionsEnded();
			const phone = await openPhone(w.input);
			expect((await phone.store.sync()).status).toBe("ok");
			await adminDb.$executeRaw`DELETE FROM "api_rate_limit"`;
			expect(await w.off({ marker }, phone)).toEqual({ ok: true });
			expect(await answersOf(w, shared)).toEqual(theirs);
			const after = await answersOf(w, own);
			for (const [asked, answer] of mine)
				expect(after.get(asked), asked).toEqual(answer);

			const routes = (reads: Read[]) => new Set(reads.map((r) => r.route));
			expect(routes(shared)).toEqual(
				new Set([
					"people.list",
					"projects.list",
					"people.get",
					"projects.summary",
				]),
			);
			expect(
				[...mine.values()].filter((a) => "value" in (a as object)).length,
			).toBeGreaterThan(60);
		});
	}, 800_000);

	it("gives the server every row back as it was, and this phone's later write with them", async () => {
		const w = await on();
		// Settled first: the first look after turning on may freeze or close.
		const made = await w.phone.store.write({
			key: randomUUID(),
			route: ["expenses", "create"],
			input: {
				title: "Made while protected",
				amount: "10",
				currency: "ARS",
				date: "2026-12-01",
			},
			at: new Date().toISOString(),
			seed: "s".repeat(43),
		});
		expect(made.ok).toBe(true);
		w.steps.length = 0;
		expect(await w.off()).toEqual({ ok: true });
		expect(await stateOf(w.userId)).toBe("OFF");
		// The phone is in Tokyo; the account had a zone and keeps it.
		expect(await zoneOf(w.userId)).toBe(PROFILE.timeZone);
		expect(w.marker()?.flow).toBe("off");
		expect(await staged(w.userId)).toBe(0);
		expect(
			await adminDb.vaultRecord.count({ where: { userId: w.userId } }),
		).toBe(0);
		const byKey = (rows: unknown[]) =>
			new Map(
				(rows as { table: string; row: Record<string, unknown> }[]).map((r) => [
					`${r.table} ${r.row.id ?? r.row.expenseId}`,
					r,
				]),
			);
		const now = byKey(await rowsOnServer(w));
		// The picture is encoded once more; every-record.pg.test.ts compares it.
		const isPicture = (r: unknown) =>
			(r as { table: string }).table === "AccountPicture";
		expect([...now.values()].filter(isPicture)).toHaveLength(1);
		for (const [key, row] of byKey(w.before.rows))
			if (!isPicture(row)) expect(now.get(key), key).toEqual(row);
		const added = [...now.values()].filter(
			(r) =>
				(r as { row: { title?: string } }).row.title === "Made while protected",
		);
		expect(added).toHaveLength(1);
		expect([...new Set(w.steps.map((s) => s.step))]).toEqual([
			"checking",
			"reading",
			"finishing",
		]);
	}, 240_000);

	it("one that stops leaves protection on and nothing staged; so do a wrong password and a write that was not sent", async () => {
		const w = await on();
		const refused = async (over: Partial<OnParts>, result: object) => {
			expect(await w.off(over)).toEqual({ ok: false, ...result });
			expect(await stateOf(w.userId)).toBe("ON");
			expect(await staged(w.userId)).toBe(0);
			expect(w.marker()).toBeNull();
		};
		const stop = new AbortController();
		await refused(
			{
				signal: stop.signal,
				onProgress: ({ step, done }) =>
					step === "reading" && done > 0 && stop.abort(),
			},
			{ nothingSent: true, reason: "failed", detail: "stopped" },
		);
		await refused({ authKey: "A".repeat(43) }, { reason: "password" });
		await refused({ authKey: null }, { reason: "password" });
		await refused(
			{ unsent: async () => 1 },
			{ nothingSent: true, reason: "unsent_changes" },
		);
	}, 240_000);

	/**
	 * Holds the shared rows a little longer than the five seconds a request has
	 * for its transaction. It gets its answer once they are free, and the feeds
	 * of the other test files wait as long.
	 */
	const holdSharedRows = () =>
		new Promise<void>((isHeld, reject) => {
			holdLock(
				(tx) =>
					tx.$executeRaw`LOCK TABLE "shared_transaction" IN ACCESS EXCLUSIVE MODE`,
				() => new Promise((done) => setTimeout(done, 5_500)),
				async () => isHeld(),
			).catch(reject);
		});
	const usedUpRequests = () =>
		adminDb.$executeRaw`UPDATE "api_rate_limit" SET "count" = 300 WHERE "key" LIKE 'tok:%'`;

	it.each([
		["the request limit is used up", 429, usedUpRequests],
		["the server is busy", 503, holdSharedRows],
	])(
		"a refused one stays in doubt while the server holds a receipt this phone would believe: %s when the head is raised",
		async (_why, status, getInTheWay) => {
			const w = await on();
			w.net.retriesBusy = false;
			let commit: { key: string | null; receipt: Receipt } | undefined;
			const answers: number[] = [];
			const isLook = (r: Request) =>
				commit !== undefined && r.url.endsWith("/sync/shared-rows");
			w.net.before = async (request) => {
				if (isLook(request)) return getInTheWay();
				if (!request.url.endsWith("/me/protection/off")) return;
				const { receipt } = await request.clone().json();
				commit = { key: request.headers.get("idempotency-key"), receipt };
			};
			w.net.after = (request, response) => {
				if (isLook(request)) answers.push(response.status);
			};
			expect(await w.off({ authKey: "A".repeat(43) })).toEqual({
				ok: false,
				reason: "password",
			});
			expect(answers).toEqual([status]);
			expect(await stateOf(w.userId)).toBe("ON");
			expect(await staged(w.userId)).toBe(0);
			if (!commit) throw new Error("No commit was sent");
			const { key, receipt } = commit as { key: string; receipt: Receipt };
			expect(w.marker()).toEqual({ flow: "off", sent: key });
			const { period } = w.phone.store;
			expect(await period.fits([receipt])).toBe(true);

			w.net.before = w.net.after = undefined;
			await freeRequests();
			expect(await w.settle()).toBe("on");
			expect(await period.fits([receipt])).toBe(false);
			expect(await w.off()).toEqual({ ok: true });
		},
		240_000,
	);
});
