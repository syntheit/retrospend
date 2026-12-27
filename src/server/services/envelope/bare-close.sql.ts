/** Closes from before they kept where projects counted. bare-close.device.ts is the twin. */
import type { Prisma } from "~prisma";

/** Whether a close of the book does not say where projects counted, so it has to be filled in. */
export async function hasBareClose(
	tx: Prisma.TransactionClient,
	bookId: string,
): Promise<boolean> {
	const [row] = await tx.$queryRaw<{ bare: boolean }[]>`
		SELECT EXISTS (SELECT 1 FROM month_close
		                WHERE "bookId" = ${bookId} AND NOT (summary ? 'projects')) AS bare`;
	return row?.bare === true;
}
