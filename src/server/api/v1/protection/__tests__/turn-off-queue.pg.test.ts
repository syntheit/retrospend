/**
 * Turn-offs are prepared one at a time (turn-off.ts), so what one account can
 * make the others wait for is limited: its pictures (pictures.ts) and its one
 * place in the line.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { readdir } from "node:fs/promises";
import { crc32 } from "node:zlib";
import { contract } from "@retrospend/api-contract";
import {
	recordKey,
	type WireRecord,
} from "@retrospend/api-contract/protection-rows";
import sharp from "sharp";
import { afterAll, describe, expect, it, type Mock, vi } from "vitest";
import { env } from "~/env";
import { createUserScopedDb } from "~/server/db";
import { processAccountIcon } from "~/server/image-processing";
import {
	MAX_PICTURE_PIXELS,
	MAX_TURN_OFF_PIXELS,
} from "~/server/services/protection/pictures";
import {
	cleanUpKeys,
	secretOf,
} from "~/server/services/protection/switch-test-support";
import { holdLock } from "~/test/locks";
import { endsWithProtectionOff } from "~/test/protected-accounts";
import {
	adminDb,
	expectBody,
	expectProblem,
} from "../../core/__tests__/harness";
import { stage, stagePage, turnOff } from "./switch-phone";
import { account, protectedSmall } from "./switch-small";

endsWithProtectionOff();
vi.setConfig({ testTimeout: 120_000 });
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

/** Counts what is decoded. */
vi.mock("~/server/image-processing", async (importOriginal) => {
	const real =
		await importOriginal<typeof import("~/server/image-processing")>();
	return { ...real, processAccountIcon: vi.fn(real.processAccountIcon) };
});

/** Holds a proven sign-in secret back, when a test says so. */
const afterProof = vi.hoisted(() => ({
	wait: undefined as undefined | (() => Promise<void>),
}));
vi.mock("~/server/services/protection-keys/release", async (importOriginal) => {
	const real =
		await importOriginal<
			typeof import("~/server/services/protection-keys/release")
		>();
	const proveSignInSecret: typeof real.proveSignInSecret = async (...args) => {
		const checked = await real.proveSignInSecret(...args);
		await afterProof.wait?.();
		return checked;
	};
	return { ...real, proveSignInSecret };
});
afterAll(cleanUpKeys);

type Small = Awaited<ReturnType<typeof protectedSmall>>;

const png = async (width: number, height: number) =>
	(
		await sharp({
			create: { width, height, channels: 3, background: "#336699" },
		})
			.png()
			.toBuffer()
	).toString("base64");

const pictureRow = (accountId: unknown, image: string) =>
	({
		table: "AccountPicture",
		row: { accountId, image },
	}) as unknown as WireRecord;

const staged = (s: Small) =>
	adminDb.protectionRestoreRow.count({ where: { userId: s.userId } });

const stateOf = async (s: Small) =>
	(
		await adminDb.user.findUniqueOrThrow({
			where: { id: s.userId },
			select: { protectionState: true },
		})
	).protectionState;

async function isRefused(res: Response, status: number, reason: string) {
	expect(res.status).toBe(status);
	expect(await res.json()).toMatchObject({ reason });
}

const goes = async (res: Response) =>
	void (await expectBody(res, contract.protection.stageRows));

/** The account's row is held as a turn-off's own commit holds it. */
const lockOf =
	(s: Small): Parameters<typeof holdLock>[0] =>
	(tx) =>
		tx.$queryRaw`SELECT 1 FROM "user" WHERE "id" = ${s.userId} FOR NO KEY UPDATE`;

async function until(isSo: () => boolean): Promise<void> {
	for (let i = 0; i < 200 && !isSo(); i++)
		await new Promise((r) => setTimeout(r, 50));
	expect(isSo()).toBe(true);
}

