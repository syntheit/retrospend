import type { EnableCallbacks } from "@retrospend/crypto/client";
import { useRef } from "react";
import { phoneEnableCallbacks, whatIsInTheWay } from "@/auth/enable";
import { preloginLookup } from "@/auth/prelogin-lookup";
import { useSession } from "@/auth/session";
import { getPrimitives } from "@/crypto/native";
import { secureStore } from "@/lib/secure-store";
import { keyHolderFor } from "@/protection/key-holder";
import { noteSetup, rememberMadeSet } from "@/protection/made-keys";
import type { Reason } from "./run";

/**
 * What the setup asks the app for: its callbacks (null while nobody is signed
 * in on a server), and what is in the way of turning protection on. Both are
 * functions of the moment they are called, so a sheet makes its callbacks once
 * and keeps them, whatever a sign-in changes about the profile meanwhile.
 */
export function useEnablePorts(isForeign: boolean) {
	const session = useSession();
	// Read when it is needed: the session value changes on every state change.
	const latest = useRef({ session, isForeign });
	latest.current = { session, isForeign };
	const unsent = async () => {
		const { local } = latest.current.session;
		// Nobody can say what waits: that is no "nothing".
		if (!local) throw new Error("No store is open");
		return (await local.outbox.all()).length;
	};

	/** Null when nothing is, or nobody can say. */
	async function inTheWay(): Promise<Reason | null> {
		const { api } = latest.current.session;
		if (!api) return null;
		return whatIsInTheWay({ api: api.protection, unsent }).catch(() => null);
	}

	function make(): EnableCallbacks {
		const { api, baseUrl, state } = latest.current.session;
		const me = state.status === "signedIn" ? state.me : null;
		if (!api || !baseUrl || !me) throw new Error("Nobody is signed in");
		const account = { baseUrl, userId: me.id };
		const holder = keyHolderFor(account);
		return phoneEnableCallbacks(
			{
				...account,
				api: api.protection,
				email: me.email,
				me: (o) => api.platform.me(undefined, o),
				prelogin: (address) => preloginLookup(baseUrl, address)(),
				session: () => latest.current.session,
				adopt: holder.adopt,
				proved: holder.proved,
				unsent,
				replaces: () => latest.current.isForeign,
				async remember(made) {
					await rememberMadeSet(account, made);
					await noteSetup(account, made).catch(() => undefined);
				},
			},
			{ primitives: getPrimitives, store: secureStore },
		);
	}
	return { make, inTheWay };
}
