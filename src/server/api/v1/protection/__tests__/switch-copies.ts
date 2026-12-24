/** Every copy of personal data an account can have outside its own tables (DROPPED_TABLES), and its files. */
import { randomUUID } from "node:crypto";
import { access } from "node:fs/promises";
import { join } from "node:path";
import { env } from "~/env";
import { createUserScopedDb } from "~/server/db";
import {
	exportExists,
	newExportPath,
	putExport,
} from "~/server/export-storage";
import { putUndoStash } from "~/server/services/entry/undo-stash";
import { uploadFile } from "~/server/storage";
import { adminDb, fixtureDb } from "~/test/pg-harness";

export const uploadExists = (path: string) =>
	access(join(env.UPLOAD_DIR, path)).then(
		() => true,
		() => false,
	);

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
	const png = Buffer.from("not really a picture");
	const iconPath = `account-icons/${randomUUID()}.webp`;
	const heldIconPath = `account-icons/${randomUUID()}.webp`;
	await uploadFile(iconPath, png, "image/webp");
	await uploadFile(heldIconPath, png, "image/webp");
	await adminDb.assetAccount.update({
		where: { id: accountId },
		data: { iconKind: "IMAGE", iconValue: iconPath },
	});
	await createUserScopedDb(userId).$transaction((tx) =>
		putUndoStash(tx, userId, { title: "deleted dinner" }, [heldIconPath]),
	);
	const later = new Date(Date.now() + 3_600_000);
	await fixtureDb.importJob.create({
		data: {
			userId,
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
	await putExport(exportPath, png);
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
	await adminDb.apiEvent.createMany({
		data: [
			{ userId, actorUserId: userId, type: "token.created", payload: {} },
			{
				userId,
				actorUserId: "somebody-else",
				type: "shared_expense.updated",
				payload: { ids: {}, amounts: [], truncated: false },
				sourceEventId: randomUUID(),
			},
		],
	});
	await fixtureDb.webhook.create({
		data: {
			userId,
			name: "mine",
			url: "https://example.invalid/hook",
			eventTypes: [],
			secretCipher: "x",
			secretStart: "x",
			deliveries: {
				create: { userId, eventId: event.id, eventType: "expense.created" },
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
