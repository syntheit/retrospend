/**
 * An edit whose row changed since its form opened, on the web and the phone.
 * The newer row is the base, and only what the person changed is laid over it;
 * what they left alone follows the newer row. A field both changed keeps the
 * person's value and is named, so the form can say what Save would replace
 * before anything is written. Each form lists its own fields.
 */

/** One thing a person changes, as a form holds it. */
export interface EditField<D> {
	/** The draft's own names of it. */
	readonly names: readonly (keyof D)[];
	/** What it would save, so "20" and "20.00" are one amount. Plain data. */
	readonly saved: (draft: D) => unknown;
	/** Whether the person's value still means something on the newer row; always, when left out. */
	readonly fits?: (mine: D, now: D) => boolean;
}
export type EditFields<D, F extends string> = Readonly<Record<F, EditField<D>>>;

/** Whether two drafts of one row would save a field differently. */
export const savesDifferently = <D>(
	{ saved }: EditField<D>,
	a: D,
	b: D,
): boolean => JSON.stringify(saved(a)) !== JSON.stringify(saved(b));

export interface Rebased<D, F extends string> {
	/** `now` itself when nothing of the person's is kept. */
	readonly draft: D;
	/** The person's value stands. */
	readonly kept: readonly F[];
	/** Of those, what the row changed too: Save would put the person's over it. */
	readonly both: readonly F[];
	/** The person changed it, and it does not fit the newer row. */
	readonly dropped: readonly F[];
}

export function rebaseEdit<D extends object, F extends string>(input: {
	fields: EditFields<D, F>;
	/** The row as the form read it. */
	opened: D;
	/** What the person made of it. */
	mine: D;
	/** The row as it is saved now. */
	now: D;
	/** Groups of fields that mean nothing apart here: each is kept or followed as one. */
	together?: readonly (readonly F[])[];
}): Rebased<D, F> {
	const { fields, opened, mine, now, together = [] } = input;
	const names = Object.keys(fields) as F[];
	const changed = names.filter((f) =>
		savesDifferently(fields[f], opened, mine),
	);
	const isDropped = (f: F) => fields[f].fits?.(mine, now) === false;
	const kept = new Set(changed.filter((f) => !isDropped(f)));
	// Once for each group, as one may pull in the next.
	for (const _ of together)
		for (const group of together)
			if (group.some((f) => kept.has(f)))
				for (const f of group) if (!isDropped(f)) kept.add(f);

	const draft = { ...now };
	for (const f of kept)
		for (const name of fields[f].names) draft[name] = mine[name];
	return {
		draft: kept.size > 0 ? draft : now,
		kept: [...kept],
		both: [...kept].filter(
			(f) =>
				savesDifferently(fields[f], opened, now) &&
				savesDifferently(fields[f], mine, now),
		),
		dropped: changed.filter(isDropped),
	};
}

/**
 * Whether either side changed the currency. An amount, a rate and the set
 * amounts of a split mean nothing in another one, so they then go `together`.
 */
export const currencyMoved = <D extends { readonly currency: string }>(input: {
	opened: D;
	mine: D;
	now: D;
}): boolean =>
	input.mine.currency !== input.opened.currency ||
	input.now.currency !== input.opened.currency;

/**
 * Whether the row now holds what a save sent that nobody answered: it went
 * through, and the change is the person's own. `mayFill`: what a save fills in
 * by itself when it was left empty, as a rate type.
 */
export const isStored = <D, F extends string>(input: {
	fields: EditFields<D, F>;
	opened: D;
	sent: D;
	now: D;
	mayFill?: readonly F[];
}): boolean => {
	const { fields, opened, sent, now, mayFill = [] } = input;
	return (Object.keys(fields) as F[]).every(
		(f) =>
			!savesDifferently(fields[f], sent, now) ||
			(mayFill.includes(f) && !savesDifferently(fields[f], opened, sent)),
	);
};
