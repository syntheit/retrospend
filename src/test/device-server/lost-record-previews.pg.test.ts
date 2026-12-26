/**
 * A record that has nothing to do with what the person does changes nothing of
 * it, unreadable or given up: every write a phone previews, and its preview,
 * answer as on a phone that has every record. One exception while it is
 * unreadable: a write that makes the figures of a closed month, which nobody can
 * say then, is refused. The real store, database and handlers, through the
 * client the app uses.
 */
import { randomUUID } from "node:crypto";
import { beforeAll, expect, it, vi } from "vitest";
import { accounts } from "../device-db/scenario/accounts";
import { budget } from "../device-db/scenario/budget";
import { categories } from "../device-db/scenario/categories";
import { expenses, moves, recurring } from "../device-db/scenario/entries";
import { plans, rules } from "../device-db/scenario/plans";
import { worldOf } from "../device-db/scenario/world";
import { seedMore } from "../device-db/seed-more";
import { adminDb } from "../pg-harness";
import {
	askOver,
	isPreview,
	PREVIEWED,
	type World,
	without,
	writeNamed,
} from "./lost-record-support";
import { on, switchSuite } from "./protection-switch-support";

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

let w: World;
/** A category nothing is filed under, and of a kind the scenario takes none of. */
const lost = randomUUID();
beforeAll(async () => {
	w = await on({
		before: async (userId, ledger) => {
			if (ledger) await seedMore(ledger);
			await adminDb.importJob.deleteMany({ where: { userId } });
		},
	});
	const made = await askOver(w, w.phone.store, "categories.create", {
		id: lost,
		name: "Nothing in it",
		kind: "income",
		color: "blue",
	});
	expect(made.code).toBeUndefined();
	expect((await w.phone.store.sync()).status).toBe("ok");
}, 240_000);

const REFUSED = "record_unreadable, then record_unreadable";

it("every write a phone previews, and its preview, answer as without the loss", async () => {
	const { store } = w.phone;
	const seen = new Set<string>();
	const found: string[] = [];
	const refused = new Set<string>();
	let preview: { route: string; input: unknown } | null = null;
	/** What a phone answers to the preview and then to the write. */
	async function codes(names: string[], isGone: boolean, write: unknown) {
		const phone = await without(w, new Set(names), w.phone, isGone);
		const { route, input } = preview as NonNullable<typeof preview>;
		const first = await askOver(w, phone.store, route, input);
		/** What the closed months say, without whether the person saw it. */
		const months = () =>
			JSON.stringify(
				phone
					.all("MonthClose")
					.map((m) => [m.month, m.revision, m.summary, m.checkpoint, m.recalc])
					.sort(([a], [b]) => Number(a) - Number(b)),
			);
		const before = months();
		const then = await askOver(w, phone.store, writeNamed(route), write);
		return {
			said: [first.code ?? "ok", then.code ?? "ok"].join(", then "),
			makesFigures: months() !== before,
		};
	}
	const call = async (route: string, input?: unknown) => {
		if (isPreview(route)) preview = { route, input };
		else if (preview && writeNamed(preview.route) === route) {
			seen.add(route);
			const whole = await codes([], false, input);
			for (const isGone of [false, true]) {
				const { said } = await codes([`Category:${lost}`], isGone, input);
				const isRefused = whole.makesFigures && !isGone;
				if (isRefused) refused.add(route);
				if (said !== (isRefused ? REFUSED : whole.said))
					found.push(
						`${route} ${isGone ? "given up" : "unread"}: ${said}; whole: ${JSON.stringify(whole)}`,
					);
			}
			preview = null;
		}
		const { value } = await askOver(w, store, route, input);
		if (!isPreview(route)) await store.sync();
		return value;
	};
	const world = await worldOf(call, () => "", {
		home: "ARS",
		today: new Date().toISOString().slice(0, 10),
		bobId: w.bobId as string,
		hiddenProjectId: w.ledger?.hiddenProjectId as string,
		guestId: "",
		rateIds: [],
		envelopeIds: w.ledger?.envelopeIds as string[],
	});
	const { undo } = world;
	// A step this ledger has nothing to do for gives nothing to undo.
	world.undo = async (group, write) =>
		write?.undo ? undo(group, write) : undefined;
	for (const part of [
		accounts,
		expenses,
		moves,
		recurring,
		categories,
		budget,
		plans,
		rules,
	])
		await part(world);
	const { both, id } = world;
	await both("budget.confirmStartingMoney", { id: id(91), amount: "1500" });
	await both("budget.setup", { style: "LIMITS", groups: [], envelopes: [] });
	await both("budget.reset", { batchId: id(90) });
	expect(found).toEqual([]);
	// There were some to refuse, and all of them change the budget.
	expect(refused.size).toBeGreaterThan(0);
	expect([...refused].filter((r) => !r.startsWith("budget."))).toEqual([]);
	expect([...PREVIEWED].filter((route) => !seen.has(route))).toEqual([]);
}, 1_800_000);
