import { isFinalFailure } from "@retrospend/crypto/client";
import { useEffect, useState } from "react";
import { useTranslations } from "use-intl";
import { useSession } from "@/auth/session";
import { showAlert } from "@/ui/alert";
import { protectionRun, type Reason, type RunHost } from "./run";
import { setupReady } from "./SetupSteps";
import type { PasswordNews } from "./TurnOnEnd";
import { useEnablePorts } from "./useEnablePorts";
import { usePasswordCheck } from "./usePasswordCheck";
import { useProtectionRun } from "./useProtectionRun";
import type { ProtectionRead } from "./useProtectionStatus";
import { useSendsEmail } from "./useSendsEmail";
import { useSetup } from "./useSetup";

/**
 * How the way on starts, by the keys there are: `setup` makes them, `finish` has
 * them and never turned it on, `again` has them from the last time protection
 * was on, or nobody could say.
 */
type Way = "setup" | "again" | "finish";

function wayOf({ status, isRead }: ProtectionRead): Way | null {
	if (!isRead || status === "loading") return null;
	if (status === "none" || status === "foreign") return "setup";
	// Nobody can say of the others: only what is true of any keys is said then.
	return status === "unfinished" ? "finish" : "again";
}

/** Said at its field, or in its own notice. */
const AT_FIELD = ["wrongPassword", "samePassword", "wrongCode", "notMoved"];
/** The refusals after which a person may ask what they have changed. */
const SAYS_NOTHING_CHANGED = ["unreachable", "triesSpent", "blocked"];

