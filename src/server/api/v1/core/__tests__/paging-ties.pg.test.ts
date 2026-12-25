/**
 * Every paged list whose rows can share the time it sorts by, on Postgres:
 * seven rows of one time, two a page, and each comes exactly once. Between two
 * pages every row is written, as an edit does, which moves it in the
 * table: without a second key the rows of one time come in table order, so one
 * page would repeat a row and another would miss one.
 */
import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { adminRouter } from "~/server/api/routers/admin";
import { inviteRouter } from "~/server/api/routers/invite";
import { createCallerFactory } from "~/server/api/trpc";
import { encodeCursor } from "~/server/services/api-v1/cursor";
import { updateAppSettings } from "~/server/services/settings";
import { adminDb, createTestUser } from "~/test/pg-harness";
import { makeSession } from "~/test/trpc-test-utils";
import {
	arsUser,
	ref,
	seedProject,
	seedShare,
	type TestUser,
} from "../../__tests__/g3-fixtures";
import { asMobile, call } from "./harness";

vi.mock("next/headers", () => ({
	headers: async () => new Headers(),
	cookies: async () => ({ get: () => undefined }),
}));

type Page = { ids: string[]; next: string | null };

/** The time each list sorts by. */
const TIME = {
	shared_transaction: "date",
	audit_log_entry: "timestamp",
	feedback: "createdAt",
	user: "createdAt",
	invite_code: "createdAt",
	event_log: "timestamp",
} as const;
type Table = keyof typeof TIME;

/** Later than any row another test makes, so these rows lead every admin list. */
const AT = new Date("2090-01-01T12:00:00.000Z");
const SEVEN = [3, 0, 6, 2, 5, 1, 4];
const newestIdFirst = (ids: readonly string[]) => [...ids].sort().reverse();

/** Writes some rows in place, one at a time, so that they lie in this order at the end of the table. */
async function touch(table: Table, ids: readonly string[]) {
	const at = `"${TIME[table]}"`;
	// There and back, so that an index on the time gets a new entry too.
	for (const id of ids)
		for (const way of ["+", "-"])
			await adminDb.$executeRawUnsafe(
				`UPDATE "${table}" SET ${at} = ${at} ${way} interval '1 hour' WHERE "id" = $1`,
				id,
			);
}

/** Reads page after page, writing the rows in another order before each. */
async function walk(
	table: Table,
	mine: readonly string[],
	read: (cursor: string | null, page: number) => Promise<Page>,
): Promise<string[]> {
	const seen: string[] = [];
	let cursor: string | null = null;
	for (let page = 1; page <= 5; page++) {
		const turned = [...mine.slice(page), ...mine.slice(0, page)];
		await touch(table, page % 2 ? turned : turned.reverse());
		const { ids, next } = await read(cursor, page);
		seen.push(...ids.filter((id) => mine.includes(id)));
		if (!next) break;
		cursor = next;
	}
	return seen;
}

