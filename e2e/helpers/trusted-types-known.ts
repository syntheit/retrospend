/**
 * The violations that keep Trusted Types report-only (docs/security/
 * threat-model.md section 9). Each is inside a dependency. The guard
 * (fixtures/trusted-types.ts) lets these through and fails on anything else.
 * Never add an entry for our own code: fix it there.
 */
export interface Violation {
	directive: string;
	/** The sink and the first 40 characters of the string, as the browser reports them. */
	sample: string;
	sourceFile: string;
}

export const KNOWN_BLOCKERS: {
	why: string;
	matches: (violation: Violation) => boolean;
}[] = [
	{
		// Its runtime does it for dynamic imports. On client navigation React
		// DOM does it, for the chunks the Turbopack flight client preinits.
		why: "Turbopack chunks are loaded by setting script.src to a string, with no policy",
		matches: ({ sample, sourceFile }) =>
			sample.startsWith("HTMLScriptElement src|/_next/static/chunks/") &&
			/\/_next\/static\/chunks\/(turbopack-[^/]+|[^/]*react-dom-client[^/]*)\.js$/.test(
				sourceFile,
			),
	},
	{
		why: "Radix Select and ScrollArea write their <style> with dangerouslySetInnerHTML",
		matches: ({ sample }) =>
			/^Element innerHTML\|\[data-radix-(select|scroll-area)-viewport\]/.test(
				sample,
			),
	},
	{
		// Production React has no eval, so this one is the dev server alone.
		why: "React's development build rebuilds server component stacks with eval",
		matches: ({ sample, sourceFile }) =>
			sample.startsWith("eval|") &&
			/\/_next\/static\/chunks\/[^/]*react-server-dom-turbopack[^/]*\.js$/.test(
				sourceFile,
			),
	},
];

export const isKnownBlocker = (violation: Violation): boolean =>
	violation.directive === "require-trusted-types-for" &&
	KNOWN_BLOCKERS.some((blocker) => blocker.matches(violation));

/** The type a sink wants, as the console report names it. */
export function trustedTypeOf({ sample }: Violation): string {
	if (/^(eval|Function)\|| (textContent|text)\|/.test(sample))
		return "TrustedScript";
	if (/ src\|/.test(sample) || /^Worker /.test(sample))
		return "TrustedScriptURL";
	return "TrustedHTML";
}
