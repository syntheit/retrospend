/** How an audit line words a day, a time and a split mode. */
export function formatAuditDate(date: Date | string): string {
	const d = typeof date === "string" ? new Date(date) : date;
	if (Number.isNaN(d.getTime())) return String(date);
	return d.toLocaleDateString("en-US", {
		month: "short",
		day: "numeric",
		year: "numeric",
	});
}

export function formatAuditDateTime(date: Date): string {
	return date.toLocaleString("en-US", {
		month: "short",
		day: "numeric",
		year: "numeric",
		hour: "numeric",
		minute: "2-digit",
		hour12: true,
	});
}

export function formatRelativeTime(date: Date): string {
	const diffMs = Date.now() - date.getTime();
	const diffMinutes = Math.floor(diffMs / 60_000);
	const diffHours = Math.floor(diffMinutes / 60);
	const diffDays = Math.floor(diffHours / 24);

	if (diffDays >= 7) return formatAuditDateTime(date);
	if (diffDays >= 2) return `${diffDays} days ago`;
	if (diffDays === 1) return "yesterday";
	if (diffHours >= 1)
		return `${diffHours} hour${diffHours === 1 ? "" : "s"} ago`;
	if (diffMinutes >= 1)
		return `${diffMinutes} minute${diffMinutes === 1 ? "" : "s"} ago`;
	return "just now";
}

export function formatSplitMode(mode: string): string {
	const map: Record<string, string> = {
		EQUAL: "Equal",
		EXACT: "Exact",
		PERCENTAGE: "Percentage",
		SHARES: "Shares",
	};
	return map[mode.toUpperCase()] ?? mode;
}
