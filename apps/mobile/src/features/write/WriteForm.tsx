import type { RetrospendClient } from "@retrospend/api-client";
import type { ReactNode } from "react";
import { useTranslations } from "use-intl";
import { Button } from "@/ui/Button";
import { Sheet, type SheetDetent } from "@/ui/Sheet";
import type { FigureDiff } from "./figures";
import { SheetBody } from "./parts";
import { UNKEPT } from "./sentWrite";
import { type PreviewStatus, useMoneyWrite } from "./useMoneyWrite";
import { type UndoFamily, useUndoToast } from "./useUndoToast";
import { useSaveText } from "./useUnsure";
import { noSession, useApi, WriteFrame } from "./WriteFrame";
import { openingOf, useWriteIds } from "./writeKeys";

/**
 * The answer of a money write: the engine's result, which carries an `undo`
 * token when the write can be taken back (null when it cannot; absent when
 * the caller undoes it itself, see `done`).
 */
export type WriteAnswer = object;

function tokenOf(out: WriteAnswer): string | null {
	const token = (out as { undo?: unknown }).undo;
	return typeof token === "string" ? token : null;
}

/** What one money write is: the exact body, its dry run, its write and its Undo. */
export interface WriteSpec<I, P extends FigureDiff, W extends WriteAnswer> {
	/** The exact request body, or null while the form is not complete. */
	input: I | null;
	/**
	 * The key of the write, one for each opening of the form (writeKeys.ts).
	 * Left out, the form makes its own.
	 */
	idempotencyKey?: string | null;
	preview: (api: RetrospendClient, body: I) => Promise<P>;
	write: (api: RetrospendClient, body: I, key: string) => Promise<W>;
	/**
	 * Whether the dry run says there is something to save. Save stays off
	 * until the preview is in and this says yes, so a write that changes
	 * nothing (an amount that is already there) is never offered. Default:
	 * any preview that came back.
	 */
	canSave?: (preview: P) => boolean;
	/** The toast sentence once it is written, from the server's answer. */
	message?: (out: W) => string;
	/**
	 * Ends the write in the caller's own way instead of the server-token Undo
	 * toast (a write that is undone by writing the old value back). It must
	 * still refresh the screen behind and end in an Undo toast.
	 */
	done?: (out: W) => void;
	family?: UndoFamily;
	/**
	 * The write waits on the phone when the server cannot be reached (the dev
	 * device writes): Save does not need a dry run that never came. A refusal
	 * (a 4xx) still stops it.
	 */
	queuesOffline?: boolean;
	/** What else the dry run depends on beside the body: it is asked again when this changes. */
	previewKey?: string;
	onClose: () => void;
	onDone: () => void;
	/** False while the sheet is closed: nothing is asked of the server. */
	active?: boolean;
}

/**
 * The state of one money write (R30, R15): the server's dry run of the exact
 * body, Save off until it is in (and says there is something to save), the
 * write under one idempotency key, and an Undo toast. A form only builds the
 * body; `WriteForm`, `WriteSheet` and the keypad sheets all run on this.
 */
export function useWriteForm<I, P extends FigureDiff, W extends WriteAnswer>({
	input,
	idempotencyKey,
	preview,
	write,
	canSave,
	message,
	done,
	family = "budget",
	queuesOffline = false,
	previewKey,
	onClose,
	onDone,
	active = true,
}: WriteSpec<I, P, W>) {
	const api = useApi();
	const announce = useUndoToast(family);
	const tm = useTranslations("moved");
	const { idFor } = useWriteIds(openingOf(active));
	const flow = useMoneyWrite({
		input: active ? input : null,
		idempotencyKey:
			idempotencyKey !== undefined
				? idempotencyKey
				: input
					? idFor("write")
					: null,
		preview: (body) => (api ? preview(api, body) : noSession()),
		api,
		visible: active,
		write: (body, key, client) =>
			client ? write(client, body, key) : noSession(),
		previewKey,
	});

	async function submit() {
		const out = await flow.commit();
		if (!out) return;
		if (out === UNKEPT) {
			announce({
				message: flow.wordsOf(tm("saved")),
				token: null,
				onChanged: onDone,
			});
		} else if (done) done(out);
		else {
			announce({
				message: flow.wordsOf(message?.(out) ?? ""),
				token: tokenOf(out),
				onChanged: onDone,
			});
		}
		onClose();
	}

	const ready =
		flow.canAsk ||
		(flow.status === "ready" &&
			(canSave === undefined ||
				(flow.preview !== null && canSave(flow.preview)))) ||
		(queuesOffline && flow.status === "failed");
	return { flow, ready, submit };
}

/** What a form shows of the dry run. */
export interface WriteView<P> {
	preview: P | null;
	status: PreviewStatus;
}

