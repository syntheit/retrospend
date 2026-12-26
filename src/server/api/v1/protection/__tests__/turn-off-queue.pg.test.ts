/**
 * Turn-offs are prepared one at a time (turn-off.ts), so what one account can
 * make the others wait for is limited: its pictures (pictures.ts) and its one
 * place in the line.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { crc32, deflateSync } from "node:zlib";
import { contract } from "@retrospend/api-contract";
import {
	recordKey,
	type WireRecord,
} from "@retrospend/api-contract/protection-rows";
import sharp from "sharp";
import { afterAll, describe, expect, it, type Mock, vi } from "vitest";
import { createUserScopedDb } from "~/server/db";
import { processAccountIcon } from "~/server/image-processing";
import { MAX_PICTURES } from "~/server/services/protection/pictures";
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

/** Every time the image library opens a file. */
const opened = vi.hoisted(() => ({ times: 0 }));
vi.mock("sharp", async (importOriginal) => {
	const real = (await importOriginal<{ default: typeof sharp }>()).default;
	const counted = (...args: Parameters<typeof real>) => {
		opened.times++;
		return real(...args);
	};
	return { default: Object.assign(counted, real) };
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

/** What a turn-on seals: the writer's own output, without transparency and with it. */
const stored = async (transparent = false) =>
	processAccountIcon(
		await sharp({
			create: {
				width: transparent ? 40 : 256,
				height: transparent ? 20 : 256,
				channels: 3,
				background: "#336699",
			},
		})
			.png()
			.toBuffer(),
	);

/** A PNG of one pixel whose ten compressed text chunks unpack to 70 MB. */
async function textBomb(): Promise<Buffer> {
	const file = await sharp({
		create: { width: 1, height: 1, channels: 3, background: "#000000" },
	})
		.png()
		.toBuffer();
	const text = deflateSync(Buffer.alloc(7 * 1024 * 1024));
	const body = Buffer.concat([Buffer.from("zTXtComment\0\0"), text]);
	const chunk = Buffer.alloc(body.length + 8);
	chunk.writeUInt32BE(body.length - 4, 0);
	body.copy(chunk, 4);
	chunk.writeUInt32BE(crc32(body), body.length + 4);
	// After the signature and IHDR.
	return Buffer.concat([
		file.subarray(0, 33),
		...Array.from({ length: 10 }, () => chunk),
		file.subarray(33),
	]);
}

/** A progressive JPEG of 2048 by 2048 with its last scan 2,600 times over. */
async function manyScans(): Promise<Buffer> {
	const file = await sharp({
		create: { width: 2048, height: 2048, channels: 3, background: "#336699" },
	})
		.jpeg({ progressive: true })
		.toBuffer();
	const last = file.lastIndexOf(Buffer.from([0xff, 0xda]));
	const scan = file.subarray(last, -2);
	return Buffer.concat([
		file.subarray(0, last),
		...Array.from({ length: 2_600 }, () => scan),
		file.subarray(-2),
	]);
}

const animated = async () =>
	sharp(Buffer.alloc(256 * 512 * 3, 90).fill(200, 256 * 256 * 3), {
		raw: { width: 256, height: 512, channels: 3, pageHeight: 256 },
	})
		.webp({ loop: 0, delay: [100, 100] })
		.toBuffer();

const tooWide = async () =>
	sharp(await stored())
		.resize(257, 256, { fit: "fill" })
		.webp()
		.toBuffer();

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
	const decoded = processAccountIcon as Mock<typeof processAccountIcon>;

	/** An account showing each picture, and its rows as the phone sends them. */
	const showing = (s: Small, images: readonly Buffer[]) => {
		const accounts = images.map(
			() => account(s.userId, { iconKind: "IMAGE" }) as WireRecord,
		);
		return [
			...s.rows,
			...accounts,
			...accounts.map((a, i) =>
				pictureRow(a.row.id, (images[i] as Buffer).toString("base64")),
			),
		];
	};

	it("are only what the server stores, and nothing else is opened to say so", async () => {
		const s = await protectedSmall();
		const hostile = [
			await textBomb(),
			await manyScans(),
			await animated(),
			await tooWide(),
		];
		expect(hostile[0]?.length).toBeLessThan(100_000);
		opened.times = 0;
		for (const image of hostile) {
			const row = pictureRow(randomUUID(), image.toString("base64"));
			await isRefused(await stagePage(s.phone, [row]), 400, "rows_invalid");
		}
		expect(opened.times).toBe(0);
		expect(await staged(s)).toBe(0);
	});

	it("go through as the server stored them", async () => {
		const s = await protectedSmall();
		const rows = showing(s, [await stored(), await stored(true)]);
		await stage(s.phone, rows);
		await expectBody(await turnOff(s.phone, rows), contract.protection.turnOff);
	});

	it("are looked at again before one is decoded, however they came to wait", async () => {
		const s = await protectedSmall();
		const png = await sharp(await stored())
			.png()
			.toBuffer();
		const rows = showing(s, [png]);
		const [large] = rows.slice(-1) as [WireRecord];
		await stage(s.phone, rows.slice(0, -1));
		// Past the stage route, which would refuse it.
		await createUserScopedDb(s.userId).protectionRestoreRow.create({
			data: {
				userId: s.userId,
				recordKey: JSON.stringify(recordKey(large)),
				rowText: JSON.stringify(large),
				expiresAt: new Date(Date.now() + 60_000),
			},
		});
		decoded.mockClear();
		await expectProblem(await turnOff(s.phone, rows), 400, "bad_request");
		expect(decoded).not.toHaveBeenCalled();
		expect(await stateOf(s)).toBe("ON");
	});

	it("are counted before one is decoded", async () => {
		// In shape, so they may wait, with too little of the frame to decode.
		const whole = await stored();
		const image = Buffer.from(whole.subarray(0, 32));
		image.writeUInt32LE(image.length - 8, 4);
		image.writeUInt32LE(image.length - 20, 16);
		for (const [count, decodes] of [
			[MAX_PICTURES + 1, 0],
			[MAX_PICTURES, 1],
		] as const) {
			const s = await protectedSmall();
			const rows = showing(
				s,
				Array.from({ length: count }, () => image),
			);
			await stage(s.phone, rows);
			decoded.mockClear();
			const pending = await adminDb.pendingFile.count();
			await expectProblem(await turnOff(s.phone, rows), 400, "bad_request");
			expect(decoded).toHaveBeenCalledTimes(decodes);
			expect(await adminDb.pendingFile.count()).toBe(pending);
			expect(await stateOf(s)).toBe("ON");
		}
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
