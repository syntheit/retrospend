import {
	askProtection,
	createProtectionState,
	readBackProtection,
} from "./state";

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

	it("a server that says OFF, or drops the field, after ON changes nothing, now or after a restart", async () => {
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

	it("an OFF racing an ON never lands on top of it", async () => {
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

	it("an account held as protected still is in the next run of the app, whatever the server says", async () => {
		const p = phone();
		const state = p.start();
		await state.learn(SCOPE, { protection: "OFF" });
		await state.holdAsProtected(SCOPE);
		expect(state.peek(SCOPE)).toBe("protected");
		expect(state.saidOff(SCOPE)).toBe(true);
		expect(await p.start().load(SCOPE)).toBe("protected");
		expect(await p.start().learn(SCOPE, { protection: "OFF" })).toBe(
			"protected",
		);
	});

	it("does not count as held when that cannot be kept", async () => {
		const p = phone();
		const state = p.start();
		await state.learn(SCOPE, { protection: "OFF" });
		p.breakStore(true);
		await expect(state.holdAsProtected(SCOPE)).rejects.toThrow("locked");
		expect(state.peek(SCOPE)).toBe("unprotected");
	});

	it("an answer without the field is no OFF: nobody is asked whether protection ended elsewhere", async () => {
		const state = phone().start();
		await state.learn(SCOPE, { protection: "ON" });
		await state.learn(SCOPE, {});
		expect(state.saidOff(SCOPE)).toBe(false);
		await state.learn(SCOPE, { protection: "OFF" });
		expect(state.saidOff(SCOPE)).toBe(true);
	});

	// An update that renames an item forgets ON on every phone it reaches. The
	// tag is the first 32 characters of `printf '%s' "$SCOPE" | sha256sum`.
	it("reads the items an earlier version of the app wrote", async () => {
		const p = phone();
		const tag = "36be84fc5213a7acf631dec5b586629f";
		p.items.set(`retrospend_protection_${tag}`, "ON");
		p.items.set("retrospend_protection_ever", "ON");
		const state = p.start();
		expect(await state.load(SCOPE)).toBe("protected");
		expect(await p.start().loadTagged(tag)).toBe("protected");
		expect(await state.everOn()).toBe(true);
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

it("tells who waits for the server when it answers again, and nobody else", async () => {
	const state = phone().start();
	const heard = jest.fn();
	const changed = jest.fn();
	await state.learn("a", { protection: "OFF" });
	state.subscribeHeard(heard);
	state.subscribe(changed);
	state.unheard("a");
	expect(state.isHeard("a")).toBe(false);
	// Who the session is comes first: any other answer does not say.
	state.heard("a");
	expect(state.isHeard("a")).toBe(false);
	await state.learn("a", { protection: "OFF" });
	await state.learn("a", { protection: "OFF" });
	expect(state.isHeard("a")).toBe(true);
	expect(heard).toHaveBeenCalledTimes(2);
	expect(changed).not.toHaveBeenCalled();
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

	it.each([
		["null without an answer", new TypeError("No answer"), null],
		[
			"unknown when the server refuses",
			Object.assign(new TypeError(), { status: 500 }),
			"unknown",
		],
		["unknown for a mistake of ours", new Error("no token"), "unknown"],
	])("is %s, whatever the phone kept", async (_, error, says) => {
		for (const kept of ["ON", "OFF"]) {
			const state = phone().start();
			await state.learn(SCOPE, { protection: kept });
			const lost = async () => {
				throw error;
			};
			expect(await readBackProtection(SCOPE, lost, state)).toBe(says);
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
