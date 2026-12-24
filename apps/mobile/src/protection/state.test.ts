import { endProtectionWithoutKeys } from "./endProtection";
import type { KeyStatus } from "./key-holder";
import {
	askProtection,
	createProtectionState,
	readBackProtection,
} from "./state";

jest.mock("@/crypto/native", () => ({ getPrimitives: jest.fn() }));
jest.mock("@retrospend/api-contract", () => ({}));

// What the phone believes about an account's protection. The keystore is a
// map that outlives each state object, so a new object over the same map is an
// app restart (and what is left after a sign-out: nothing here is told of one).
const SCOPE = "https://money.example.test|u1";

function phone() {
	const items = new Map<string, string>();
	let broken = false;
	const store = {
		getItemAsync: async (k: string) => {
			if (broken) throw new Error("locked");
			return items.get(k) ?? null;
		},
		setItemAsync: async (k: string, v: string) => {
			if (broken) throw new Error("locked");
			items.set(k, v);
		},
	};
	return {
		items,
		start: () => createProtectionState(store),
		breakStore: (now: boolean) => {
			broken = now;
		},
	};
}

describe("the protection state", () => {
	it("takes a fresh ON or OFF, reads a missing field as unprotected and any other value as protected", async () => {
		for (const [me, want] of [
			[{ protection: "ON" }, "protected"],
			[{ protection: "OFF" }, "unprotected"],
			[{}, "unprotected"],
			[{ protection: "TURNING_ON" }, "protected"],
			[{ protection: null }, "protected"],
		] as const) {
			const state = phone().start();
			expect(await state.learn(SCOPE, me)).toBe(want);
			expect(state.peek(SCOPE)).toBe(want);
		}
	});

	it("P47: a server that says OFF, or drops the field, after ON changes nothing, now or after a restart", async () => {
		const p = phone();
		const state = p.start();
		await state.learn(SCOPE, { protection: "ON" });
		expect(await state.learn(SCOPE, { protection: "OFF" })).toBe("protected");
		const later = p.start();
		expect(await later.learn(SCOPE, { protection: "OFF" })).toBe("protected");
		expect(await later.learn(SCOPE, {})).toBe("protected");
		expect(await p.start().load(SCOPE)).toBe("protected");
		// Another account on the same phone is not touched by it.
		expect(await later.load("https://money.example.test|u2")).toBe("unknown");
	});

	it("P47: an OFF racing an ON never lands on top of it", async () => {
		const p = phone();
		const state = p.start();
		await Promise.all([
			state.learn(SCOPE, { protection: "OFF" }),
			state.learn(SCOPE, { protection: "ON" }),
			state.learn(SCOPE, { protection: "OFF" }),
		]);
		expect(state.peek(SCOPE)).toBe("protected");
		expect(await p.start().load(SCOPE)).toBe("protected");
	});

	it("clears ON only through turnedOff", async () => {
		const p = phone();
		const state = p.start();
		await state.learn(SCOPE, { protection: "ON" });
		await state.turnedOff(SCOPE);
		expect(state.peek(SCOPE)).toBe("unprotected");
		expect(await p.start().load(SCOPE)).toBe("unprotected");
	});

	it("answers from what it kept when the server does not answer, and unknown when it kept nothing", async () => {
		const p = phone();
		expect(await p.start().load(SCOPE)).toBe("unknown");
		await p.start().learn(SCOPE, { protection: "OFF" });
		expect(await p.start().load(SCOPE)).toBe("unprotected");
	});

	it("is unknown while the keystore cannot be read, even when the server says OFF, and recovers", async () => {
		const p = phone();
		await p.start().learn(SCOPE, { protection: "ON" });
		p.breakStore(true);
		const state = p.start();
		expect(await state.load(SCOPE)).toBe("unknown");
		expect(await state.learn(SCOPE, { protection: "OFF" })).toBe("unknown");
		p.breakStore(false);
		expect(await state.load(SCOPE)).toBe("protected");
	});

	it("still knows ON for this run when it cannot be saved", async () => {
		const p = phone();
		p.breakStore(true);
		const state = p.start();
		expect(await state.learn(SCOPE, { protection: "ON" })).toBe("protected");
		expect(await state.learn(SCOPE, { protection: "OFF" })).toBe("protected");
	});

	it("names no account in the keystore and tells its listeners", async () => {
		const p = phone();
		const state = p.start();
		const tell = jest.fn();
		const stop = state.subscribe(tell);
		await state.learn(SCOPE, { protection: "ON" });
		expect(tell).toHaveBeenCalledTimes(1);
		stop();
		await state.turnedOff(SCOPE);
		expect(tell).toHaveBeenCalledTimes(1);
		expect([...p.items.keys()].join()).not.toContain("u1");
	});
});

