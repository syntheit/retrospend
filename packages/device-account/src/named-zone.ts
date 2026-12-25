/**
 * Zones with one offset all year, by it in minutes. The server saves only
 * zones from its runtime's list, which has names of places and no offsets.
 * Tehran had summer time until 2022 and Tongatapu in 2016; no better place has
 * their offset, and only days from back then could shift.
 */
export const FIXED_ZONES: Readonly<Record<number, string>> = {
	[-660]: "Pacific/Pago_Pago",
	[-600]: "Pacific/Honolulu",
	[-570]: "Pacific/Marquesas",
	[-540]: "Pacific/Gambier",
	[-480]: "Pacific/Pitcairn",
	[-420]: "America/Phoenix",
	[-360]: "America/Costa_Rica",
	[-300]: "America/Bogota",
	[-240]: "America/Puerto_Rico",
	[-180]: "America/Cayenne",
	[-120]: "America/Noronha",
	[-60]: "Atlantic/Cape_Verde",
	0: "UTC",
	60: "Africa/Lagos",
	120: "Africa/Johannesburg",
	180: "Asia/Riyadh",
	210: "Asia/Tehran",
	240: "Asia/Dubai",
	270: "Asia/Kabul",
	300: "Asia/Karachi",
	330: "Asia/Kolkata",
	345: "Asia/Kathmandu",
	360: "Asia/Dhaka",
	390: "Asia/Yangon",
	420: "Asia/Bangkok",
	480: "Asia/Singapore",
	540: "Asia/Tokyo",
	570: "Australia/Darwin",
	600: "Australia/Brisbane",
	660: "Pacific/Guadalcanal",
	720: "Pacific/Tarawa",
	780: "Pacific/Tongatapu",
	840: "Pacific/Kiritimati",
};

/** What a phone set to an offset calls its zone: "GMT+03:00", "UTC-3", "+05:30", or "Etc/GMT-3", which means three hours ahead. */
const OFFSET = /^(Etc\/)?(?:GMT|UTC)?([+-])(\d{1,2})(?::?(\d{2}))?$/;

/** The zone to save for a phone that is in `zone`: a named one with its offset when it has none. */
export function namedZone(zone: string): string {
	if (/^(Etc\/)?(GMT|UTC)$/.test(zone)) return "UTC";
	const [, reversed, sign, hours, minutes = 0] = OFFSET.exec(zone) ?? [];
	if (hours === undefined) return zone;
	const offset = Number(hours) * 60 + Number(minutes);
	const isBehind = (sign === "-") !== (reversed !== undefined);
	return FIXED_ZONES[isBehind ? -offset : offset] ?? zone;
}
