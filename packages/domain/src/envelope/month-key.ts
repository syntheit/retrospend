/**
 * Whether a value is a budget month key (YYYYMM): an integer, a year 1900 to
 * 2999 and a month 1 to 12. The one owner of the rule for code that cannot
 * import the contract (the record id derivations in @retrospend/crypto, the
 * sealed close readers). `monthKeySchema` in @retrospend/api-contract restates
 * it because the contract has no dependency on this package; a test holds the
 * two equal (src/test/monthKeyRule.test.ts).
 */
export const isMonthKey = (month: unknown): month is number =>
	typeof month === "number" &&
	Number.isInteger(month) &&
	month >= 190001 &&
	month <= 299912 &&
	month % 100 >= 1 &&
	month % 100 <= 12;
