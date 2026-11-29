// A refused budget write as the client raises it: the oRPC error carries the
// problem's `status` and `code`, and its `data` is the whole problem body (the
// real client's own shape is held by packages/api-client budget-wire.test.ts,
// which the phone's jest cannot load: its ES modules are not transformed). Not
// a test itself.

/** The error the client raises when the server answers `status` with `body`. */
export function budgetProblem(
	status: number,
	body: Record<string, unknown>,
): Error {
	const data = { status, ...body };
	return Object.assign(new Error(String(body.code ?? "refused")), {
		status,
		code: body.code,
		data,
	});
}

/** A budget refusal as v1 sends it: `code` stays bad_request, not_found or conflict, `reason` names why. */
export const refusal = (
	status: 400 | 404 | 409,
	reason: string,
	extra: Record<string, unknown> = {},
) =>
	budgetProblem(status, {
		code:
			status === 400
				? "bad_request"
				: status === 404
					? "not_found"
					: "conflict",
		reason,
		...extra,
	});
