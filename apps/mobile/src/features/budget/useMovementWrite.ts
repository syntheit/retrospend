import type { RetrospendClient } from "@retrospend/api-client";
import type { MovementOp } from "@retrospend/engine/device";
import { useEffect, useRef, useState } from "react";
import { useTranslations } from "use-intl";
import { useMoneyText } from "@/features/read/useMoneyText";
import { WriteKept } from "@/features/write/useMoneyWrite";
import { useUndoToast } from "@/features/write/useUndoToast";
import type { WriteAnswer } from "@/features/write/WriteForm";
import { type MovementDevice, queueMovementOnDevice } from "./deviceMovements";
import { previewOfMovement } from "./movementPreview";
import type { BudgetPreview } from "./source";
import { isMovementAnswer, useBudgetEnd } from "./useBudgetDevice";

// The device side of an assign, move or cover sheet: the dry run is the
// device's own (the engine's RC-5 answer) and Save queues the movement through
// the outbox. What the device cannot do stays today's v1 call, exactly: the
// engine answers online (a gate that is shut with nothing waiting ahead), or
// there is no device (a flag off, no engine). What it refused, or cannot book
// yet (busy: writes wait ahead; blocked: a parked write does), is said in the
// sheet, which stays open with the draft, and never written online.
//
// The dry run and the write are one mode, the device's or the server's: the
// device turns on after the sheet opens (the flag is read asynchronously), so
// the mode is part of the preview's key (it is asked again when it flips) and
// Save refuses to write in a mode other than the one previewed.

/** What the device said and the sheet keeps showing. */
type Kept =
	| { kind: "busy" | "blocked" }
	| {
			kind: "refused";
			reason: string;
			availableMinor?: number;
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
export function useMovementWrite<I>(options: {
	device: MovementDevice | null;
	opOf: (input: I) => MovementOp;
	online: {
		preview: (api: RetrospendClient, input: I) => Promise<BudgetPreview>;
		write: (
			api: RetrospendClient,
			input: I,
			key: string,
		) => Promise<WriteAnswer>;
	};
	inputKey: string | null;
	/** The envelope's name: the toast of a write waiting on the phone and its Sync issues row say it. */
	title: string;
	/** The book's currency, for the amount the cap line says. */
	currency: string;
	/** The sentence for a write the server has. */
	message: () => string;
	onChanged: () => void;
}) {
	const { device, opOf, online, inputKey, title, currency } = options;
	const tr = useTranslations("mobile.recurring.device");
	const tb = useTranslations("mobile.budget");
	const money = useMoneyText();
	const end = useBudgetEnd();
	const announce = useUndoToast("budget");
	const [kept, setKept] = useState<Kept | null>(null);
	const mode = device ? "device" : "server";
	const previewed = useRef<string | null>(null);

	// biome-ignore lint/correctness/useExhaustiveDependencies: what the device said belongs to the body it was asked about
	useEffect(() => setKept(null), [inputKey]);

	const preview = async (api: RetrospendClient, input: I) => {
		previewed.current = mode;
		if (!device) return online.preview(api, input);
		const answer = await device.writes.bookMovement(opOf(input), {
			budgetMoves: device.budgetMoves,
		});
		switch (answer.kind) {
			case "booked":
			case "unchanged":
				setKept(null);
				return previewOfMovement(answer.result);
			case "refused":
				setKept({
					kind: "refused",
					reason: answer.reason,
					phase: "preview",
					...(answer.availableMinor !== undefined
						? { availableMinor: answer.availableMinor }
						: {}),
				});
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
		const answer = await queueMovementOnDevice(device, opOf(input), title);
		switch (answer.settled) {
			case "online":
				return online.write(api, input, key);
			case "busy":
			case "blocked":
				setKept({ kind: answer.settled });
				throw new WriteKept();
			case "refused":
				setKept({
					kind: "refused",
					reason: answer.reason,
					phase: "save",
					...(answer.availableMinor !== undefined
						? { availableMinor: answer.availableMinor }
						: {}),
				});
				throw new WriteKept();
			default:
				return answer;
		}
	};

	const done = device
		? (out: WriteAnswer) => {
				if (isMovementAnswer(out)) {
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

	// One line only. A cap refusal says how much the envelope holds, on the amount. Any other refusal of the
	// dry run is said by the dry run's own refused line; one at Save has no other line, so it is the generic error.
	const cap =
		kept?.kind === "refused" &&
		kept.reason === "budget_over_cap" &&
		kept.availableMinor !== undefined
			? tb("movement.overCap", {
					amount: money({ minor: kept.availableMinor, currency }),
				})
			: null;
	const note =
		kept === null || cap !== null
			? null
			: kept.kind === "refused"
				? kept.phase === "save"
					? tb("write.error")
					: null
				: tr(kept.kind, { title });

	return { preview, write, done, cap, note, mode };
}
