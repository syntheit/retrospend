import type { RetrospendClient } from "@retrospend/api-client";
import { useEffect, useRef, useState } from "react";
import { useTranslations } from "use-intl";
import { WriteKept } from "@/features/write/useMoneyWrite";
import { useUndoToast } from "@/features/write/useUndoToast";
import type { WriteAnswer } from "@/features/write/WriteForm";
import type { BudgetPreview } from "./source";

// The device side of a budget sheet whose write the phone can book and queue
// (a movement, an envelope edit): the one place that holds the rules both
// share. The dry run is the device's own (the engine's booking, nothing
// stored) and Save queues the write through the outbox. What the device cannot
// do stays today's v1 call, exactly: the engine answers online, or there is no
// device. What it refused, or cannot book yet (busy: writes wait ahead;
// blocked: a parked one does), is said in the sheet, which stays open with the
// draft, and never written online.
//
// The dry run and the write are one mode (the device's, the engine asked with
// the server's switch off, or the server's): the mode is part of the preview's
// key (the dry run is asked again when it flips) and Save refuses to write in a
// mode other than the one previewed.

/** What the device's booking said, in the one shape both sheets read. `R` is the refusal's own detail. */
export type DryAnswer<R> =
	| { kind: "shown"; preview: BudgetPreview }
	| { kind: "refused"; refusal: R }
	| { kind: "busy" | "blocked" }
	| { kind: "online" };

/** What queueing said. `D` is what the toast ends. */
export type SaveAnswer<R, D> =
	| { kind: "done"; answer: D }
	| { kind: "refused"; refusal: R }
	| { kind: "busy" | "blocked" }
	| { kind: "online" };

/** What the device said and the sheet keeps showing. */
export type Kept<R> =
	| { kind: "busy" | "blocked" }
	| {
			kind: "refused";
			refusal: R;
			/** Said by the dry run (its own refused line stands for it) or by Save (nothing else says it). */
			phase: "preview" | "save";
	  };

/** The status the money write reads as "the server said no": the dry run is refused. */
const refusedPreview = () =>
	Object.assign(new Error("refused"), { status: 400 });

export function useDeviceWrite<I, R, D extends object>(options: {
	/** Whether the engine is asked at all; false is the plain v1 call. */
	device: boolean;
	/** What the sheet writes in now; it changes when the device turns on or off, or the server's switch does. */
	mode: string;
	/** The device's dry run of `input`. */
	ask: (input: I) => Promise<DryAnswer<R>>;
	/** Books and queues `input`. */
	save: (input: I) => Promise<SaveAnswer<R, D>>;
	online: {
		preview: (api: RetrospendClient, input: I) => Promise<BudgetPreview>;
		write: (
			api: RetrospendClient,
			input: I,
			key: string,
		) => Promise<WriteAnswer>;
	};
	/** Names the body, so what the device said about an earlier one goes when it changes. */
	inputKey: string | null;
	/** Whether `out` is what `save` ended with (the API's own answers are not). */
	isDone: (out: object) => out is D;
	/** Ends a queued, sent or parked write (the toast). */
	end: (answer: D) => void;
	/** The sentence for a write the server has. */
	message: () => string;
	onChanged: () => void;
	/** The envelope's name, for the busy and blocked lines. */
	name: string;
	/** What a refusal says in the sheet: a line, null for none, or undefined for the usual rule. */
	say?: (refusal: R, phase: "preview" | "save") => string | null | undefined;
}) {
	const { device, mode, ask, save, online, inputKey, isDone, end, name, say } =
		options;
	const tr = useTranslations("mobile.recurring.device");
	const tb = useTranslations("mobile.budget");
	const announce = useUndoToast("budget");
	const [kept, setKept] = useState<Kept<R> | null>(null);
	const previewed = useRef<string | null>(null);

	// biome-ignore lint/correctness/useExhaustiveDependencies: what the device said belongs to the body it was asked about
	useEffect(() => setKept(null), [inputKey]);

	const preview = async (api: RetrospendClient, input: I) => {
		previewed.current = mode;
		if (!device) return online.preview(api, input);
		const answer = await ask(input);
		switch (answer.kind) {
			case "shown":
				setKept(null);
				return answer.preview;
			case "refused":
				setKept({
					kind: "refused",
					refusal: answer.refusal,
					phase: "preview",
				});
				throw refusedPreview();
			case "busy":
			case "blocked":
				// The figures of the server's dry run still help; Save says why it waits.
				setKept({ kind: answer.kind });
				return online.preview(api, input);
			case "online":
				setKept(null);
				return online.preview(api, input);
		}
	};

	const write = async (api: RetrospendClient, input: I, key: string) => {
		// What was previewed is not what would be written: the sheet asks again first.
		if (previewed.current !== mode) throw new WriteKept();
		if (!device) return online.write(api, input, key);
		const answer = await save(input);
		switch (answer.kind) {
			case "online":
				return online.write(api, input, key);
			case "busy":
			case "blocked":
				setKept({ kind: answer.kind });
				throw new WriteKept();
			case "refused":
				setKept({ kind: "refused", refusal: answer.refusal, phase: "save" });
				throw new WriteKept();
			case "done":
				return answer.answer;
		}
	};

	const done = device
		? (out: WriteAnswer) => {
				if (isDone(out)) {
					end(out);
					return;
				}
				const token = (out as { undo?: unknown }).undo;
				announce({
					message: options.message(),
					token: typeof token === "string" ? token : null,
					onChanged: options.onChanged,
				});
			}
		: undefined;

	// One line only. A refusal the dry run said is said by the dry run's own
	// refused line; one at Save has no other line, so it is the generic error;
	// a sheet may give one refusal a line of its own (`say`).
	const note =
		kept === null
			? null
			: kept.kind === "refused"
				? (say?.(kept.refusal, kept.phase) ??
					(kept.phase === "save" ? tb("write.error") : null))
				: tr(kept.kind, { title: name });

	return { preview, write, done, note, kept, mode };
}
