import { describe, expect, it } from "vitest";
import {
	DELETED_GUEST_NAME,
	DELETED_SHADOW_NAME,
	DELETED_USER_NAME,
	shortPersonName,
} from "./person-name";

describe("shortPersonName", () => {
	it.each([
		["Lucía Fernández", "Lucía"],
		["  Ana   María Ruiz ", "Ana"],
		["Paz", "Paz"],
		["   ", ""],
		["", ""],
		// Somebody whose first name only looks like a stand-in is still a person.
		["Deleted Guestson", "Deleted"],
	])("%j is %j", (name, short) => {
		expect(shortPersonName(name)).toBe(short);
	});

	it.each([DELETED_USER_NAME, DELETED_GUEST_NAME, DELETED_SHADOW_NAME])(
		"keeps %s whole",
		(name) => {
			expect(shortPersonName(name)).toBe(name);
			expect(shortPersonName(` ${name} `)).toBe(name);
		},
	);
});
