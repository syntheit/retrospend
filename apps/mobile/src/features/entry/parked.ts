import type { RetrospendClient } from "@retrospend/api-client";
import { isEnvelopeEntry } from "@retrospend/api-client/envelope-wire";
import { useCallback, useEffect, useState } from "react";
import { useSession } from "@/auth/session";
import { deviceWrites } from "@/data/deviceWrites";
import { isUnreadable, isUnwritable } from "@/data/outbox-chain";
import { transportFor } from "@/data/transport";
import { budgetMovesOn } from "@/features/budget/movementFlag";
import { envelopeOffer } from "@/features/budget/rebaseEnvelope";
import {
	type MovementAsk,
	type MovementFinished,
	movementAsk,
} from "@/features/budget/rebaseMovement";
import {
	categoryOffer,
	type RenameResult,
	renameParkedCategory,
} from "@/features/settings/categories/rebaseCategory";
import { accountOffer } from "@/features/wealth/rebaseAccount";
import { subscribeEntryChanges } from "./events";
import { type ParkedEntry, parkedFrom } from "./parked-entry";
import { resolveParked } from "./parked-resolve";
import type { PreviewDto } from "./preview";
import { exclusive, flushEntries, requeueEntry } from "./queue";
import { commitRebase, planRebase, type RebasePlan } from "./rebase";
import { forgetNotFound, isEntryEntity, SEND_TIMEOUT_MS } from "./send";

// Writes the server refused wait in the outbox, parked and never dropped.
// This is how they come back into view: a list for a "Couldn't sync" row,
// with Try again and Discard.

/** What Try again would do, shown before it is sent. */
export interface RebaseOffer {
	kind:
		| "update"
		| "delete"
		| "confirm"
		| "skip"
		| "close"
		| "reopen"
		| "balance"
		| "rateType";
	/** The server's dry run of the re-based write. */
	diff: PreviewDto;
	/** Saves it over the newer version and sends it; true when the server took it. */
	save: () => Promise<boolean>;
}

/** The server's dry run of the re-based write, against the pulled version. */
function dryRunOf(
	api: RetrospendClient,
	plan: RebasePlan,
	options: { signal: AbortSignal },
): Promise<PreviewDto> {
	const { op } = plan;
	const expectedUpdatedAt = plan.version;
	if (op.kind === "confirm" || op.kind === "skip") {
		const { templateId: id, dueAt } = op.body;
		const body = { id, dueAt, expectedUpdatedAt };
		return op.kind === "skip"
			? api.recurring.previewSkip(body, options)
			: api.recurring.previewConfirm(
					{
						...body,
						...(op.body.amount !== undefined ? { amount: op.body.amount } : {}),
						...(op.body.paidOn !== undefined ? { paidOn: op.body.paidOn } : {}),
					},
					options,
				);
	}
	if (op.kind === "delete")
		return api.expenses.previewDelete(
			{ id: op.id, expectedUpdatedAt },
			options,
		);
	return api.expenses.previewUpdate(
		{ ...plan.payload, expectedUpdatedAt } as Parameters<
			typeof api.expenses.previewUpdate
		>[0],
		options,
	);
}

