/**
 * A figure that cannot be computed because rates are missing, naming the
 * currencies (R14: "Not available", never a guess). readFigure turns it,
 * or a thrown MissingRateError, into a null reading and notes the names on
 * the pass, so a missing rate never reaches a client as a server error.
 *
 * Its own module so figure files can return it without importing the
 * registry, which imports them. The server and the device import this one
 * class; a second definition would break `instanceof`.
 */
export class FigureUnavailable {
	readonly missingRates: readonly string[];
	constructor(missingRates: readonly string[]) {
		this.missingRates = [...new Set(missingRates)].sort();
	}
}

/**
 * What a figure answers when there is no such number here: Left in your limits
 * in a style without limits, an envelope's Left when the write names none. It
 * reads null as an unavailable figure does, but nothing went wrong, so a
 * preview leaves it out instead of saying it could not be checked.
 */
export const NOT_APPLICABLE = Symbol("the figure does not apply here");
