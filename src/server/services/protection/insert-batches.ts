/**
 * Most a single insert of a turn-off carries. The client holds a whole batch as
 * objects and as text at once: 120 rows of 1.1 MB in one insert took the
 * process out of memory, and in batches of this size they peak at 1.6 GB.
 */
export const INSERT_CAPS = { rows: 500, bytes: 1024 * 1024 } as const;

const lengthOf = (row: object): number =>
	JSON.stringify(row, (_, value: unknown) =>
		typeof value === "bigint" ? value.toString() : value,
	).length;

/** The rows in order, in batches within both caps. A row longer than the cap goes alone. */
export function* insertBatches<T extends object>(
	rows: readonly T[],
	caps: { readonly rows: number; readonly bytes: number } = INSERT_CAPS,
): Generator<T[]> {
	let batch: T[] = [];
	let bytes = 0;
	for (const row of rows) {
		const length = lengthOf(row);
		const isFull = batch.length === caps.rows || bytes + length > caps.bytes;
		if (batch.length > 0 && isFull) {
			yield batch;
			batch = [];
			bytes = 0;
		}
		batch.push(row);
		bytes += length;
	}
	if (batch.length > 0) yield batch;
}
