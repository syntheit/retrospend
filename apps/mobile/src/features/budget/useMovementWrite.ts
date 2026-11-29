import type { RetrospendClient } from "@retrospend/api-client";
import type { MovementOp } from "@retrospend/engine/device";
import { useTranslations } from "use-intl";
import { useMoneyText } from "@/features/read/useMoneyText";
import type { WriteAnswer } from "@/features/write/WriteForm";
import { type MovementDevice, queueMovementOnDevice } from "./deviceMovements";
import { previewOfMovement } from "./movementPreview";
import type { BudgetPreview } from "./source";
import {
	isMovementAnswer,
	type MovementEnded,
	useBudgetEnd,
} from "./useBudgetDevice";
import { useDeviceWrite } from "./useDeviceWrite";

// The device side of an assign, move or cover sheet (`useDeviceWrite` holds
// the rules the envelope edit sheets share): the dry run is the engine's own
// answer (RC-5) and Save queues the movement. A refusal is kept in the sheet:
// over the cap it says what the envelope holds, on the amount; any other is the
// dry run's own line, or the generic error from Save.

/** What a movement refusal keeps: its reason and, for the cap, what the envelope held. */
interface Refusal {
	reason: string;
	availableMinor?: number;
}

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
	const { device, opOf, title, currency } = options;
	const tb = useTranslations("mobile.budget");
	const money = useMoneyText();
	const end = useBudgetEnd();
	const isCap = (r: Refusal) =>
		r.reason === "budget_over_cap" && r.availableMinor !== undefined;

	const wire = useDeviceWrite<I, Refusal, MovementEnded>({
		device: device !== null,
		mode: device ? "device" : "server",
		ask: async (input) => {
			if (!device) return { kind: "online" };
			const answer = await device.writes.bookMovement(opOf(input), {
				budgetMoves: device.budgetMoves,
			});
			switch (answer.kind) {
				case "booked":
				case "unchanged":
					return { kind: "shown", preview: previewOfMovement(answer.result) };
				case "refused":
					return {
						kind: "refused",
						refusal: {
							reason: answer.reason,
							...(answer.availableMinor !== undefined
								? { availableMinor: answer.availableMinor }
								: {}),
						},
					};
				case "busy":
				case "blocked":
					return { kind: answer.kind };
				default:
					return { kind: "online" };
			}
		},
		save: async (input) => {
			if (!device) return { kind: "online" };
			const answer = await queueMovementOnDevice(device, opOf(input), title);
			switch (answer.settled) {
				case "online":
					return { kind: "online" };
				case "busy":
				case "blocked":
					return { kind: answer.settled };
				case "refused":
					return {
						kind: "refused",
						refusal: {
							reason: answer.reason,
							...(answer.availableMinor !== undefined
								? { availableMinor: answer.availableMinor }
								: {}),
						},
					};
				default:
					return { kind: "done", answer };
			}
		},
		online: options.online,
		inputKey: options.inputKey,
		isDone: (out): out is MovementEnded => isMovementAnswer(out),
		end: (answer) => {
			if (device)
				end(answer, {
					device,
					title,
					message: options.message(),
					onChanged: options.onChanged,
				});
		},
		message: options.message,
		onChanged: options.onChanged,
		name: title,
		// A cap says how much the envelope holds, on the amount, and nothing else.
		say: (r) => (isCap(r) ? null : undefined),
	});

	// A cap refusal says how much the envelope holds, on the amount.
	const cap =
		wire.kept?.kind === "refused" &&
		isCap(wire.kept.refusal) &&
		wire.kept.refusal.availableMinor !== undefined
			? tb("movement.overCap", {
					amount: money({ minor: wire.kept.refusal.availableMinor, currency }),
				})
			: null;

	return {
		preview: wire.preview,
		write: wire.write,
		done: wire.done,
		cap,
		note: cap !== null ? null : wire.note,
		mode: wire.mode,
	};
}
