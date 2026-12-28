/** bare-close.sql.ts on a phone. */
import type * as sql from "./bare-close.sql";

export const hasBareClose: typeof sql.hasBareClose = async (tx, bookId) => {
	const closes = await tx.monthClose.findMany({
		where: { bookId },
		select: { summary: true },
	});
	return closes.some((c) => !Object.hasOwn(c.summary as object, "projects"));
};