export interface WriteFormProps<I, P extends FigureDiff, W extends WriteAnswer>
	extends WriteSpec<I, P, W> {
	submitLabel: string;
	/** The dry run as the form shows it (the rows that move, what stays). */
	changes: (view: WriteView<P>) => ReactNode;
	/** Read-only extras under the changes (a stop, a hint), given the dry run once it is in. */
	after?: ReactNode | ((preview: P | null) => ReactNode);
	/** The sentence for a write that failed; the generic one by default. */
	error?: string;
	/** What else holds the write, already worded (the phone's own refusal): said above the button like a failure. */
	note?: string | null;
	/** The fields; a function is given whether the write is going out (to hold other actions). */
	children?: ReactNode | ((state: { committing: boolean }) => ReactNode);
}

/**
 * The body of one money write: the fields, the dry run, one Save that stays
 * off until that is in, and the write. A form only builds the body.
 */
export function WriteForm<I, P extends FigureDiff, W extends WriteAnswer>({
	submitLabel,
	changes,
	after,
	error,
	note,
	children,
	...spec
}: WriteFormProps<I, P, W>) {
	const { flow, ready, submit } = useWriteForm(spec);
	return (
		<WriteFrame
			busy={flow.committing}
			changes={
				<>
					{changes(flow)}
					{typeof after === "function" ? after(flow.preview) : after}
				</>
			}
			error={error}
			failed={flow.commitFailed}
			note={note}
			onSubmit={submit}
			ready={ready}
			submitLabel={submitLabel}
			unsure={flow.unsure}
		>
			{typeof children === "function" ? children(flow) : children}
		</WriteFrame>
	);
}

/**
 * A platform sheet around a scrolling body. The detent is the sheet's kind
 * (see sheetRegistry): medium for a short task, large for a long form.
 */
export function FormSheet({
	visible,
	title,
	detent,
	onClose,
	children,
}: {
	visible: boolean;
	title: string | undefined;
	detent: SheetDetent;
	onClose: () => void;
	children: ReactNode;
}) {
	return (
		<Sheet detents={[detent]} onClose={onClose} title={title} visible={visible}>
			<SheetBody>{children}</SheetBody>
		</Sheet>
	);
}

/** A destructive write: Cancel, then the danger verb, in the sheet's footer. */
export interface Destructive {
	label: string;
	busyLabel: string;
}

export type WriteSheetProps<
	I,
	P extends FigureDiff,
	W extends WriteAnswer,
> = Omit<WriteFormProps<I, P, W>, "submitLabel"> & {
	visible: boolean;
	title: string;
	detent?: SheetDetent;
} & (
		| { submitLabel: string; destructive?: undefined }
		| { destructive: Destructive; submitLabel?: undefined }
	);

/**
 * A sheet of its own around one write. A destructive write (a delete) puts
 * Cancel and the danger verb in the footer, apart; any other has the one
 * primary action pinned in it.
 */
export function WriteSheet<I, P extends FigureDiff, W extends WriteAnswer>({
	visible,
	title,
	detent = "large",
	destructive,
	...form
}: WriteSheetProps<I, P, W>) {
	if (destructive) {
		return (
			<DestructiveSheet
				destructive={destructive}
				detent={detent}
				title={title}
				visible={visible}
				{...form}
			/>
		);
	}
	return (
		<FormSheet
			detent={detent}
			onClose={form.onClose}
			title={title}
			visible={visible}
		>
			<WriteForm {...(form as WriteFormProps<I, P, W>)} active={visible} />
		</FormSheet>
	);
}

function DestructiveSheet<I, P extends FigureDiff, W extends WriteAnswer>({
	visible,
	title,
	detent,
	destructive,
	changes,
	after,
	error,
	note = null,
	children,
	...spec
}: Omit<WriteFormProps<I, P, W>, "submitLabel"> & {
	visible: boolean;
	title: string;
	detent: SheetDetent;
	destructive: Destructive;
}) {
	const tc = useTranslations("mobile.common");
	const t = useTranslations("mobile.budget.write");
	const { flow, ready, submit } = useWriteForm({ ...spec, active: visible });
	const save = useSaveText({
		unsure: flow.unsure,
		failed: flow.commitFailed,
		words: error ?? t("error"),
	});
	return (
		<Sheet
			detents={[detent]}
			footer={
				<>
					<Button label={tc("cancel")} onPress={spec.onClose} variant="text" />
					<Button
						busy={flow.committing}
						disabled={!ready || flow.committing}
						label={flow.committing ? destructive.busyLabel : destructive.label}
						onPress={() => void submit()}
						variant="danger"
					/>
				</>
			}
			footerApart
			note={save ?? note}
			onClose={spec.onClose}
			title={title}
			visible={visible}
		>
			<SheetBody>
				{typeof children === "function" ? children(flow) : children}
				{changes(flow)}
				{typeof after === "function" ? after(flow.preview) : after}
			</SheetBody>
		</Sheet>
	);
}
