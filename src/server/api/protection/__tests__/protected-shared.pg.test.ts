/**
 * Shared costs of a protected account, through the real v1 handler on
 * Postgres: one story in which Ann (protection on) uses every shared route the
 * allowlist names with Bob (protection off), and what Bob sees of it.
 *
 * Every SQL statement a call of Ann's sends is watched. The list of tables
 * that hold personal rows comes from the inventory, and the list of routes the
 * story has to use from the allowlist, so a route added there without a step
 * here fails, and so does shared code that starts to read a personal table.
 *
 * Money by hand: USD, equal splits of two, so a 30.00 expense is 15.00 each.
 */
import { randomUUID } from "node:crypto";
import {
	SEALED_COLUMNS,
	SEALED_TABLES,
} from "@retrospend/api-contract/protection-inventory";
import { budgetUndoResultSchema } from "@retrospend/api-contract";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
	adminDb,
	asMobile,
	call,
	createTestUser,
	fixtureDb,
} from "~/server/api/v1/core/__tests__/harness";
import { mintUndo } from "~/server/services/api-v1/undo";
import { finalizeStaleProposedPayments } from "~/server/services/payments/auto-finalize";
import { endsWithProtectionOff } from "~/test/protected-accounts";
import { V1_ALLOWED } from "../allowed";

endsWithProtectionOff();

vi.mock("next/headers", () => ({
	headers: async () => new Headers(),
	cookies: async () => ({ get: () => undefined }),
}));

// ── Watching the SQL ────────────────────────────────────────────────────────

const statements: string[] = [];
let watching = false;
const realQuery = pg.Client.prototype.query;
beforeAll(() => {
	pg.Client.prototype.query = function (this: unknown, ...args: unknown[]) {
		const [q] = args as [string | { text?: string }];
		if (watching)
			statements.push(typeof q === "string" ? q : (q?.text ?? ""));
		return (realQuery as (...a: unknown[]) => unknown).apply(this, args);
	} as typeof realQuery;
});
afterAll(() => {
	pg.Client.prototype.query = realQuery;
});

const personalTables = Object.values(SEALED_TABLES).map((t) => t.table);
/** The personal tables the statements since the last call name, as a table and not a column. */
function personalReads(): string[] {
	const seen = new Set<string>();
	for (const text of statements)
		for (const table of personalTables)
			if (
				new RegExp(
					`(FROM|JOIN|INTO|UPDATE)\\s+("public"\\.)?"?${table}"?(?![\\w"])`,
					"i",
				).test(text)
			)
				seen.add(table);
	return [...seen].sort();
}

/**
 * Personal tables shared code may still name for a protected caller. They hold
 * none of the caller's rows, so each read finds nothing or another person's:
 * - category: the category Bob filed a split under, which Ann sees as before.
 * - the budget tables: letting a balance go asks for the caller's budget.
 */
const MAY_READ = (key: string): string[] =>
	key.includes("/budget/")
		? [
				"budget_book",
				"budget_member",
				"book_period",
				"category",
				"envelope",
				"envelope_group",
				"envelope_category",
			]
		: ["category"];

// ── Calls ───────────────────────────────────────────────────────────────────

const OWN_IP = { "x-forwarded-for": "198.51.100.95" };
// biome-ignore lint/suspicious/noExplicitAny: answers are read by field, route by route
type Body = any;
const used = new Set<string>();

const routeOf = (method: string, path: string) =>
	Object.keys(V1_ALLOWED).find((key) => {
		const [m, template = ""] = key.split(" ");
		return (
			m === method &&
			new RegExp(`^${template.replace(/\{\w+\}/g, "[^/]+")}$`).test(path)
		);
	});

/** One figure id a preview may carry for a protected account: it reads shared rows only. */
const SHARED_FIGURE = /^(owed\.|balance\.person$|project\.|correction\.)/;

let headers: Record<string, string>;
/** A call by Ann: it must succeed, read no personal row and preview no personal figure. */
async function ann(method: string, path: string, body?: unknown) {
	const key = routeOf(method, path);
	if (!key) throw new Error(`${method} ${path} is not allowed`);
	used.add(key);
	statements.length = 0;
	watching = true;
	const res = await call(path, {
		method,
		headers: { ...OWN_IP, ...headers },
		...(method !== "GET" && { body: body ?? {}, idempotent: true }),
	});
	watching = false;
	const text = await res.text();
	expect(res.status, `${key}: ${text}`).toBeLessThan(300);
	const answer: Body = text ? JSON.parse(text) : null;
	expect(
		personalReads().filter((t) => !MAY_READ(key).includes(t)),
		key,
	).toEqual([]);
	if (Array.isArray(answer?.changes)) {
		const ids = [
			...answer.changes,
			...answer.unchanged,
			...answer.unavailable,
		].map((f: { id: string }) => f.id);
		expect(
			ids.filter((id: string) => !SHARED_FIGURE.test(id)),
			key,
		).toEqual([]);
	}
	return answer;
}

