/**
 * Integration Test Suite 2: Project and Billing Period Lifecycle
 *
 * Which period an expense joins, and who may do what in a project. Uses a
 * stateful mock DB and the service classes directly. Closing and settling a
 * period are tested through their procedures on Postgres
 * (billing-periods.pg.test.ts, settle-period.pg.test.ts).
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("~/server/services/notifications", () => ({
	createNotification: vi.fn().mockResolvedValue(undefined),
	resolveParticipantName: vi.fn().mockResolvedValue("Test User"),
	participantLabel: vi.fn().mockResolvedValue("Test User"),
}));

import { requireProjectRole } from "./project-permissions";
import {
	addBillingPeriod,
	addProject,
	addProjectParticipant,
	createStatefulDb,
	makeUserRef,
} from "./test-utils";
import { SharedTransactionService } from "./transaction.service";

const ALICE = "alice";
const BOB = "bob";
const aliceRef = makeUserRef(ALICE);
const bobRef = makeUserRef(BOB);

// ── Suite 2A: Project setup and billing period creation ───────────────────────

describe("Suite 2A: Project with billing period: expense auto-linking", () => {
	let db: ReturnType<typeof createStatefulDb>;
	let projectId: string;
	let periodId: string;

	beforeEach(() => {
		db = createStatefulDb();

		// Set up a project with billing cycles and alice as ORGANIZER
		const project = addProject(db, {
			createdById: ALICE,
			billingCycleLength: "MONTHLY",
		});
		projectId = project.id;

		addProjectParticipant(db, {
			projectId,
			participantType: "user",
			participantId: ALICE,
			role: "ORGANIZER",
		});
		addProjectParticipant(db, {
			projectId,
			participantType: "user",
			participantId: BOB,
			role: "CONTRIBUTOR",
		});

		// Add an OPEN billing period
		const period = addBillingPeriod(db, {
			projectId,
			label: "March 2026",
			startDate: new Date("2026-03-01"),
			endDate: new Date("2026-03-31"),
			status: "OPEN",
		});
		periodId = period.id;
	});

	it("expense created in an ONGOING project auto-links to the open billing period", async () => {
		const txService = new SharedTransactionService(db as never, aliceRef);

		const result = await txService.create({
			amount: 100,
			currency: "USD",
			description: "Office supplies",
			date: new Date("2026-03-15"),
			paidBy: aliceRef,
			splitWith: [aliceRef, bobRef],
			splitMode: "EQUAL",
			projectId,
		});

		expect(result.transaction.billingPeriodId).toBe(periodId);
		expect(result.backdatedWarning).toBeNull();
	});

	it("expense dated before the period start produces a backdated warning", async () => {
		const txService = new SharedTransactionService(db as never, aliceRef);

		const result = await txService.create({
			amount: 50,
			currency: "USD",
			description: "February expense",
			date: new Date("2026-02-15"), // before period start 2026-03-01
			paidBy: aliceRef,
			splitWith: [aliceRef, bobRef],
			splitMode: "EQUAL",
			projectId,
		});

		// Still goes into the OPEN period but with a warning
		expect(result.transaction.billingPeriodId).toBe(periodId);
		expect(result.backdatedWarning).not.toBeNull();
		expect(result.backdatedWarning?.periodLabel).toBe("March 2026");
	});

	it("expense created with a future date works: date is metadata only", async () => {
		const txService = new SharedTransactionService(db as never, aliceRef);

		// Future date: March 25 (still within the open period)
		const result = await txService.create({
			amount: 75,
			currency: "USD",
			description: "Upcoming event",
			date: new Date("2026-03-25"),
			paidBy: aliceRef,
			splitWith: [aliceRef, bobRef],
			splitMode: "EQUAL",
			projectId,
		});

		expect(result.transaction.date).toEqual(new Date("2026-03-25"));
		expect(result.transaction.billingPeriodId).toBe(periodId);
		expect(result.backdatedWarning).toBeNull();
	});

	it("contributor can create expenses in a project they're a member of", async () => {
		// Bob is CONTRIBUTOR: he should be able to create expenses
		const bobTxService = new SharedTransactionService(db as never, bobRef);

		const result = await bobTxService.create({
			amount: 60,
			currency: "USD",
			description: "Bob's expense",
			date: new Date("2026-03-10"),
			paidBy: bobRef,
			splitWith: [aliceRef, bobRef],
			splitMode: "EQUAL",
			projectId,
		});

		expect(result.transaction).toBeDefined();
		expect(result.transaction.createdById).toBe(BOB);
		expect(result.transaction.billingPeriodId).toBe(periodId);
	});

	it("non-member cannot create expenses in a project: FORBIDDEN", async () => {
		const carolRef = makeUserRef("carol");
		// carol is not a project participant
		const carolTxService = new SharedTransactionService(db as never, carolRef);

		await expect(
			carolTxService.create({
				amount: 50,
				currency: "USD",
				description: "Carol's attempt",
				date: new Date("2026-03-10"),
				paidBy: carolRef,
				splitWith: [aliceRef, carolRef],
				splitMode: "EQUAL",
				projectId,
			}),
		).rejects.toThrow("You are not a participant of this project");
	});

	it("expense without projectId does NOT auto-link to any billing period", async () => {
		const txService = new SharedTransactionService(db as never, aliceRef);

		const result = await txService.create({
			amount: 50,
			currency: "USD",
			description: "Personal expense, no project",
			date: new Date("2026-03-10"),
			paidBy: aliceRef,
			splitWith: [aliceRef, bobRef],
			splitMode: "EQUAL",
			// No projectId
		});

		expect(result.transaction.projectId).toBeNull();
		expect(result.transaction.billingPeriodId).toBeNull();
	});
});

// ── Suite 2B: New expenses after a period closes ──────────────────────────────

describe("Suite 2B: New expenses after a period closes", () => {
	let db: ReturnType<typeof createStatefulDb>;
	let projectId: string;
	let openPeriodId: string;

	beforeEach(() => {
		db = createStatefulDb();

		const project = addProject(db, {
			createdById: ALICE,
			billingCycleLength: "MONTHLY",
		});
		projectId = project.id;

		addProjectParticipant(db, {
			projectId,
			participantType: "user",
			participantId: ALICE,
			role: "ORGANIZER",
		});
		addProjectParticipant(db, {
			projectId,
			participantType: "user",
			participantId: BOB,
			role: "CONTRIBUTOR",
		});

		const period = addBillingPeriod(db, {
			projectId,
			label: "March 2026",
			startDate: new Date("2026-03-01"),
			endDate: new Date("2026-03-31"),
			status: "OPEN",
		});
		openPeriodId = period.id;
	});

	it("new expense after period close goes into the NEW open period", async () => {
		// Create first expense in the open period
		const txService = new SharedTransactionService(db as never, aliceRef);
		await txService.create({
			amount: 100,
			currency: "USD",
			description: "March expense",
			date: new Date("2026-03-15"),
			paidBy: aliceRef,
			splitWith: [aliceRef, bobRef],
			splitMode: "EQUAL",
			projectId,
		});

		// Close the period: add a new OPEN period (simulates billingPeriod.closeCurrent)
		const oldPeriod = db._stores.billingPeriods.get(openPeriodId)!;
		db._stores.billingPeriods.set(openPeriodId, {
			...oldPeriod,
			status: "CLOSING",
		});

		const newPeriod = addBillingPeriod(db, {
			projectId,
			label: "April 2026",
			startDate: new Date("2026-04-01"),
			endDate: new Date("2026-04-30"),
			status: "OPEN",
		});

		// Create a new expense: should link to the new OPEN period
		const result = await txService.create({
			amount: 50,
			currency: "USD",
			description: "April expense",
			date: new Date("2026-04-10"),
			paidBy: aliceRef,
			splitWith: [aliceRef, bobRef],
			splitMode: "EQUAL",
			projectId,
		});

		expect(result.transaction.billingPeriodId).toBe(newPeriod.id);
	});

});

// ── Suite 2C: Project membership and permissions ──────────────────────────────

describe("Suite 2C: Project membership and role enforcement", () => {
	let db: ReturnType<typeof createStatefulDb>;
	let projectId: string;

	beforeEach(() => {
		db = createStatefulDb();

		const project = addProject(db, { createdById: ALICE });
		projectId = project.id;

		addProjectParticipant(db, {
			projectId,
			participantType: "user",
			participantId: ALICE,
			role: "ORGANIZER",
		});
		addProjectParticipant(db, {
			projectId,
			participantType: "user",
			participantId: BOB,
			role: "VIEWER",
		});
	});

	it("ORGANIZER passes requireProjectRole check", async () => {
		const pp = await requireProjectRole(
			db as never,
			projectId,
			"user",
			ALICE,
			"ORGANIZER",
		);
		expect(pp.role).toBe("ORGANIZER");
	});

	it("VIEWER fails CONTRIBUTOR requireProjectRole check", async () => {
		await expect(
			requireProjectRole(db as never, projectId, "user", BOB, "CONTRIBUTOR"),
		).rejects.toThrow("This action requires the CONTRIBUTOR role or higher");
	});

	it("non-member fails any requireProjectRole check", async () => {
		await expect(
			requireProjectRole(db as never, projectId, "user", "carol", "VIEWER"),
		).rejects.toThrow("You are not a participant of this project");
	});

	it("VIEWER passes VIEWER requireProjectRole check", async () => {
		const pp = await requireProjectRole(
			db as never,
			projectId,
			"user",
			BOB,
			"VIEWER",
		);
		expect(pp.role).toBe("VIEWER");
	});
});
