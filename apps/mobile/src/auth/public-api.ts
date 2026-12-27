// The signed-out half of API v1 the recovery flow needs: the public auth
// routes (reset code, recovery check, begin and commit), which take no
// session. Its own file so the recovery helpers and their jest tests never
// load the client's ES-module dependencies.
import {
	createRetrospendClient,
	type RetrospendClient,
} from "@retrospend/api-client";
import { newClientId } from "@/data/ids";
import type { RecoveryApi } from "./recovery";

const publicClient = (baseUrl: string) =>
	createRetrospendClient({ baseUrl, newIdempotencyKey: newClientId });

export function publicAuthApi(baseUrl: string): RecoveryApi {
	return publicClient(baseUrl).auth;
}

/** GET /server-info needs no session either. */
export function publicPlatformApi(
	baseUrl: string,
): Pick<RetrospendClient, "platform"> {
	return publicClient(baseUrl);
}
