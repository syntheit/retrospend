/**
 * P55, for pictures. A turn-off stores the account pictures it was sent before
 * its commit, in the folder that is served to anyone who knows a path, so one
 * that then fails has to take them away again. Rows that could not be written
 * are refused before that (turn-off.pg.test.ts); what fails here fails after it.
 */
import type { WireRecord } from "@retrospend/api-contract/protection-rows";
import { afterEach, expect, it, vi } from "vitest";
import { sweepPendingFiles } from "~/server/services/protection/pending-files";
import { cleanUpKeys } from "~/server/services/protection/switch-test-support";
import { adminDb } from "~/test/pg-harness";
import { endsWithProtectionOff } from "~/test/protected-accounts";
import { expectProblem } from "../../core/__tests__/harness";
import { storedPicture, uploadExists } from "./switch-copies";
import { stage, turnOff, upload } from "./switch-phone";
import { account, protectedSmall } from "./switch-small";

endsWithProtectionOff();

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
				key === "ADVANCED_PROTECTION_ENABLED" || Reflect.get(target, key),
		}),
	};
});
/** What happens right after a picture was written, before the commit begins. */
const once = vi.hoisted(() => ({
	written: async (_path: string): Promise<void> => {},
}));
vi.mock("~/server/storage", async (importOriginal) => {
	const actual = await importOriginal<typeof import("~/server/storage")>();
	return {
		...actual,
		uploadFile: async (...given: Parameters<typeof actual.uploadFile>) => {
			const path = await actual.uploadFile(...given);
			await once.written(path);
			return path;
		},
	};
});
afterEach(async () => {
	once.written = async () => {};
	await cleanUpKeys();
});

/** A protected account, and its rows staged with one account that shows a picture. */
async function stagedWithPicture() {
	const s = await protectedSmall();
	const shown = account(s.userId, { iconKind: "IMAGE" });
	const image = (await storedPicture()).toString("base64");
	const rows = [
		...s.rows,
		shown,
		{ table: "AccountPicture", row: { accountId: shown.row.id, image } },
	] as unknown as WireRecord[];
	await stage(s.phone, rows);
	return { ...s, rows, accountId: String(shown.row.id) };
}
const listed = (path: string) =>
	adminDb.pendingFile.findMany({ where: { path }, select: { dueAt: true } });
const stateOf = async (id: string) =>
	(
		await adminDb.user.findUniqueOrThrow({
			where: { id },
			select: { protectionState: true },
		})
	).protectionState;

it("P55: a picture that was stored for a turn-off that then fails is gone again", async () => {
	const s = await stagedWithPicture();
	const paths: string[] = [];
	once.written = async (path) => {
		paths.push(path);
		expect(await uploadExists(path)).toBe(true);
		// Listed before it was written, so a server that dies here leaves it to
		// the sweep, and not due yet, so a sweep that runs now leaves it alone.
		expect(await listed(path)).toEqual([
			{ dueAt: expect.toSatisfy((at: Date) => at.getTime() > Date.now()) },
		]);
		await sweepPendingFiles();
		expect(await uploadExists(path)).toBe(true);
		// Another phone uploads: the commit finds a newer vault.
		const { head } = s.phone;
		await upload(s.phone, []);
		s.phone.head = head;
	};
	const head = { ...s.phone.head };
	await expectProblem(
		await turnOff({ ...s.phone, head }, s.rows),
		409,
		"protection_rows_changed",
	);
	expect(paths).toEqual([expect.stringContaining(s.accountId)]);
	expect(await uploadExists(paths[0] as string)).toBe(false);
	expect(await listed(paths[0] as string)).toEqual([]);
	expect(await stateOf(s.userId)).toBe("ON");
});

it.each<[string, (path: string) => Promise<unknown>, number, string]>([
	[
		"took the picture before the commit looked at it",
		() => sweepPendingFiles(new Date(Date.now() + 24 * 3_600_000)),
		400,
		"bad_request",
	],
	[
		// The commit has read the file already: only the list can still tell.
		"is taking it while the commit runs",
		(path) => adminDb.pendingFile.deleteMany({ where: { path } }),
		409,
		"protection_rows_changed",
	],
])(
	"a commit so late that the sweep %s is refused: no account names a file that is gone",
	async (_, sweep, status, code) => {
		const s = await stagedWithPicture();
		once.written = async (path) => void (await sweep(path));
		await expectProblem(await turnOff(s.phone, s.rows), status, code);
		expect(await stateOf(s.userId)).toBe("ON");
		expect(
			await adminDb.assetAccount.count({ where: { userId: s.userId } }),
		).toBe(0);
		// The same rows go through once nothing takes the picture.
		once.written = async () => {};
		expect((await turnOff(s.phone, s.rows)).status).toBe(200);
		const kept = await adminDb.assetAccount.findUniqueOrThrow({
			where: { id: s.accountId },
			select: { iconValue: true },
		});
		expect(await uploadExists(kept.iconValue as string)).toBe(true);
		expect(await listed(kept.iconValue as string)).toEqual([]);
	},
);
