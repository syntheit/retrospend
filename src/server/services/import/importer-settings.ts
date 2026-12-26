import { env } from "~/env";
import { ImportError } from "./import-error";

/** Where the importer (the sidecar) answers, and the key it asks for. */
export function importerSettings(): { url: string; apiKey: string } {
	if (!env.SIDECAR_URL)
		throw new ImportError(
			"importer_not_configured",
			"Import service URL (SIDECAR_URL) is not configured",
		);
	if (!env.WORKER_API_KEY)
		throw new ImportError(
			"importer_not_configured",
			"Importer authentication is not configured",
		);
	return { url: env.SIDECAR_URL, apiKey: env.WORKER_API_KEY };
}