describe("asking the server", () => {
	const fails = (status?: number) => async () => {
		throw Object.assign(new Error("x"), { status });
	};

	it("falls back to the last answer when none comes, and to unknown when the session is refused", async () => {
		const state = phone().start();
		await state.learn(SCOPE, { protection: "OFF" });
		expect(await askProtection(SCOPE, fails(), state)).toBe("unprotected");
		expect(await askProtection(SCOPE, fails(503), state)).toBe("unprotected");
		expect(await askProtection(SCOPE, fails(401), state)).toBe("unknown");
	});

	it("keeps a fresh ON", async () => {
		const state = phone().start();
		expect(
			await askProtection(
				SCOPE,
				async () => ({ id: "u1", protection: "ON" }),
				state,
			),
		).toBe("protected");
		expect(state.peek(SCOPE)).toBe("protected");
	});

	it("learns nothing from another account's profile, ON or OFF", async () => {
		for (const protection of ["ON", "OFF"]) {
			const p = phone();
			const state = p.start();
			const other = async () => ({ id: "u2", protection });
			expect(await askProtection(SCOPE, other, state)).toBe("unknown");
			expect(state.peek(SCOPE)).toBeNull();
			expect(p.items.size).toBe(0);
		}
	});
});

describe("ending protection when the server lost the keys", () => {
	const ACCOUNT = { baseUrl: "https://money.example.test", userId: "u1" };
	const holding = (status: KeyStatus) => ({ load: async () => status });

	it("P47: only this clears ON, and only with no keys on the phone", async () => {
		const state = phone().start();
		await state.learn(SCOPE, { protection: "ON" });
		for (const status of ["ready", "keySetChanged", "unreadable"] as const) {
			expect(
				await endProtectionWithoutKeys(ACCOUNT, holding(status), state),
			).toBe(false);
			expect(state.peek(SCOPE)).toBe("protected");
		}
		expect(
			await endProtectionWithoutKeys(ACCOUNT, holding("none"), state),
		).toBe(true);
		expect(state.peek(SCOPE)).toBe("unprotected");
	});
});

describe("reading back what protection is", () => {
	const answer = (protection?: string, id = "u1") =>
		jest.fn(async () => ({ id, protection }));

	it("is the server's answer, which the phone learns", async () => {
		const state = phone().start();
		expect(await readBackProtection(SCOPE, answer("OFF"), state)).toBe(
			"unprotected",
		);
		expect(await readBackProtection(SCOPE, answer("ON"), state)).toBe(
			"protected",
		);
		expect(state.peek(SCOPE)).toBe("protected");
	});

	it("is unknown without an answer, whatever the phone kept", async () => {
		for (const kept of ["ON", "OFF"]) {
			const state = phone().start();
			await state.learn(SCOPE, { protection: kept });
			const lost = async () => {
				throw new Error("offline");
			};
			expect(await readBackProtection(SCOPE, lost, state)).toBe("unknown");
		}
	});

	it("is unknown for an OFF after ON, a state it cannot name, no field and another account", async () => {
		const state = phone().start();
		for (const value of ["TURNING_ON", undefined])
			expect(
				await readBackProtection(SCOPE, answer(value), phone().start()),
			).toBe("unknown");
		expect(await readBackProtection(SCOPE, answer("OFF", "u2"), state)).toBe(
			"unknown",
		);
		await state.learn(SCOPE, { protection: "ON" });
		expect(await readBackProtection(SCOPE, answer("OFF"), state)).toBe(
			"unknown",
		);
	});
});
