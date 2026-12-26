/**
 * The answer with `Cache-Control: no-store`, for routes whose bodies or headers
 * carry secrets and tokens: a client that honors it keeps neither the answer
 * nor the request on disk.
 */
export function noStore(response: Response): Response {
	const headers = new Headers(response.headers);
	headers.set("cache-control", "no-store");
	return new Response(response.body, {
		status: response.status,
		statusText: response.statusText,
		headers,
	});
}
