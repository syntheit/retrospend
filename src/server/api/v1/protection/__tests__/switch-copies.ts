/** Every copy of personal data an account can have outside its own tables (DROPPED_TABLES), and its files. */
import { randomBytes, randomUUID } from "node:crypto";
import { access } from "node:fs/promises";
import { join } from "node:path";
import sharp from "sharp";
import { env } from "~/env";
import { createUserScopedDb } from "~/server/db";
import {
	exportExists,
	newExportPath,
	putExport,
} from "~/server/export-storage";
import { ACCOUNT_ICON_SIZE } from "~/server/image-processing";
import { replaceAccountImage } from "~/server/services/accounts/icon";
import { putUndoStash } from "~/server/services/entry/undo-stash";
import { uploadFile } from "~/server/storage";
import { adminDb, fixtureDb } from "~/test/pg-harness";

export const uploadExists = (path: string) =>
	access(join(env.UPLOAD_DIR, path)).then(
		() => true,
		() => false,
	);

/** A picture of one color, as a person would upload it. */
export const picture = (color = "#336699"): Promise<Buffer> =>
	sharp({ create: { width: 40, height: 20, channels: 3, background: color } })
		.png()
		.toBuffer();

/** One that no format makes small: the largest a stored picture gets. */
export const noisyPicture = (): Promise<Buffer> => {
	const [width, height, channels] = [600, 600, 3] as const;
	const raw = { width, height, channels };
	return sharp(randomBytes(width * height * channels), { raw })
		.png()
		.toBuffer();
};

/** A picture as the server stores one, and so as a phone holds it. */
export const storedPicture = async (color?: string): Promise<Buffer> =>
	sharp(await picture(color))
		.resize(ACCOUNT_ICON_SIZE, ACCOUNT_ICON_SIZE)
		.webp()
		.toBuffer();

/** A stored picture of simple form with `more` bytes on its frame, still in shape. */
export function padded(file: Buffer, more: number): Buffer {
	const long = Buffer.concat([file, Buffer.alloc(more + (more % 2))]);
	long.writeUInt32LE(long.length - 8, 4);
	long.writeUInt32LE(long.length - 20, 16);
	return long;
}

/** Uploads a picture for the account through the app's own path; returns where it is stored. */
export async function givePicture(
	userId: string,
	accountId: string,
	upload?: Buffer,
): Promise<string> {
	await replaceAccountImage(
		createUserScopedDb(userId),
		userId,
		accountId,
		upload ?? (await picture()),
	);
	const row = await adminDb.assetAccount.findUniqueOrThrow({
		where: { id: accountId },
		select: { iconValue: true },
	});
	return row.iconValue as string;
}

export interface Copies {
	iconPath: string;
	heldIconPath: string;
	exportPath: string;
	exportExists(): Promise<boolean>;
}

export async function seedCopies(
	userId: string,
	accountId: string,
): Promise<Copies> {
	const file = Buffer.from("not really a picture");
	const iconPath = await givePicture(userId, accountId);
	// The picture of an account deleted since, kept for its undo.
	const heldIconPath = `accounts/${randomUUID()}-${Date.now()}-0123abcd.webp`;
	await uploadFile(heldIconPath, file, "image/webp");
	await createUserScopedDb(userId).$transaction((tx) =>
		putUndoStash(
			tx,
			userId,
			{ title: "deleted dinner" },
			{ files: [heldIconPath] },
		),
	);
	const later = new Date(Date.now() + 3_600_000);
	await fixtureDb.importJob.create({
		data: {
			userId,
			// One that is not over yet would keep the account from turning on.
			status: "COMPLETED",
			type: "CSV",
			fileName: "bank.csv",
			fileSize: 3,
			fileType: "csv",
			fileData: "YWJj",
			transactions: [{ title: "Cafe", amount: 3500 }],
		},
	});
	const jobId = randomUUID();
	const exportPath = newExportPath(userId, jobId);
	await putExport(exportPath, file);
	await fixtureDb.exportJob.create({
		data: {
			id: jobId,
			userId,
			kind: "expenses",
			params: {},
			timeZone: "UTC",
			status: "READY",
			fileName: "all my money.csv",
			storagePath: exportPath,
			expiresAt: later,
		},
	});
	const event = await adminDb.apiEvent.create({
		data: {
			userId,
			actorUserId: userId,
			type: "expense.created",
			entityType: "expense",
			entityId: "e1",
			payload: { ids: { id: "e1" }, amounts: [{ minor: 5, currency: "ARS" }] },
		},
		select: { id: true },
	});
	// Two a protected account's feed still shows: its own security event, and a
	// bare copy of someone else's shared write.
	const stays = await adminDb.apiEvent.create({
		data: { userId, actorUserId: userId, type: "token.created", payload: {} },
		select: { id: true },
	});
	await adminDb.apiEvent.create({
		data: {
			userId,
			actorUserId: "somebody-else",
			type: "shared_expense.updated",
			payload: { ids: {}, amounts: [], truncated: false },
			sourceEventId: randomUUID(),
		},
	});
	await fixtureDb.webhook.create({
		data: {
			userId,
			name: "mine",
			url: "https://example.invalid/hook",
			eventTypes: [],
			secretCipher: "x",
			secretStart: "x",
			// The first goes with its event; the other has to be deleted itself.
			deliveries: {
				create: [
					{ userId, eventId: event.id, eventType: "expense.created" },
					{ userId, eventId: stays.id, eventType: "token.created" },
				],
			},
		},
	});
	const device = await fixtureDb.pushDevice.create({
		data: {
			userId,
			platform: "IOS",
			transport: "APNS",
			token: randomUUID(),
			addressHash: randomUUID(),
		},
	});
	await adminDb.pushDelivery.create({
		data: {
			userId,
			deviceId: device.id,
			eventId: event.id,
			eventType: "expense.created",
			channel: "expenses",
			dedupeKey: event.id,
			payload: { amounts: [{ minor: 5, currency: "ARS" }] },
		},
	});
	return {
		iconPath,
		heldIconPath,
		exportPath,
		exportExists: () => exportExists(exportPath),
	};
}