const status = async (
	who: Record<string, string>,
	method: string,
	path: string,
	body: unknown,
) => {
	const res = await call(path, {
		method,
		headers: { ...OWN_IP, ...who },
		body,
		idempotent: true,
	});
	return { status: res.status, body: (await res.json()) as Body };
};

const ref = (id: string) => ({ type: "user" as const, id });

describe("shared costs of a protected account", () => {
	let me: string;
	let bob: string;
	let bobHeaders: Record<string, string>;
	let bobCategory: string;

	const dinner = (extra: object = {}) => ({
		id: randomUUID(),
		description: "Dinner",
		amount: "30.00",
		currency: "USD",
		date: "2026-10-05",
		paidBy: ref(me),
		splitMode: "EQUAL",
		splitWith: [ref(me), ref(bob)],
		...extra,
	});
	/** Someone's own expense of 30.00 split with Ann, filed under a category of theirs. */
	const theirDinner = async (payer: string, categoryId?: string) =>
		(
			await fixtureDb.sharedTransaction.create({
				data: {
					description: "Their dinner",
					amount: "30",
					currency: "USD",
					date: new Date("2026-10-06T12:00:00Z"),
					categoryId,
					paidByType: "user",
					paidById: payer,
					createdByType: "user",
					createdById: payer,
					splitParticipants: {
						create: [me, payer].map((id) => ({
							participantType: "user" as const,
							participantId: id,
							shareAmount: "15",
							verificationStatus:
								id === me ? ("PENDING" as const) : ("ACCEPTED" as const),
						})),
					},
				},
			})
		).id;

	beforeAll(async () => {
		me = (await createTestUser()).user.id;
		bob = (await createTestUser()).user.id;
		bobCategory = (
			await fixtureDb.category.create({
				data: { userId: bob, name: "Bob's food", color: "blue" },
			})
		).id;
		await adminDb.user.update({
			where: { id: me },
			data: { protectionState: "ON" },
		});
		headers = await asMobile(me);
		bobHeaders = await asMobile(bob);
	});

	it("P32: adds, edits, deletes and answers shared expenses", async () => {
		const add = dinner();
		const preview = await ann("POST", "/shared-expenses/preview", add);
		expect(preview.changes.map((c: Body) => [c.id, c.delta.minor])).toEqual([
			["owed.owedToYou", 1500],
		]);
		const made = await ann("POST", "/shared-expenses", add);
		const path = `/shared-expenses/${made.id}`;
		expect((await ann("GET", path)).title).toBe("Dinner");
		const edit = { ...add, id: undefined, amount: "50.00" };
		await ann("POST", `${path}/preview`, edit);
		const edited = await ann("PUT", path, edit);
		expect((await ann("GET", path)).amount.minor).toBe(5000);
		await ann("POST", "/shared-expenses/undo", { token: edited.undo });
		expect((await ann("GET", path)).amount.minor).toBe(3000);
		await ann("POST", `${path}/delete/preview`, { confirmUnsettled: true });
		const gone = await ann("DELETE", path, { confirmUnsettled: true });
		await ann("POST", "/shared-expenses/undo", { token: gone.undo });
		expect((await ann("GET", path)).amount.minor).toBe(3000);

		const bobs = `/shared-expenses/${await theirDinner(bob, bobCategory)}`;
		// Bob's category stays visible on his split, as before.
		expect((await ann("GET", bobs)).category?.id).toBe(bobCategory);
		// Someone she shares nothing else with, so nothing settles against it.
		const carl = (await createTestUser()).user.id;
		const theirs = `/shared-expenses/${await theirDinner(carl)}`;
		await ann("POST", `${theirs}/accept/preview`);
		const accepted = await ann("POST", `${theirs}/accept`);
		await ann("POST", "/shared-expenses/undo", { token: accepted.undo });
		await ann("POST", `${theirs}/reject/preview`);
		const rejected = await ann("POST", `${theirs}/reject`);
		await ann("POST", "/shared-expenses/undo", { token: rejected.undo });
		await ann("POST", `${theirs}/fix-requests/preview`);
		const asked = await ann("POST", `${theirs}/fix-requests`);
		await ann("POST", "/corrections/undo", { token: asked.undo });
	});

	it("refuses the caller's own category or envelope on a shared row", async () => {
		// The rows are gone and nothing can bring one back, so an id the phone
		// still knows names nothing: the write is refused and stores nothing.
		const own = randomUUID();
		const before = await adminDb.sharedTransaction.count();
		for (const path of ["/shared-expenses", "/shared-expenses/preview"]) {
			const res = await status(headers, "POST", path, dinner({ categoryId: own }));
			expect(res, path).toMatchObject({ status: 404 });
		}
		expect(await adminDb.sharedTransaction.count()).toBe(before);
		const forgive = await status(headers, "POST", "/budget/forgive", {
			id: randomUUID(),
			participant: ref(bob),
			amount: "1.00",
			currency: "USD",
			envelopeId: own,
		});
		expect(forgive.status).toBeGreaterThanOrEqual(400);
		expect(forgive.status).toBeLessThan(500);
		expect(await adminDb.settlement.count({ where: { toParticipantId: me } })).toBe(
			0,
		);
		// The routes that only store a link are not open at all.
		expect(
			await status(headers, "POST", "/budget/project-routing", {}),
		).toMatchObject({ status: 403, body: { code: "protected_account" } });
	});

	/** Bob's project with these people as editors, and his expense in it with Ann. */
	const bobsProject = async (editors: string[]) =>
		(
			await fixtureDb.project.create({
				data: {
					name: "Shared flat",
					createdById: bob,
					participants: {
						create: [bob, ...editors].map((id) => ({
							participantType: "user" as const,
							participantId: id,
							role: id === bob ? ("ORGANIZER" as const) : ("EDITOR" as const),
						})),
					},
				},
			})
		).id;
	const stored = (id: string) =>
		adminDb.sharedTransaction.findUniqueOrThrow({
			where: { id },
			include: { splitParticipants: true },
		});

	it("P32: an edit by a protected editor keeps another member's categories", async () => {
		const projectId = await bobsProject([me]);
		const id = await theirDinner(bob, bobCategory);
		await adminDb.sharedTransaction.update({
			where: { id },
			data: { projectId },
		});
		const bobsShare = { transactionId: id, participantId: bob };
		await adminDb.splitParticipant.updateMany({
			where: bobsShare,
			data: { categoryId: bobCategory, categorySource: "USER" },
		});
		const shareOf = async () =>
			(await stored(id)).splitParticipants.find((p) => p.participantId === bob);
		const was = await shareOf();
		const edit = {
			...dinner({ projectId }),
			id: undefined,
			paidBy: ref(bob),
			description: "Renamed",
		};
		await ann("POST", `/shared-expenses/${id}/preview`, edit);
		await ann("PUT", `/shared-expenses/${id}`, edit);
		expect(await stored(id)).toMatchObject({
			description: "Renamed",
			categoryId: bobCategory,
		});
		// A new amount writes every share again.
		await ann("PUT", `/shared-expenses/${id}`, { ...edit, amount: "50.00" });
		expect((await stored(id)).categoryId).toBe(bobCategory);
		expect(await shareOf()).toMatchObject({
			id: was?.id,
			categoryId: bobCategory,
			categorySource: "USER",
		});
		expect((await shareOf())?.shareAmount.toString()).toBe("25");
		// Bob is not protected: left out still clears it for him.
		expect(
			(await status(bobHeaders, "PUT", `/shared-expenses/${id}`, edit)).status,
		).toBe(200);
		expect((await stored(id)).categoryId).toBeNull();
	});

	it("P32: undoes an edit made before protection without the category that is gone", async () => {
		const cleo = (await createTestUser()).user.id;
		const cleoHeaders = await asMobile(cleo);
		const projectId = await bobsProject([cleo]);
		const own = (
			await fixtureDb.category.create({
				data: { userId: cleo, name: "Private", color: "blue" },
			})
		).id;
		const body = {
			...dinner({ projectId }),
			id: undefined,
			paidBy: ref(cleo),
			splitWith: [ref(cleo), ref(bob)],
			categoryId: own,
		};
		// One she edits herself, one Bob edits: both undo tokens name her category.
		const undos: [string, Record<string, string>, string][] = [];
		for (const editor of [cleoHeaders, bobHeaders]) {
			const made = await status(cleoHeaders, "POST", "/shared-expenses", body);
			const id = made.body.id as string;
			const edited = await status(editor, "PUT", `/shared-expenses/${id}`, {
				...body,
				description: "Edited",
			});
			expect(edited.status, JSON.stringify(edited.body)).toBe(200);
			undos.push([id, editor, edited.body.undo]);
		}
		await adminDb.category.delete({ where: { id: own } });
		await adminDb.user.update({
			where: { id: cleo },
			data: { protectionState: "ON" },
		});
		for (const [id, editor, token] of undos) {
			for (const path of ["/shared-expenses/undo/preview", "/shared-expenses/undo"])
				if (path.endsWith("undo") || editor === bobHeaders) {
					const done = await status(editor, "POST", path, { token });
					expect(done.status, JSON.stringify(done.body)).toBe(200);
				}
			expect(await stored(id)).toMatchObject({
				description: "Dinner",
				categoryId: null,
			});
		}
	});

	it("writes no share category and no envelope to the shared history", async () => {
		const id = await theirDinner(bob, bobCategory);
		await adminDb.splitParticipant.updateMany({
			where: { transactionId: id, participantId: bob },
			data: { categoryId: bobCategory, categorySource: "USER" },
		});
		const gone = await status(bobHeaders, "DELETE", `/shared-expenses/${id}`, {
			confirmUnsettled: true,
		});
		expect(gone.status, JSON.stringify(gone.body)).toBe(200);
		const entry = await adminDb.auditLogEntry.findFirstOrThrow({
			where: { targetId: id, action: "DELETED" },
		});
		const { splitParticipants } = entry.changes as Body;
		expect(splitParticipants).toHaveLength(2);
		for (const share of splitParticipants) {
			expect(share).not.toHaveProperty("categoryId");
			expect(share).not.toHaveProperty("categorySource");
		}
	});

	it("P32: shows people and what is owed, and remembers a new person", async () => {
		const sam = await ann("POST", "/people", { name: "Sam" });
		expect(sam.type).toBe("shadow");
		// Someone new who owes her half of 30.00.
		const carl = (await createTestUser()).user.id;
		await ann(
			"POST",
			"/shared-expenses",
			dinner({ splitWith: [ref(me), ref(carl)] }),
		);
		const { people } = await ann("GET", "/people");
		expect(
			people.find((p: Body) => p.person.key === `user:${carl}`)?.net,
		).toEqual({ minor: 1500, currency: "USD" });
		expect((await ann("GET", `/people/user/${carl}`)).net).toEqual({
			minor: 1500,
			currency: "USD",
		});
		await ann("GET", `/people/user/${bob}/ledger`);
		await ann("GET", `/people/user/${bob}/settle`);
		await ann("PUT", "/payment-methods", {
			methods: [{ type: "venmo", identifier: "@ann", visibility: "PUBLIC" }],
		});
		expect((await ann("GET", "/payment-methods")).items).toHaveLength(1);
		await ann("GET", `/people/user/${bob}/payment-methods`);
	});

	it("P32: records, confirms and takes back payments", async () => {
		await ann("POST", "/shared-expenses", dinner({ amount: "100.00" }));
		await ann("POST", `/people/user/${bob}/remind`);
		const received = {
			person: ref(bob),
			direction: "incoming",
			amount: "5.00",
			currency: "USD",
		};
		await ann("POST", "/payments/preview", received);
		const paid = await ann("POST", "/payments", received);
		await ann("POST", "/payments/undo", { token: paid.undo });
		const claim = await status(bobHeaders, "POST", "/payments", {
			...received,
			person: ref(me),
			direction: "outgoing",
		});
		const id = claim.body.id;
		await ann("POST", `/payments/${id}/confirm/preview`);
		await ann("POST", `/payments/${id}/confirm`);
		expect(
			(await adminDb.payment.findUniqueOrThrow({ where: { id } })).status,
		).toBe("FINALIZED");
	});

	it("P32: lets a balance go without a budget on the server", async () => {
		const input = {
			id: randomUUID(),
			participant: ref(bob),
			amount: "2.00",
			currency: "USD",
			envelopeId: null,
		};
		await ann("POST", "/budget/forgive/preview", input);
		const done = await ann("POST", "/budget/forgive", input);
		expect(done.result).toMatchObject({ charged: null, envelopeId: null });
		const logged = await adminDb.auditLogEntry.findFirstOrThrow({
			where: { action: "FORGIVEN", actorId: me },
		});
		expect(logged.changes).toMatchObject({ paymentId: input.id });
		expect(logged.changes).not.toHaveProperty("envelopeId");
		await ann("POST", "/budget/undo/preview", { token: done.undo });
		await ann("POST", "/budget/undo", { token: done.undo });
		const stored = () => adminDb.payment.count({ where: { id: input.id } });
		expect(await stored()).toBe(0);
		await ann("POST", "/budget/forgive", input);
		await ann("POST", "/budget/unforgive", { paymentId: input.id });
		expect(await stored()).toBe(0);
	});

	it("P32: refuses every other budget token from the token alone", async () => {
		// Each inverse a budget token can name, from the contract's answers.
		const ops = budgetUndoResultSchema.options.map((o) => o.shape.kind.value);
		const others = ops.filter((op) => op !== "forgive.undo");
		expect(others.length).toBe(ops.length - 1);
		expect(others.length).toBeGreaterThan(10);
		for (const op of others) {
			const token = mintUndo(me, "budget", op, {
				args: {},
				guard: { table: "splitParticipant", id: "x" },
				stamp: "s",
			});
			for (const path of ["/budget/undo", "/budget/undo/preview"]) {
				statements.length = 0;
				watching = true;
				const refused = await status(headers, "POST", path, { token });
				watching = false;
				expect(refused, `${path} ${op}`).toMatchObject({
					status: 403,
					body: { code: "protected_account" },
				});
				expect(personalReads(), `${path} ${op}`).toEqual([]);
				expect(statements.join("\n")).not.toMatch(
					/"(split_participant|project_participant|settlement|payment)"/,
				);
			}
		}
	});

	it("P32: runs a project from start to end", async () => {
		const made = await ann("POST", "/projects", {
			name: "Trip",
			primaryCurrency: "USD",
		});
		const path = `/projects/${made.id}`;
		await ann("PATCH", path, { description: "Two weeks" });
		// How a project counts in her own budget and reports stays on her phone.
		expect(
			await status(headers, "PUT", `${path}/analytics-exclusion`, {
				exclude: true,
			}),
		).toMatchObject({ status: 403, body: { code: "protected_account" } });
		await ann("POST", `${path}/members`, {
			person: ref(bob),
			role: "CONTRIBUTOR",
		});
		const sam = await ann("POST", "/people", { name: "Sam two" });
		const samRef = { type: sam.type, id: sam.id };
		await ann("POST", `${path}/members`, { person: samRef });
		expect((await ann("GET", `${path}/members`)).items).toHaveLength(3);
		const member = `${path}/members/${sam.type}/${sam.id}`;
		await ann("POST", `${member}/dates/preview`, { joinedOn: "2026-10-01" });
		await ann("PUT", `${member}/dates`, { joinedOn: "2026-10-01" });
		await ann("DELETE", member);
		const link = await ann("POST", `${path}/magic-links`, {
			roleGranted: "CONTRIBUTOR",
		});
		expect((await ann("GET", `${path}/magic-links`)).items).toHaveLength(1);
		await ann("DELETE", `${path}/magic-links/${link.id}`);
		await ann("POST", `${path}/magic-links/reset`, { role: "VIEWER" });

		await ann("POST", "/shared-expenses", dinner({ projectId: made.id }));
		expect((await ann("GET", path)).name).toBe("Trip");
		expect(
			(await ann("GET", "/projects")).items.map((p: Body) => p.id),
		).toContain(made.id);
		await ann("GET", `${path}/summary`);
		await ann("GET", `${path}/settle-all/plan`);
		await ann("POST", `${path}/settle-all/preview`);
		const settled = await ann("POST", `${path}/settle-all`);
		expect(settled.settled).toHaveLength(1);
		await ann("POST", `${path}/settle-all/undo`, { token: settled.undo });
		await ann("POST", `${path}/preview`);
		await ann("DELETE", path);

		const his = await fixtureDb.project.create({
			data: {
				name: "Bob's trip",
				createdById: bob,
				participants: {
					create: {
						participantType: "user",
						participantId: bob,
						role: "ORGANIZER",
					},
				},
			},
		});
		const invite = await adminDb.magicLink.create({
			data: { projectId: his.id, createdById: bob },
		});
		await ann("POST", "/projects/join", { linkId: invite.id });
		await ann("GET", "/sync/shared-rows");
	});

	it("reads and marks notices about shared things, and none that named a recurring expense", async () => {
		await adminDb.notification.deleteMany({ where: { userId: me } });
		const notice = (type: "EXPENSE_SPLIT" | "RECURRING_DUE") => ({
			userId: me,
			type,
			title: "",
			body: "",
			data: {},
		});
		const shared = await adminDb.notification.create({
			data: notice("EXPENSE_SPLIT"),
		});
		const personal = await adminDb.notification.create({
			data: notice("RECURRING_DUE"),
		});
		const listed = await ann("GET", "/notifications");
		expect(listed.items.map((n: { id: string }) => n.id)).toEqual([shared.id]);
		expect(await ann("GET", "/notifications/unread-count")).toEqual({
			count: 1,
		});
		expect(
			await status(headers, "POST", `/notifications/${personal.id}/read`, {}),
		).toMatchObject({ status: 404 });
		await ann("POST", `/notifications/${shared.id}/read`);
		expect(await ann("POST", "/notifications/read-all")).toEqual({ count: 0 });
	});

	it("takes the plain settings of a protected account and refuses its income before a row is read", async () => {
		expect(
			await ann("PATCH", "/settings", { language: "es", numberFormat: null }),
		).toMatchObject({ language: "es", monthlyIncome: null });
		expect(
			await ann("PUT", "/entry/default-rate-types/ARS", { rateType: "blue" }),
		).toMatchObject({ items: [{ homeCurrency: "ARS", rateType: "blue" }] });
		statements.length = 0;
		watching = true;
		const refused = await status(headers, "PATCH", "/settings", {
			language: "en",
			monthlyIncome: { minor: 100, currency: "USD" },
		});
		watching = false;
		expect(refused).toMatchObject({
			status: 403,
			body: { code: "protected_account" },
		});
		expect(statements.join("\n")).not.toMatch(/UPDATE\s+("public"\.)?"user"/i);
		const row = await adminDb.user.findUniqueOrThrow({ where: { id: me } });
		expect([row.language, row.monthlyIncome]).toEqual(["es", null]);
	});

	it("P32: finalizes a payment the protected person left unanswered, reading no personal row", async () => {
		const claim = await status(bobHeaders, "POST", "/payments", {
			person: ref(me),
			direction: "outgoing",
			amount: "3.00",
			currency: "USD",
		});
		const id = claim.body.id;
		// The job takes everybody's payments, also what another file left in this
		// database: only this one has waited long enough.
		await adminDb.settlement.updateMany({
			where: { status: "PROPOSED" },
			data: { initiatedAt: new Date() },
		});
		await adminDb.settlement.updateMany({
			where: { paymentGroupId: id },
			data: { initiatedAt: new Date(Date.now() - 8 * 86_400_000) },
		});
		statements.length = 0;
		watching = true;
		const { finalized, overClaimed } = await finalizeStaleProposedPayments();
		watching = false;
		expect({ finalized, overClaimed }).toEqual({ finalized: 1, overClaimed: 0 });
		expect(
			(await adminDb.payment.findUniqueOrThrow({ where: { id } })).status,
		).toBe("FINALIZED");
		expect(personalReads()).toEqual([]);
	});

	it("P32: the story used every shared route the allowlist names", () => {
		const shared = Object.entries(V1_ALLOWED)
			.filter(([, why]) => why.startsWith("Shared:"))
			.map(([key]) => key);
		expect(shared.length).toBeGreaterThan(40);
		expect(shared.filter((key) => !used.has(key))).toEqual([]);
	});

	it("leaves no personal link of the protected person on any shared row", async () => {
		const rows = await adminDb.sharedTransaction.findMany({
			where: { createdById: me },
			include: { splitParticipants: { where: { participantId: me } } },
		});
		expect(rows.length).toBeGreaterThan(0);
		const cleared = SEALED_COLUMNS.SplitParticipant.cleared;
		for (const row of rows) {
			expect(row).toMatchObject(SEALED_COLUMNS.SharedTransaction.cleared);
			for (const share of row.splitParticipants)
				expect(share).toMatchObject(cleared);
		}
		const memberships = await adminDb.projectParticipant.findMany({
			where: { participantType: "user", participantId: me },
		});
		expect(memberships.length).toBeGreaterThan(0);
		for (const row of memberships)
			expect(row).toMatchObject(SEALED_COLUMNS.ProjectParticipant.cleared);
	});
});
