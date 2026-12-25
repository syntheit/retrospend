/**
 * What of a protected account may be in a request. A sealed field is a column
 * that moves into the vault on a row that stays, or one that names a row that
 * moves. The phone's router asks here before anything leaves
 * (packages/device-server), and the server before it reads a row.
 */
import {
	SEALED_COLUMNS,
	SEALED_TABLES,
	type SealedColumns,
	type SealedTable,
} from "./inventory";
import { KEPT_TABLES } from "./inventory-plain";

const SPECS: readonly (SealedTable | SealedColumns)[] = [
	...Object.values<SealedTable>(SEALED_TABLES),
	...Object.values<SealedColumns>(SEALED_COLUMNS),
];

/** Column names, as the contract uses them too: `monthlyIncome`, `categoryId`, `envelopeId`, `accountId` and so on. */
export const SEALED_FIELDS: ReadonlySet<string> = new Set([
	...Object.values<SealedColumns>(SEALED_COLUMNS).flatMap((spec) =>
		Object.keys(spec.columns).filter((name) => name !== "id"),
	),
	...SPECS.flatMap((spec) =>
		Object.entries(spec.refs)
			.filter(([, model]) => Object.hasOwn(SEALED_TABLES, model))
			.map(([name]) => name),
	),
]);

function* sealedIn(
	input: unknown,
	at: string,
): Generator<[path: string, value: unknown]> {
	if (typeof input !== "object" || input === null || input instanceof Date)
		return;
	const inList = Array.isArray(input);
	for (const [name, value] of Object.entries(input))
		if (!inList && SEALED_FIELDS.has(name)) {
			if (value !== undefined) yield [at + name, value];
		} else yield* sealedIn(value, `${at}${name}.`);
}

/** Every sealed field anywhere in a request's input, as a path. */
export const sealedFieldsIn = (input: unknown): string[] =>
	[...sealedIn(input, "")].map(([path]) => path);

/** The ones that say something: a null tells nobody anything. */
export const sealedValuesIn = (input: unknown): string[] =>
	[...sealedIn(input, "")].flatMap(([path, value]) =>
		value === null ? [] : [path],
	);

type Fields = Readonly<Record<string, unknown>>;

/** A change to the user row in two: the columns that stay plain on the server, and the rest, which never leaves. */
export function splitUserFields(input: Fields): { plain: Fields; own: Fields } {
	const isPlain = ([name]: [string, unknown]) =>
		KEPT_TABLES.User?.columns.includes(name) === true &&
		!Object.hasOwn(SEALED_COLUMNS.User.columns, name);
	const fields = Object.entries(input);
	return {
		plain: Object.fromEntries(fields.filter(isPlain)),
		own: Object.fromEntries(fields.filter((f) => !isPlain(f))),
	};
}
