/**
 * One body walk as a test: the people, the walk and what it has to show. The
 * files that call it split the writes between them, so that they run side by
 * side; every write is in one of them by its name, a new one too.
 */
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { ImportQueueService } from "~/server/services/import-queue.service";
import { CLOCK } from "~/server/services/protection/switch-test-support";
import {
	dropParityRates,
	type RateSeed,
	seedParityRates,
} from "~/test/parity/rates";
import { adminDb, createTestUser, sealedSuite } from "~/test/pg-harness";
import { Base } from "./changes";
import { type Person, person } from "./people";
import { RULES } from "./rules";
import { takesToken, Walk } from "./walk";
import {
	authEndpoints,
	type SignedIn,
	signIn,
	trpcWrites,
	v1Writes,
	type Write,
} from "./writes";

export const allWrites = () => [
	...v1Writes(),
	...trpcWrites(),
	...authEndpoints(),
];
/** The budget's writes measure two years of months each: they are walked on their own. */
export const isBudget = (write: Write) =>
	/^envelope\.|^\w+ \/budget/.test(write.name);

/** What people share: about half of the others over API v1. */
export const isAboutPeople = (write: Write) =>
	/^\w+ \/(corrections|payments|people|projects|shared-expenses)\b/.test(
		write.name,
	);

/** A person with an ordinary account, a stranger to them, and the rows there were before the stranger came. */
export function walkers() {
	const world = {} as {
		base: Base;
		caller: Person;
		as: SignedIn;
		victim: Person;
		theirs: ReadonlySet<string>;
	};
	let rates: RateSeed;
	beforeAll(async () => {
		// It goes on after the answer, for every account's jobs, and would write into the next call.
		for (const work of ["processQueue", "processGlobalQueue"] as const)
			vi.spyOn(
				ImportQueueService.prototype as never as Record<
					typeof work,
					() => Promise<void>
				>,
				work,
			).mockResolvedValue();
		rates = await seedParityRates(30);
		world.base = await Base.open();
		await world.base.startEmpty();
		// A server has an admin; without one the first account becomes it, and
		// CLOCK makes every sign-up of the walk the oldest.
		const { user: admin } = await createTestUser();
		await adminDb.user.update({
			where: { id: admin.id },
			data: { role: "ADMIN" },
		});
		world.victim = await person(world.base, 5, { planted: true });
		const rows = await world.base.rows();
		world.theirs = new Set(
			rows
				// Notes a trigger leaves itself and sweeps at any later payment.
				.filter((r) => r.table !== '"public"."payment_tx_note"')
				.map((r) => r.table + r.text),
		);
		world.caller = await person(world.base, 6);
		vi.useFakeTimers({ toFake: ["Date"], now: CLOCK });
		world.as = await signIn(world.caller.userId);
		await world.base.keepBase();
	}, 60_000);
	afterAll(async () => {
		vi.useRealTimers();
		vi.restoreAllMocks();
		await world.base.close();
		await dropParityRates(rates);
	});
	return world;
}

/** Why the sealed suite skips a walk: it gives rows new ids, and a sealed text opens under its own row's id only. */
export const SEALED = "the walks give stored rows other ids";

/** While working on one write: `ATTACK_ONLY='/profile|categories'` walks those alone. */
const only = process.env.ATTACK_ONLY;

/** For an account without the admin role: who asks is told no, whatever the body. */
const FOR_ADMINS = /needs the admin scope|"code":"UNAUTHORIZED"/;

/** Walks `writes` and expects nothing of it but what the rules say. */
export function itWalks(
	what: string,
	writes: () => Write[],
	atLeast: number,
): void {
	if (sealedSuite) return void it.skip(SEALED);
	const world = walkers();
	it(`${what}: extra fields and another person's ids change nothing and show nothing`, async () => {
		const walk = new Walk(world, RULES);
		const all = writes().filter((w) => !only || new RegExp(only).test(w.name));
		if (!only) expect(all.length).toBeGreaterThanOrEqual(atLeast);
		const [first, last] = [false, true].map((undo) =>
			all.filter((w) => takesToken(w) === undo),
		);
		for (const write of [...(first ?? []), ...(last ?? [])])
			await walk.walk(write);
		const { answers, bodiless, faults, calls } = walk.result;
		expect(faults).toEqual([]);

		// A route we close is not found, whatever is sent.
		const closed = new Set(all.filter((w) => w.closed).map((w) => w.name));
		expect(
			[...closed].flatMap((name) =>
				(answers.get(name)?.tries ?? ["never tried"])
					.filter((t) => !/^404 /.test(t))
					.map((t) => `${name}: ${t}`),
			),
		).toEqual([]);
		expect([...closed].filter((name) => answers.get(name)?.ok)).toEqual([]);

		// Each other one was let through once with a right body, or says why it cannot be.
		const turnedAway = all
			.filter((w) => !closed.has(w.name))
			.map((w) => ({ name: w.name, tries: answers.get(w.name)?.tries ?? [] }))
			.filter(({ name }) => !answers.get(name)?.ok);
		expect(
			turnedAway.filter(
				({ name, tries }) =>
					!(name in RULES.refused) &&
					!(tries.length > 0 && tries.every((t) => FOR_ADMINS.test(t))),
			),
		).toEqual([]);
		// And no reason outlives its need.
		expect(
			all
				.map((w) => w.name)
				.filter(
					(name) =>
						name in RULES.sayNothing && !walk.result.saidNothing.has(name),
				),
		).toEqual([]);
		const names = new Set(turnedAway.map((t) => t.name));
		expect(
			all
				.map((w) => w.name)
				.filter((name) => name in RULES.refused && !names.has(name)),
		).toEqual([]);
		expect(bodiless.filter((name) => !(name in RULES.refused))).toEqual([]);
		expect(calls["extra fields"]).toBeGreaterThanOrEqual(
			all.length - bodiless.length,
		);
	}, 600_000);
}
