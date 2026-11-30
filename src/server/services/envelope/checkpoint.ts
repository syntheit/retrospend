/**
 * Engine checkpoints on the server (SPEC §5.13, D62): what a checkpoint holds
 * and how it is picked live in @retrospend/domain/envelope/checkpoint, shared
 * with devices, and so is how two close summaries compare (envelope/month-close).
 * Callers import them from the domain. Here: reading the stored JSON (its schema
 * is the contract's, `storedCheckpointSchema`) and the sha256 fingerprints the month_close rows carry.
 */
import { createHash } from "node:crypto";
import { storedCheckpointSchema } from "@retrospend/api-contract/budget";
import { fingerprintsWith } from "@retrospend/domain/envelope/checkpoint";
import type { EngineInput } from "@retrospend/domain/envelope/engine";
import type { MonthKey } from "@retrospend/domain/envelope/types";
import type { z } from "zod";

/** Plain JSON, so Prisma accepts it; the domain's StoredCheckpoint has the same shape. */
export type StoredCheckpoint = z.infer<typeof storedCheckpointSchema>;

/** A stored checkpoint, or null when absent or from another shape. */
export function readCheckpoint(json: unknown): StoredCheckpoint | null {
	const parsed = storedCheckpointSchema.safeParse(json);
	return parsed.success ? parsed.data : null;
}

/**
 * The one digest of the stored prints on the server: the loader (inputs.ts) and
 * `fingerprints` both use it, so a change here is a change to every month_close
 * print. node:crypto for speed; @retrospend/domain/sha256 is the same digest in
 * plain JavaScript for devices, and a test holds the two equal.
 */
export const sha256 = (s: string) =>
	createHash("sha256").update(s).digest("base64url");

/** Fingerprints of the fully loaded inputs up to each month, as month_close stores them. */
export function fingerprints(
	input: Pick<EngineInput, "activity" | "moneyIn" | "splits">,
	months: readonly MonthKey[],
): Map<MonthKey, string> {
	return fingerprintsWith(sha256, input, months);
}
