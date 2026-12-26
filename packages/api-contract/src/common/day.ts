import * as z from "zod";
import { monthKeySchema } from "../budget/basics";

// Apart from the ledger groups so a device validates a typed day without the
// route builder (see amount-text.ts).

/** A day with no time, in the caller's time zone. */
export const daySchema = z.iso.date().meta({ id: "Day" });

const NOT_A_DAY = "Pick a valid date";
/**
 * The day a person gives an entry, a payment or a due date. The app answers for
 * the months a budget can have (monthKeySchema, years 1900 to 2999); a day past
 * year 9999 can't even be read back. Input only: an answer keeps `daySchema`,
 * so that an older row still reads.
 */
export const entryDaySchema = z.iso
	.date({ error: NOT_A_DAY, abort: true })
	.refine(
		(day) =>
			monthKeySchema.safeParse(Number(day.slice(0, 7).replace("-", "")))
				.success,
		NOT_A_DAY,
	)
	.meta({
		id: "EntryDay",
		description: "A day in the caller's time zone, in the years 1900 to 2999.",
	});

/** The same rule for a write that takes an instant: the day it is in UTC. */
export const entryDateSchema = z
	.date(NOT_A_DAY)
	.refine(
		(at) => entryDaySchema.safeParse(at.toISOString().split("T")[0]).success,
		NOT_A_DAY,
	);
