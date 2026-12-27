// The sidecar works on the database's dumps and never holds the key that opens
// what is sealed in them. Its entrypoint drops what is not on a list
// (sidecar/entrypoint_test.go); here is that no compose file hands it the key.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { REPO_ROOT } from "./uiRules/paths";

const files = readdirSync(REPO_ROOT).filter((name) =>
	/^docker-compose.*\.ya?ml$/.test(name),
);
/** The text of each service, by its name. */
function servicesOf(file: string): Record<string, string> {
	const [, services = ""] = readFileSync(join(REPO_ROOT, file), "utf8").split(
		/^services:.*$/m,
	);
	const [own = ""] = services.split(/^\S/m);
	return Object.fromEntries(
		own
			.split(/^ {2}(?=[\w-]+:\s*$)/m)
			.slice(1)
			.map((text) => [text.split(":")[0], text]),
	);
}

it("no compose file gives the sidecar the master key, or a whole env file", () => {
	const sidecars = files.flatMap((file) => {
		const services = servicesOf(file);
		return services.sidecar ? [{ file, text: services.sidecar, services }] : [];
	});
	expect(sidecars.length).toBeGreaterThanOrEqual(2);
	for (const { file, text, services } of sidecars) {
		// The app does get it, so this reads the file as it is meant.
		expect(Object.values(services).join(), file).toContain("DATA_MASTER_KEY");
		expect(text, file).toContain("WORKER_API_KEY");
		expect(text, file).not.toMatch(/DATA_(MASTER_)?KEY|env_file|<<:/);
	}
});
