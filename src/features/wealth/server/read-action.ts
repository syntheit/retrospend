"use server";

import { headers } from "next/headers";
import { getWebSession } from "~/server/better-auth/web-session";
import type { WealthAccount } from "../types";
import { loadWealthView } from "./load";

/**
 * One open account as the Wealth page shows it, read now; null when there is
 * none. For a form that is open over it. Reachable by direct POST, so it checks
 * the session itself, and only ever looks among the person's own accounts.
 */
export async function readAccount(id: string): Promise<WealthAccount | null> {
	const session = await getWebSession(await headers());
	if (!session?.user.isActive) throw new Error("Sign in to read an account");
	const { groups } = await loadWealthView();
	return groups.flatMap((g) => g.accounts).find((a) => a.id === id) ?? null;
}
