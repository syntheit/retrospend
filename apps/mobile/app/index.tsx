import { Redirect } from "expo-router";
import { useServerConnection } from "@/auth/server-connection";
import { useSession } from "@/auth/session";
import { useLock } from "@/protection/useLock";

/**
 * The app opens on Home when signed in, on unlock when a protected account's
 * keys are not on this phone, on sign-in when a server is saved,
 * and on connect when none is. While either is still being read it shows
 * nothing (the splash covers it): redirecting then would flash sign-in.
 */
export default function Index() {
	const { connection } = useServerConnection();
	const { state } = useSession();
	const lock = useLock();
	if (connection.status === "loading") return null;
	if (connection.status !== "connected") return <Redirect href="/connect" />;
	if (state.status === "loading" || lock === "reading") return null;
	if (state.status !== "signedIn") return <Redirect href="/sign-in" />;
	return <Redirect href={lock === "locked" ? "/unlock" : "/home"} />;
}