export function useParkedEntries() {
	const { api, local } = useSession();
	const [entries, setEntries] = useState<ParkedEntry[]>([]);
	const [version, setVersion] = useState(0);

	useEffect(() => subscribeEntryChanges(() => setVersion((v) => v + 1)), []);

	useEffect(() => {
		// `version` makes a change elsewhere reload the list.
		void version;
		if (!local) {
			setEntries([]);
			return;
		}
		let cancelled = false;
		(async () => {
			const parked: ParkedEntry[] = [];
			for (const e of await local.outbox.all()) {
				if (
					(e.state !== "conflict" && !isUnwritable(e.lastError)) ||
					!(isEntryEntity(e.entity) || isUnreadable(e))
				)
					continue;
				const row = api
					? await resolveParked(local.outbox, api, e)
					: parkedFrom(e);
				if (row) parked.push(row);
			}
			if (!cancelled) setEntries(parked);
		})().catch(() => undefined);
		return () => {
			cancelled = true;
		};
	}, [api, local, version]);

	const refresh = useCallback(() => setVersion((v) => v + 1), []);

	/** Sends it again; true when the server took it this time. */
	const retry = useCallback(
		async (clientId: string) => {
			if (!local || !api) return false;
			await requeueEntry(local.outbox, clientId);
			await flushEntries(local.outbox, api, transportFor(api));
			const still = (await local.outbox.all()).some(
				(e) => e.clientId === clientId,
			);
			refresh();
			return !still;
		},
		[api, local, refresh],
	);

	/**
	 * Try again for a write that met a newer version of its row: the dry run of
	 * the write saved over that version. Null when it cannot be previewed (the
	 * row cannot be read, or no answer): nothing is sent unseen.
	 */
	const rebase = useCallback(
		async (clientId: string): Promise<RebaseOffer | null> => {
			const writes = api ? deviceWrites(api) : null;
			if (!local || !api || !writes) return null;
			const parked = (await local.outbox.all()).find(
				(e) => e.clientId === clientId,
			);
			const timeout = new AbortController();
			const timer = setTimeout(() => timeout.abort(), SEND_TIMEOUT_MS);
			const options = { signal: timeout.signal };
			try {
				if (parked?.entity === "accounts")
					return await accountOffer({
						outbox: local.outbox,
						api,
						writes,
						clientId,
						kind: parked.kind as RebaseOffer["kind"],
						options,
						done: async (next) => {
							forgetNotFound(clientId);
							await flushEntries(local.outbox, api, transportFor(api));
							const still = (await local.outbox.all()).some(
								(e) => e.clientId === next,
							);
							refresh();
							return !still;
						},
					});
				if (parked?.entity === "categories")
					return await categoryOffer({
						outbox: local.outbox,
						api,
						writes,
						clientId,
						options,
						done: async (next) => {
							forgetNotFound(clientId);
							await flushEntries(local.outbox, api, transportFor(api));
							const still = (await local.outbox.all()).some(
								(e) => e.clientId === next,
							);
							refresh();
							return !still;
						},
					});
				if (parked && isEnvelopeEntry(parked))
					return await envelopeOffer({
						outbox: local.outbox,
						api,
						writes,
						clientId,
						options,
						done: async (next) => {
							forgetNotFound(clientId);
							await flushEntries(local.outbox, api, transportFor(api));
							const still = (await local.outbox.all()).some(
								(e) => e.clientId === next,
							);
							refresh();
							return !still;
						},
					});
				const plan = await planRebase({
					outbox: local.outbox,
					writes,
					clientId,
				});
				if (!plan) return null;
				const diff = await dryRunOf(api, plan, options);
				return {
					kind: plan.op.kind === "create" ? "update" : plan.op.kind,
					diff,
					save: async () => {
						const next = await commitRebase({
							outbox: local.outbox,
							writes,
							clientId,
							plan,
						});
						if (!next) return false;
						forgetNotFound(clientId);
						await flushEntries(local.outbox, api, transportFor(api));
						const still = (await local.outbox.all()).some(
							(e) => e.clientId === next,
						);
						refresh();
						return !still;
					},
				};
			} catch {
				return null;
			} finally {
				clearTimeout(timer);
			}
		},
		[api, local, refresh],
	);

	/**
	 * Try again for movements refused for their closed month: all of them
	 * booked in the current month, to show and ask about once (see
	 * `movementAsk`). Null when it cannot be shown, or the server does not take
	 * budget moves from the phone.
	 */
	const movement = useCallback(async (): Promise<
		MovementAsk | MovementFinished | null
	> => {
		const writes = api ? deviceWrites(api) : null;
		if (!local || !api || !writes) return null;
		const on = await budgetMovesOn(api, local.cache).catch(() => false);
		if (!on) return null;
		try {
			const ask = await movementAsk({
				device: { api, outbox: local.outbox, writes, budgetMoves: true },
			});
			if (!ask) return null;
			if ("finished" in ask) {
				refresh();
				return ask;
			}
			return {
				...ask,
				save: async () => {
					const sent = await ask.save();
					refresh();
					return sent;
				},
			};
		} catch {
			return null;
		}
	}, [api, local, refresh]);

	const discard = useCallback(
		async (clientId: string) => {
			if (!local) return;
			// Alone on the outbox, like a flush: not while a send is in flight.
			await exclusive(local.outbox, () => local.outbox.discard(clientId));
			forgetNotFound(clientId);
			refresh();
		},
		[local, refresh],
	);

	/**
	 * The way out of a category name taken: the same write under a new name,
	 * back in line and sent. `refused` when the device holds that name too.
	 */
	const rename = useCallback(
		async (clientId: string, name: string): Promise<RenameResult> => {
			const writes = api ? deviceWrites(api) : null;
			if (!local || !api || !writes) return { status: "not_parked" };
			const result = await renameParkedCategory({
				outbox: local.outbox,
				writes,
				clientId,
				name,
			});
			if (result.status === "renamed") {
				forgetNotFound(clientId);
				await flushEntries(local.outbox, api, transportFor(api));
			}
			refresh();
			return result;
		},
		[api, local, refresh],
	);

	return { entries, retry, rebase, rename, movement, discard };
}
