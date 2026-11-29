import type { RetrospendClient } from "@retrospend/api-client";
import type { EnvelopeOp } from "@retrospend/engine/device";
import { useTranslations } from "use-intl";
import type { WriteAnswer } from "@/features/write/WriteForm";
import {
	type EnvelopeEditDevice,
	queueEnvelopeEditOnDevice,
} from "./deviceEnvelopeEdits";
import { previewOfEnvelopeEdit, previewOfNoEdit } from "./envelopePreview";
import type { BudgetPreview } from "./source";
import { useDeviceWrite } from "./useDeviceWrite";
import {
	type EnvelopeEnded,
	isEnvelopeAnswer,
	useEnvelopeEditEnd,
} from "./useEnvelopeEditDevice";

// The device side of the set-target and rename or regroup sheets
// (`useDeviceWrite` holds the rules the movement sheets share): the dry run is
// the engine's booking, with what it changes in the budget's own view, and
// Save queues the edit on the envelope's lane. A category change is the
// server's: the engine answers online, or busy (blocked, when parked) while an
// edit of the envelope is still on the phone, which the sheet says and keeps
// the draft. "Sync first" (the envelope has no version yet) has a line of its
// own; any other refusal is the dry run's own line, or the generic error from
// Save.

/** What an envelope edit refusal keeps. */
interface Refusal {
	reason: string;
}

/** The device's mode: the engine books (`device`), or it is asked with the server's switch off and only keeps an edit off the server while one waits (`gate`). */
const modeOf = (device: EnvelopeEditDevice | null) =>
	device ? (device.envelopeEdits ? "device" : "gate") : "server";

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
	/** The name the edit is queued under: the toast of an edit waiting on the phone and its Sync issues row say it. */
	title: string;
	/** The envelope's name as it is now: the lines below name it. */
	name: string;
	/** The sentence for an edit the server has. */
	message: () => string;
	onChanged: () => void;
}) {
	const { device, opOf, title } = options;
	const tr = useTranslations("mobile.budget.write");
	const end = useEnvelopeEditEnd();

	const wire = useDeviceWrite<I, Refusal, EnvelopeEnded>({
		device: device !== null,
		mode: modeOf(device),
		ask: async (input) => {
			if (!device) return { kind: "online" };
			const answer = await device.writes.bookEnvelopeEdit(opOf(input), {
				envelopeEdits: device.envelopeEdits,
			});
			switch (answer.kind) {
				case "booked":
					return {
						kind: "shown",
						preview: previewOfEnvelopeEdit(answer.result, answer.view),
					};
				case "unchanged":
					return { kind: "shown", preview: previewOfNoEdit() };
				case "refused":
					return { kind: "refused", refusal: { reason: answer.reason } };
				case "busy":
				case "blocked":
					return { kind: answer.kind };
				default:
					return { kind: "online" };
			}
		},
		save: async (input) => {
			if (!device) return { kind: "online" };
			const answer = await queueEnvelopeEditOnDevice(
				device,
				opOf(input),
				title,
			);
			switch (answer.settled) {
				case "online":
					return { kind: "online" };
				case "busy":
				case "blocked":
					return { kind: answer.settled };
				case "refused":
					return { kind: "refused", refusal: { reason: answer.reason } };
				default:
					return { kind: "done", answer };
			}
		},
		online: options.online,
		inputKey: options.inputKey,
		isDone: (out): out is EnvelopeEnded => isEnvelopeAnswer(out),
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
		name: options.name,
		// The envelope has no version yet: a line of its own, in place of the dry run's refused line.
		say: (r) =>
			r.reason === "sync_first"
				? tr("syncFirst", { title: options.name })
				: undefined,
	});

	const unreadable =
		wire.kept?.kind === "refused" && wire.kept.refusal.reason === "sync_first";
	return {
		preview: wire.preview,
		write: wire.write,
		done: wire.done,
		note: wire.note,
		quiet: unreadable,
		mode: wire.mode,
	};
}