/** What turning on knows and does; TurnOnSheet draws it. */
export function useTurnOn(
	host: RunHost,
	read: ProtectionRead,
	random?: (below: number) => number,
) {
	const t = useTranslations("protection");
	const tc = useTranslations("mobile.common");
	const { api, state: session } = useSession();
	const me = session.status === "signedIn" ? session.me : null;
	const twoFactor = me?.twoFactorEnabled ?? false;
	const { scope, run, deps } = useProtectionRun();
	const mine =
		run?.direction === "on" && protectionRun.getHost() === host ? run : null;
	const isOpen = mine !== null;

	// Fixed once the sheet opens: saving the keys changes what the server says.
	const [way, setWay] = useState<Way | null>(null);
	const [isForeign, setForeign] = useState(false);
	if (!isOpen && way !== null) setWay(null);
	const found = isOpen && way === null ? wayOf(read) : null;
	if (found) {
		setWay(found);
		setForeign(read.status === "foreign");
	}
	const isSetup = way === "setup";

	const email = useSendsEmail(isOpen ? api : null);
	const ports = useEnablePorts(isForeign);
	const setup = useSetup({
		open: isOpen,
		account: me?.email ?? "",
		callbacks: ports.make,
		random,
	});
	const { state, forgetSecrets } = setup;

	const [blocker, setBlocker] = useState<Reason | null>(null);
	const hasFirst = isOpen && (way === "setup" || way === "again");
	// biome-ignore lint/correctness/useExhaustiveDependencies: asked once for each opening
	useEffect(() => {
		if (!hasFirst) return setBlocker(null);
		let gone = false;
		void ports.inTheWay().then((reason) => {
			if (!gone) setBlocker(reason);
		});
		return () => {
			gone = true;
		};
	}, [hasFirst]);

	const asked = mine?.phase === "confirm" && !isSetup ? mine : null;
	const pw = usePasswordCheck(asked, () => {
		// Gone with a password reset by email: they are made anew here.
		setWay("setup");
		setup.go("what");
		void read.reload();
	});

	const isOver =
		(mine?.phase === "done" && mine.ok) ||
		(mine?.phase === "confirm" && mine.refused === true);
	// biome-ignore lint/correctness/useExhaustiveDependencies: only what the run came to matters
	useEffect(() => {
		if (isOver) forgetSecrets();
	}, [isOver]);
	useEffect(() => () => protectionRun.leave(host), [host]);

	/** Not while a job runs, or the turn-on: the keys are not cut off by a swipe or Android's back. */
	const canClose = () => setup.canClose() && mine?.phase !== "running";
	function close() {
		if (!canClose()) return;
		setup.closed();
		protectionRun.close();
		void read.reload();
	}
	const left = isSetup ? setup.leftOpen() : null;
	/** The X, Cancel, Android's Back and swipe. From the key on it asks, because the key would be lost. */
	function askToClose() {
		if (!canClose()) return;
		if (left === null) return close();
		showAlert(t("enable.close.title"), t(`enable.close.${left}`), [
			{ text: t("enable.close.keep"), style: "cancel" },
			{ text: t("enable.close.stop"), style: "destructive", onPress: close },
		]);
	}
	/**
	 * Keys are not made or sent while an earlier turn-on may still land: it may
	 * be the one that counts, with the recovery key the person has. The row
	 * behind the sheet says that it cannot confirm.
	 */
	async function isInDoubt(): Promise<boolean> {
		const may = await deps?.lifecycle.unsettled().catch(() => "on" as const);
		if (may) close();
		return Boolean(may);
	}

	const isFinal = isSetup && isFinalFailure(state.failed?.code ?? null);
	const { failed } = state;
	const isInNote = failed !== null && !AT_FIELD.includes(failed.code);
	/** The line under the fields says to try again, to find out what became of the send. */
	const asksAgain = isInNote && setup.mayBeStored && !isFinal;
	function failedText(): string | null {
		if (!failed || !isInNote) return null;
		const words = failed.detail
			? t(`reason.${failed.detail as Reason}`)
			: t(`errors.${failed.code}`);
		if (asksAgain) return `${words} ${t("errors.mayHaveChanged")}`;
		return SAYS_NOTHING_CHANGED.includes(failed.code)
			? `${words} ${t("errors.nothingChanged")}`
			: words;
	}
	// Said until the person types the next one.
	const refused =
		asked?.refused && pw.password === "" ? t("reason.password") : null;

	return {
		run: mine,
		way,
		isForeign,
		twoFactor,
		email,
		setup,
		pw,
		blocker,
		asksAgain,
		/** Closing would lose the key: the sheet asks first. */
		holds: left !== null,
		/** A refusal that leaves only Close, with its words for the body. */
		final: isFinal ? failedText() : null,
		note: isSetup
			? isFinal
				? null
				: (state.actionError ?? failedText())
			: (pw.error ?? refused),
		password: (state.isSaved
			? "new"
			: way === "again"
				? "same"
				: "earlier") satisfies PasswordNews as PasswordNews,
		close,
		askToClose,
		async start() {
			if (!(await isInDoubt())) await setup.start();
		},
		/** The last button: the password changes, the keys are saved, and the turn-on runs. */
		turnOn() {
			if (mine?.phase !== "confirm" || !deps) return;
			if (!isSetup) {
				if (pw.password !== "")
					void protectionRun.confirm(mine, deps, pw.check);
				return;
			}
			if (!setupReady(state, twoFactor)) return;
			void protectionRun.confirm(mine, deps, async () => {
				if (await isInDoubt()) return false;
				if (!(await setup.save(twoFactor))) return false;
				setWay("finish");
				void read.reload();
				return true;
			});
		},
		tryAgain() {
			protectionRun.show(scope, "on", host);
			const next = protectionRun.get(scope);
			// Typed minutes ago in this very sheet: the password is not asked for again.
			if (next && deps && setup.prove())
				void protectionRun.confirm(next, deps, async () => true);
		},
		chooseAnother() {
			showAlert(
				t("enable.newPassword.chooseTitle"),
				t("enable.newPassword.chooseBody"),
				[
					{ text: tc("cancel"), style: "cancel" },
					{
						text: t("enable.newPassword.choose"),
						onPress: () => void setup.newKeys(),
					},
				],
			);
		},
	};
}
export type TurnOn = ReturnType<typeof useTurnOn>;