describe("the pictures of a turn-off", () => {
	it("may each have no more pixels than the limit, read before they wait", async () => {
		const s = await protectedSmall();
		const side = Math.sqrt(MAX_PICTURE_PIXELS);
		const svg = Buffer.from(
			'<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>',
		);
		for (const image of [
			await png(side + 1, side),
			// A format the app does not take, and no picture at all.
			svg.toString("base64"),
			Buffer.from("no image").toString("base64"),
			// The first bytes of a PNG and no header behind them.
			Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]).toString("base64"),
		]) {
			const res = await stagePage(s.phone, [pictureRow(randomUUID(), image)]);
			await isRefused(res, 400, "rows_invalid");
		}
		expect(await staged(s)).toBe(0);
		await goes(
			await stagePage(s.phone, [
				pictureRow(randomUUID(), await png(side, side)),
			]),
		);
	});

	/** A small file whose header says it is `width` by `height`; it does not decode. */
	const claiming = async (width: number, height: number) => {
		const file = Buffer.from(await png(1, 1), "base64");
		// IHDR: the size at byte 16, the checksum of the chunk after it.
		file.writeUInt32BE(width, 16);
		file.writeUInt32BE(height, 20);
		file.writeUInt32BE(crc32(file.subarray(12, 29)), 29);
		return file.toString("base64");
	};

	/** Turns off with one account for each picture. */
	async function turnOffWith(s: Small, images: readonly string[]) {
		const accounts = images.map(
			() => account(s.userId, { iconKind: "IMAGE" }) as WireRecord,
		);
		const rows = [
			...s.rows,
			...accounts,
			...accounts.map((a, i) => pictureRow(a.row.id, images[i] as string)),
		];
		await stage(s.phone, rows);
		return turnOff(s.phone, rows);
	}

	it("may hold only so many pixels in all, added up before one is decoded", async () => {
		const side = Math.sqrt(MAX_PICTURE_PIXELS);
		const large = await claiming(side, side);
		const whole = Math.floor(MAX_TURN_OFF_PIXELS / MAX_PICTURE_PIXELS);
		const full = Array.from({ length: whole }, () => large);
		// What is left is 384 by 384 pixels exactly.
		expect(MAX_TURN_OFF_PIXELS - whole * MAX_PICTURE_PIXELS).toBe(384 * 384);
		const decoded = processAccountIcon as Mock<typeof processAccountIcon>;
		const tiny = await png(1, 1);
		// One pixel row too many; and tiny ones, each counted as what it is made into.
		for (const over of [
			[...full, await claiming(385, 384)],
			[...full, tiny, tiny, tiny],
		]) {
			const s = await protectedSmall();
			decoded.mockClear();
			const pending = await adminDb.pendingFile.count();
			await expectProblem(await turnOffWith(s, over), 400, "bad_request");
			expect(decoded).not.toHaveBeenCalled();
			expect(await adminDb.pendingFile.count()).toBe(pending);
			expect(await stateOf(s)).toBe("ON");
		}
		// Exactly the total goes on to the decoding, which these headers then fail.
		const s = await protectedSmall();
		decoded.mockClear();
		const exact = [...full, await claiming(384, 384)];
		await expectProblem(await turnOffWith(s, exact), 400, "bad_request");
		expect(decoded).toHaveBeenCalled();
	});

	it("are not limited in number: 301 as the server exports them go through", async () => {
		const s = await protectedSmall();
		const image = await png(256, 256);
		const many = Array.from({ length: 301 }, () => image);
		await expectBody(await turnOffWith(s, many), contract.protection.turnOff);
		expect(
			await adminDb.assetAccount.count({
				where: { userId: s.userId, iconKind: "IMAGE" },
			}),
		).toBe(301);
	});

	it("are not decoded past the limit, however they came to wait", async () => {
		const s = await protectedSmall();
		const side = Math.sqrt(MAX_PICTURE_PIXELS);
		const cash = account(s.userId, { iconKind: "IMAGE" }) as WireRecord;
		const large = pictureRow(cash.row.id, await png(side + 1, side));
		const rows = [...s.rows, cash, large];
		await stage(s.phone, [...s.rows, cash]);
		// Past the stage route, which would refuse it.
		await createUserScopedDb(s.userId).protectionRestoreRow.create({
			data: {
				userId: s.userId,
				recordKey: JSON.stringify(recordKey(large)),
				rowText: JSON.stringify(large),
				expiresAt: new Date(Date.now() + 60_000),
			},
		});
		await expectProblem(await turnOff(s.phone, rows), 400, "bad_request");
		const files = await readdir(env.UPLOAD_DIR, { recursive: true });
		expect(files.filter((n) => n.includes(String(cash.row.id)))).toEqual([]);
		expect(await stateOf(s)).toBe("ON");
	});
});

describe("an account with a turn-off running or waiting", () => {
	it("is refused a second one at once, for nothing and without a place in the line", async () => {
		const [first, other] = [await protectedSmall(), await protectedSmall()];
		for (const s of [first, other]) await stage(s.phone, s.rows);
		// Requests sent while the lock is held must not count as inside its transaction.
		const asRequest = AsyncLocalStorage.snapshot();
		const commits = async () =>
			(
				await adminDb.apiRateLimit.findFirstOrThrow({
					where: { key: `protection-switch:${first.userId}` },
				})
			).count;
		let later: Promise<Response> | undefined;
		let isDone = false;
		const res = await holdLock(
			lockOf(first),
			async () => {
				later = asRequest(() => turnOff(other.phone, other.rows)).finally(
					() => {
						isDone = true;
					},
				);
				for (const authKey of [
					secretOf(first.userId),
					secretOf(other.userId),
				]) {
					const second = await asRequest(() =>
						turnOff(first.phone, first.rows, { authKey, keepTries: true }),
					);
					// Before the proof: not even a wrong secret is looked at.
					await expectProblem(second, 409, "idempotency_in_progress");
				}
				expect(await commits()).toBe(1);
				// Another account is not refused: it waits for its turn.
				await new Promise((r) => setTimeout(r, 500));
				expect(isDone).toBe(false);
			},
			() => turnOff(first.phone, first.rows),
		);
		await expectBody(res, contract.protection.turnOff);
		await expectBody((await later) as Response, contract.protection.turnOff);
	});

	it("is refused also when both proved the secret before either took its place", async () => {
		const s = await protectedSmall();
		await stage(s.phone, s.rows);
		const asRequest = AsyncLocalStorage.snapshot();
		let arrived = 0;
		afterProof.wait = async () => {
			arrived++;
			await until(() => arrived === 2);
		};
		const answers: Response[] = [];
		const send = () =>
			turnOff(s.phone, s.rows, { keepTries: true }).then((res) => {
				answers.push(res);
				return res;
			});
		try {
			const both = await holdLock(
				lockOf(s),
				async () => {
					// One is at its commit, behind the lock; the other already has its answer.
					await until(() => answers.length === 1);
					await expectProblem(
						(answers[0] as Response).clone(),
						409,
						"idempotency_in_progress",
					);
				},
				() => Promise.all([send(), asRequest(send)]),
			);
			expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
		} finally {
			afterProof.wait = undefined;
		}
	});

	it("may send another once that one has ended, also when it was refused", async () => {
		const s = await protectedSmall();
		await stage(s.phone, s.rows);
		const stale = await turnOff(s.phone, s.rows.slice(1));
		await expectProblem(stale, 409, "protection_rows_changed");
		await expectBody(
			await turnOff(s.phone, s.rows),
			contract.protection.turnOff,
		);
	});
});
