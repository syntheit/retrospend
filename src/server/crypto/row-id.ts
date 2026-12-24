/**
 * Row ids for creates that seal. A sealed cell's AAD names its row, so the id must be known
 * before the insert: a create that gives none gets one here, made the way the
 * model's own `@id` default would. Prisma's generator is not exported, and the
 * runtime data model does not say which default a model has, so the table is
 * written by hand; row-id.test.ts holds it to prisma/schema.prisma.
 */
import { randomBytes } from "node:crypto";
import { FieldCryptoError } from "./field-crypto";
import type { JsonModel, MappedModel } from "./fields";

export type Row = Record<string, unknown>;

/** A plain object, not an array: the shape of a Prisma data or args object. */
export const isRow = (value: unknown): value is Row =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/** The string `id` of a row-shaped value. */
export const idOf = (value: unknown): string | undefined =>
	isRow(value) && typeof value.id === "string" ? value.id : undefined;

/** `cuid`: the id is `@default(cuid())`. `none`: callers always name it. */
export const ID_DEFAULT: Record<MappedModel | JsonModel, "cuid" | "none"> = {
	Apikey: "none",
	AssetAccount: "cuid",
	AuditLogEntry: "cuid",
	BillingPeriod: "cuid",
	BudgetBook: "cuid",
	BudgetMovement: "none",
	Category: "cuid",
	Envelope: "cuid",
	EnvelopeChange: "none",
	EnvelopeGroup: "cuid",
	ErrorReport: "cuid",
	Expense: "cuid",
	ExportJob: "cuid",
	Feedback: "cuid",
	FixRequest: "none",
	GuestSession: "cuid",
	IdempotencyKey: "cuid",
	ImportJob: "cuid",
	IncomeRule: "none",
	Payment: "none",
	PaymentMethod: "cuid",
	Project: "cuid",
	ProtectionRestoreRow: "cuid",
	PushDevice: "cuid",
	RecurringTemplate: "cuid",
	Settlement: "cuid",
	ShadowProfile: "cuid",
	SharedTransaction: "cuid",
	SplitParticipant: "cuid",
	Transfer: "cuid",
	User: "cuid",
	WealthTransfer: "none",
	Webhook: "cuid",
};

const BASE = 36;
const COUNTER_SPAN = BASE ** 4;
/** Drawn on first use: a phone loads this file for `cuidOf` and has no randomness outside a run. */
let counter: number | undefined;

/** The cuid shape of a time, a counter and 8 random bytes. A device makes its row ids with it (packages/device-db). */
export function cuidOf(at: number, count: number, random: Uint8Array): string {
	const bits = random.reduce((n, byte) => n * 256n + BigInt(byte), 0n);
	return `c${at.toString(BASE).padStart(8, "0")}${(count % COUNTER_SPAN)
		.toString(BASE)
		.padStart(4, "0")}${bits.toString(BASE).padStart(13, "0")}`;
}

/**
 * A cuid-shaped id: `c`, the time in base 36, a process counter and 64 random
 * bits. The `z.cuid()` validators on ids (`^[cC][^\s-]{8,}$`) accept it, where
 * a UUID would fail them. The random part makes ids from two processes in the
 * same millisecond differ, so no host fingerprint is needed.
 */
export function newCuid(): string {
	counter ??= randomBytes(4).readUInt32BE();
	counter = (counter + 1) % COUNTER_SPAN;
	return cuidOf(Date.now(), counter, randomBytes(8));
}

/** The id a create of `model` that names none is stored under. */
export function newRowId(model: string): string {
	if ((ID_DEFAULT as Record<string, string>)[model] === "cuid")
		return newCuid();
	throw new FieldCryptoError("missing_row_id");
}
