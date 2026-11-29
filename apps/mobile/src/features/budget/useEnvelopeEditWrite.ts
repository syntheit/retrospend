import type { RetrospendClient } from "@retrospend/api-client";
import type { EnvelopeOp } from "@retrospend/engine/device";
import { useEffect, useRef, useState } from "react";
import { useTranslations } from "use-intl";
import { WriteKept } from "@/features/write/useMoneyWrite";
import { useUndoToast } from "@/features/write/useUndoToast";
import type { WriteAnswer } from "@/features/write/WriteForm";
import {
	type EnvelopeEditDevice,
	queueEnvelopeEditOnDevice,
} from "./deviceEnvelopeEdits";
import { previewOfEnvelopeEdit } from "./envelopePreview";
import type { BudgetPreview } from "./source";
import { isEnvelopeAnswer, useEnvelopeEditEnd } from "./useEnvelopeEditDevice";

// The device side of the set-target and rename or regroup sheets: the dry run
// is the device's own (the engine's booking, nothing stored) and Save queues
// the edit through the outbox. What the device cannot do stays today's v1 call,
// exactly: the engine answers online (a gate that is shut with nothing waiting
// ahead, a category change, a bill that follows something it does not hold),
// or there is no device (a flag off, no engine). What it refused, or cannot
// book yet (busy: writes of this envelope wait ahead; blocked: a parked one
// does, and a category change never goes ahead of either), is said in the
// sheet, which stays open with the draft, and never written online.
//
// The dry run and the write are one mode, the device's or the server's: the
// device turns on after the sheet opens (the flag is read asynchronously), so
// the mode is part of the preview's key and Save refuses to write in a mode
// other than the one previewed.

/** What the device said and the sheet keeps showing. */
type Kept =
	| { kind: "busy" | "blocked" }
	| {
			kind: "refused";
			reason: string;
			/** Said by the dry run (its own refused line stands for it) or by Save (nothing else says it). */
			phase: "preview" | "save";
	  };

/** The status the money write reads as "the server said no": the dry run is refused. */
const refusedPreview = () =>
	Object.assign(new Error("refused"), { status: 400 });

/**
 * `opOf` turns the sheet's exact body into the device's op; `online` is the
 * v1 call of the same body (its dry run and its write). `inputKey` names the
 * body, so what the device said about an earlier one goes when it changes.
 */
export function useEnvelopeEditWrite<I>(options: {
	device: EnvelopeEditDevice | null;
	opOf: (input: I) => EnvelopeOp;
	online: {
		preview: (api: RetrospendClient, input: I) => Promise<BudgetPreview>;
		write: (
			api: RetrospendClient,
			input: I,
			key: string,
		) => Promise<WriteAnswer>;
	};
	inputKey: string | null;
	/** The envelope's name: the toast of an edit waiting on the phone, the lines below and its Sync issues row say it. */
	title: string;
	/** The sentence for an edit the server has. */
	message: () => string;
	onChanged: () => void;
}) {
	const { device, opOf, online, inputKey, title } = options;
	const tr = useTranslations("mobile.recurring.device");
	const tb = useTranslations("mobile.budget");
	const end = useEnvelopeEditEnd();
	const announce = useUndoToast("budget");
	const [kept, setKept] = useState<Kept | null>(null);
	const mode = device ? "device" : "server";
	const previewed = useRef<string | null>(null);

	// biome-ignore lint/correctness/useExhaustiveDependencies: what the device said belongs to the body it was asked about
	useEffect(() => setKept(null), [inputKey]);

	const preview = async (api: RetrospendClient, input: I) => {
		previewed.current = mode;
		if (!device) return online.preview(api, input);
		const answer = await device.writes.bookEnvelopeEdit(opOf(input), {
			envelopeEdits: device.envelopeEdits,
		});
		switch (answer.kind) {
			case "booked":
			case "unchanged":
				setKept(null);
				return previewOfEnvelopeEdit(answer.result);
			case "refused":
				setKept({ kind: "refused", reason: answer.reason, phase: "preview" });
				throw refusedPreview();
			case "busy":
			case "blocked":
				// The figures of the server's dry run still help; Save says why it waits.
				setKept({ kind: answer.kind });
				return online.preview(api, input);
			default:
				setKept(null);
				return online.preview(api, input);
		}
	};

	const write = async (api: RetrospendClient, input: I, key: string) => {
		// What was previewed is not what would be written: the sheet asks again first.
		if (previewed.current !== mode) throw new WriteKept();
		if (!device) return online.write(api, input, key);
		const answer = await queueEnvelopeEditOnDevice(device, opOf(input), title);
		switch (answer.settled) {
			case "online":
				return online.write(api, input, key);
			case "busy":
			case "blocked":
				setKept({ kind: answer.settled });
				throw new WriteKept();
			case "refused":
				setKept({ kind: "refused", reason: answer.reason, phase: "save" });
				throw new WriteKept();
			default:
				return answer;
		}
	};

	const done = device
		? (out: WriteAnswer) => {
				if (isEnvelopeAnswer(out)) {
					end(out, {
						device,
						title,
						message: options.message(),
						onChanged: options.onChanged,
					});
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

	// One line only. "Sync first" (the envelope has no version yet) is the one
	// refusal with a line of its own, said instead of the dry run's refused line;
	// any other refusal of the dry run is said by that line, one at Save has no
	// other line, so it is the generic error.
	const unreadable = kept?.kind === "refused" && kept.reason === "sync_first";
	const note =
		kept === null
			? null
			: kept.kind === "refused"
				? unreadable
					? tr("unreadable", { title })
					: kept.phase === "save"
						? tb("write.error")
						: null
				: tr(kept.kind, { title });

	return { preview, write, done, note, quiet: unreadable, mode };
}
