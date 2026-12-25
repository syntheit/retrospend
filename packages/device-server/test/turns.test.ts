import { createDeviceDb } from "@retrospend/device-db";
import { describe, expect, it } from "vitest";
import { AsyncLocalStorage, leaveScopes } from "../src/stubs/async-hooks";
import { db, withDb } from "../src/stubs/db";
import { createTurns, Stuck, within } from "../src/turns";

const never = () => new Promise<never>(() => undefined);

describe("runs take turns", () => {
	it("in order, each after the one before ended", async () => {
		const inTurn = createTurns();
		const seen: string[] = [];
		const run = (name: string) =>
			inTurn(async () => {
				seen.push(`${name} in`);
				for (let i = 0; i < 20; i++) await null;
				seen.push(`${name} out`);
				return name;
			});
		expect(await Promise.all([run("a"), run("b"), run("c")])).toEqual([
			"a",
			"b",
			"c",
		]);
		expect(seen).toEqual(["a in", "a out", "b in", "b out", "c in", "c out"]);
	});

	it("refuses a run inside a run at once, and never runs it later", async () => {
		const inTurn = createTurns();
		let ran = false;
		const outer = inTurn(() =>
			inTurn(async () => {
				ran = true;
			}),
		);
		await expect(outer).rejects.toThrow(Stuck);
		expect(await inTurn(async () => "next")).toBe("next");
		expect(ran).toBe(false);
	});

	it("goes on after a run that throws, at once or later", async () => {
		const inTurn = createTurns();
		await expect(
			inTurn(() => {
				throw new Error("at once");
			}),
		).rejects.toThrow("at once");
		await expect(
			inTurn(() => Promise.reject(new Error("later"))),
		).rejects.toThrow("later");
		expect(await inTurn(async () => "next")).toBe("next");
	});

	it("goes on after a run that never ends", async () => {
		const inTurn = createTurns();
		const lost = inTurn(() => within(20, never));
		await expect(lost).rejects.toThrow("did not end in 20 ms");
		expect(await inTurn(async () => "next")).toBe("next");
	});
});

describe("transactions on the run's database", () => {
	type Db = { $transaction<T>(work: () => Promise<T>): Promise<T> };
	const device = db as unknown as Db;
	const inRun = <T>(work: () => Promise<T>) =>
		withDb(createDeviceDb().client as object, work);

	it("take turns when started side by side", async () => {
		expect(
			await inRun(() =>
				Promise.all([1, 2, 3].map((n) => device.$transaction(async () => n))),
			),
		).toEqual([1, 2, 3]);
	});

	it("refuse one inside another at once, and the database goes on", async () => {
		await inRun(async () => {
			await expect(
				device.$transaction(() => device.$transaction(async () => 1)),
			).rejects.toThrow("A transaction waits for the one it is inside of");
			expect(await device.$transaction(async () => 2)).toBe(2);
		});
	});

	it("go on after one that fails", async () => {
		await inRun(async () => {
			await expect(
				device.$transaction(() => Promise.reject(new Error("no"))),
			).rejects.toThrow("no");
			expect(await device.$transaction(async () => 2)).toBe(2);
		});
	});
});

it("a scope that lost work left behind is gone for the next run", () => {
	const scope = new AsyncLocalStorage<number>();
	void scope.run(1, never);
	expect(scope.getStore()).toBe(1);
	leaveScopes();
	expect(scope.getStore()).toBeUndefined();
});