describe("a page edge between rows of one time", () => {
	let sofia: TestUser;
	let admin: TestUser;
	let asSofia: Record<string, string>;
	let asAdmin: Record<string, string>;
	let trip: string;

	const get = async (path: string, headers: Record<string, string>) => {
		const answer = await call(path, { headers });
		expect(answer.status, await answer.clone().text()).toBe(200);
		const { items, nextCursor } = (await answer.json()) as {
			items: { id: string }[];
			nextCursor: string | null;
		};
		return { ids: items.map((i) => i.id), next: nextCursor };
	};
	const from = (cursor: string | null) => (cursor ? `&cursor=${cursor}` : "");
	const context = () => ({
		session: makeSession({
			id: admin.user.id,
			name: admin.user.name,
			role: "ADMIN",
		}),
		db: admin.db,
		headers: new Headers(),
	});

	beforeAll(async () => {
		sofia = await arsUser();
		admin = await createTestUser({ role: "ADMIN" });
		asSofia = await asMobile(sofia.user.id);
		asAdmin = await asMobile(admin.user.id);
		trip = await seedProject(sofia, []);
	});

	it("gives each of a project's expenses of one day once, and a cursor from before still opens its page", async () => {
		const ids: string[] = [];
		for (const n of SEVEN)
			ids.push(
				(
					await seedShare(ref(sofia), ref(admin), `${100 + n}`, "ARS", {
						projectId: trip,
					})
				).id,
			);
		const page = (cursor: string | null) =>
			get(`/projects/${trip}/expenses?limit=2${from(cursor)}`, asSofia);
		expect(await walk("shared_transaction", ids, page)).toEqual(
			newestIdFirst(ids),
		);
		// What the server handed out before: the number of the next page.
		const held = await page(encodeCursor({ page: 2 }));
		expect(held.ids).toEqual(newestIdFirst(ids).slice(2, 4));
	});

	it("gives each entry of a project's activity once, whatever its id, and a cursor from before still works", async () => {
		const entry = (id: string, timestamp: Date) =>
			adminDb.auditLogEntry.create({
				data: {
					id,
					timestamp,
					actorType: "user",
					actorId: sofia.user.id,
					action: "CREATED",
					targetType: "PROJECT",
					targetId: trip,
					projectId: trip,
				},
			});
		const ids = SEVEN.map((n) => `m${n}-${randomUUID()}`);
		for (const id of ids) await entry(id, AT);
		// Later and earlier than the seven, with ids that sort the other way.
		const later = `a-${randomUUID()}`;
		const earlier = `z-${randomUUID()}`;
		await entry(later, new Date(AT.getTime() + 1));
		await entry(earlier, new Date(AT.getTime() - 1));
		const page = (cursor: string | null) =>
			get(`/projects/${trip}/activity?limit=2${from(cursor)}`, asSofia);
		const all = [later, ...newestIdFirst(ids), earlier];
		expect(await walk("audit_log_entry", all, page)).toEqual(all);

		// The cursor is what it was: the id of the last entry shown.
		const last = all[2] as string;
		expect((await page(last)).ids).toEqual(all.slice(3, 5));
		// An entry that is gone, or another project's, says no time: by id alone, as before.
		const other = await adminDb.auditLogEntry.create({
			data: {
				id: `m3-z${randomUUID()}`,
				timestamp: new Date(0),
				actorType: "user",
				actorId: admin.user.id,
				action: "CREATED",
				targetType: "PROJECT",
				targetId: "elsewhere",
				projectId: await seedProject(admin, []),
			},
		});
		for (const gone of [`m3-z${randomUUID()}`, other.id])
			expect((await page(gone)).ids).toEqual([later, all[4]]);
	});

	it("gives an admin each message, account and invite code once", async () => {
		const messages: string[] = [];
		const people: string[] = [];
		const codes: string[] = [];
		for (const n of SEVEN) {
			const { user } = await createTestUser();
			await adminDb.user.update({
				where: { id: user.id },
				data: { createdAt: AT },
			});
			people.push(user.id);
			const message = await adminDb.feedback.create({
				data: {
					userId: sofia.user.id,
					message: `Message ${n}`,
					pageUrl: "/",
					createdAt: AT,
				},
			});
			messages.push(message.id);
			const code = await adminDb.inviteCode.create({
				data: {
					code: randomUUID(),
					createdById: admin.user.id,
					createdAt: AT,
				},
			});
			codes.push(code.id);
		}
		expect(
			await walk("feedback", messages, (cursor) =>
				get(`/admin/feedback?limit=2${from(cursor)}`, asAdmin),
			),
		).toEqual(newestIdFirst(messages));
		expect(
			await walk("user", people, (cursor) =>
				get(`/admin/users?limit=2${from(cursor)}`, asAdmin),
			),
		).toEqual(newestIdFirst(people));

		await updateAppSettings({ allowAllUsersToGenerateInvites: true });
		const invites = createCallerFactory(inviteRouter)(context());
		for (const list of [invites.list, invites.listUserCodes])
			expect(
				await walk("invite_code", codes, async (_cursor, page) => ({
					ids: (await list({ page, pageSize: 2 })).items.map((c) => c.id),
					next: "more",
				})),
			).toEqual(newestIdFirst(codes));
	});

	it("gives an admin each event of the log once, by offset", async () => {
		const ids: string[] = [];
		for (const _ of SEVEN)
			ids.push(
				(
					await adminDb.eventLog.create({
						data: { eventType: "FAILED_LOGIN", timestamp: AT },
					})
				).id,
			);
		const logs = createCallerFactory(adminRouter)(context());
		expect(
			await walk("event_log", ids, async (_cursor, page) => ({
				ids: (
					await logs.getEventLogs({
						limit: 2,
						offset: (page - 1) * 2,
						eventType: "FAILED_LOGIN",
					})
				).logs.map((l) => l.id),
				next: "more",
			})),
		).toEqual(newestIdFirst(ids));
	});
});
