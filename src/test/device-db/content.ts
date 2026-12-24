/**
 * Whether an answer says anything a wrong phone could get wrong: a preview
 * that moves a figure or details its write, or a value past null, false, zero,
 * "" and empty lists. The currency of an amount of zero is no value, nor is the
 * name of the write a preview's detail is of.
 */
export function hasContent(body: unknown): boolean {
	if (Array.isArray(body)) return body.some(hasContent);
	if (!body || typeof body !== "object") return Boolean(body);
	if ("changes" in body && Array.isArray(body.changes)) {
		const { kind: _, ...detail } =
			"detail" in body ? Object(body.detail) : { kind: "" };
		return body.changes.length > 0 || hasContent(detail);
	}
	return Object.entries(body).some(
		([key, value]) => key !== "currency" && hasContent(value),
	);
}
