import { createMemoryStore } from "@/data/store";
import {
	isSetupOpen,
	madeSetOf,
	noteSetup,
	rememberMadeSet,
} from "./made-keys";

// Which key set this phone made: it seals nothing with another one, so what it
// remembers must be found again by the next version of the app.
const ANA = { baseUrl: "https://money.example.test", userId: "u1" };
const MADE = { publicKey: "A".repeat(43), createdAt: "2026-12-24T10:00:00Z" };

let mockStore: { durable: ReturnType<typeof createMemoryStore> } | null;
jest.mock("@/data/sqlite-store", () => ({
	accountStore: async () => mockStore,
}));
beforeEach(() => {
	mockStore = { durable: createMemoryStore() };
});

it("reads what an earlier version of the app remembered", async () => {
	await mockStore?.durable.set(
		"madeKeys:https://money.example.test|u1",
		JSON.stringify(MADE),
	);
	expect(await madeSetOf(ANA)).toEqual(MADE);
	expect(await madeSetOf({ ...ANA, userId: "u2" })).toBeNull();
});

it("says so when there is nowhere to remember it", async () => {
	await rememberMadeSet(ANA, MADE);
	expect(await madeSetOf(ANA)).toEqual(MADE);
	mockStore = null;
	await expect(rememberMadeSet(ANA, MADE)).rejects.toThrow("no store");
});

it("calls only the very set not finished that was saved and never turned on with", async () => {
	expect(await isSetupOpen(ANA, MADE)).toBe(false);
	await noteSetup(ANA, MADE);
	expect(await isSetupOpen(ANA, MADE)).toBe(true);
	// Another set since, by its key or by its date alone.
	const later = { ...MADE, createdAt: "2026-12-28T10:00:00Z" };
	expect(await isSetupOpen(ANA, later)).toBe(false);
	expect(await isSetupOpen(ANA, { ...MADE, publicKey: "B" })).toBe(false);
	await noteSetup(ANA, null);
	expect(await isSetupOpen(ANA, MADE)).toBe(false);
});
