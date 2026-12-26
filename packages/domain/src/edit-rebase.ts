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
	/** What of that a person enters, where the rest comes with another field (the currency of set amounts); `saved`, when left out. */
	readonly entered?: (draft: D) => unknown;
	/** Whether the person's value still means something on the newer row; always, when left out. */
	readonly fits?: (mine: D, now: D) => boolean;
	/** Left empty for the server to fill in, as a rate type; never, when left out. */
	readonly isOpen?: (draft: D) => boolean;
}
export type EditFields<D, F extends string> = Readonly<Record<F, EditField<D>>>;

/** Whether two drafts of one row would save a field differently. */
export const savesDifferently = <D>(
	{ saved }: EditField<D>,
	a: D,
	b: D,
): boolean => JSON.stringify(saved(a)) !== JSON.stringify(saved(b));

/** Whether the person changed a field, and not only one it rests on. */
export const isEntered = <D>(
	{ entered, saved }: EditField<D>,
	opened: D,
	mine: D,
): boolean =>
	savesDifferently({ names: [], saved: entered ?? saved }, opened, mine);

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

/** The row as the form read it, what the person made of it, and the row as it is saved now. */
export type Forms<D> = Readonly<Record<"opened" | "mine" | "now", D>>;

/** How a form's drafts are merged. */
export interface Merge<D, F extends string> {
	readonly fields: EditFields<D, F>;
	/** Groups of fields that mean nothing apart here: each is kept or followed as one. */
	readonly together?: (forms: Forms<D>) => readonly (readonly F[])[];
}

/**
 * The names of the fields a form sends as the person's: those that differ from
 * the row it is made on, and those that did at an earlier press of Save on it
 * (`before`). A value typed back since is still a change of what was sent.
 */
export const changedFields = <D, F extends string>(
	{ fields }: Merge<D, F>,
	{ opened, mine }: Pick<Forms<D>, "opened" | "mine">,
	before: readonly F[],
): F[] =>
	(Object.keys(fields) as F[]).filter(
		(f) => before.includes(f) || isEntered(fields[f], opened, mine),
	);

/** The one way a newer row comes in under a form: what the person changed stays (`before`: see `changedFields`), the rest is the row's. */
export function rebaseEdit<D extends object, F extends string>(
	merge: Merge<D, F>,
	forms: Forms<D>,
	before: readonly F[],
): Rebased<D, F> {
	const { fields, together = () => [] } = merge;
	const { opened, mine, now } = forms;
	const changed = changedFields(merge, forms, before);
	const groups = together(forms);
	const isDropped = (f: F) => fields[f].fits?.(mine, now) === false;
	// One left to the server follows the row, or stays open in another currency.
	const isOpen = (f: F) => fields[f].isOpen?.(mine) === true;
	const kept = new Set(changed.filter((f) => !isDropped(f) && !isOpen(f)));
	// Once for each group, as one may pull in the next.
	for (const _ of groups)
		for (const group of groups)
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
				!isOpen(f) &&
				savesDifferently(fields[f], opened, now) &&
				savesDifferently(fields[f], mine, now),
		),
		dropped: changed.filter(isDropped),
	};
}

/**
 * Whether the person's currency is not the row's. An amount, a rate and the set
 * amounts of a split mean nothing in another one, so they then go `together`.
 */
export const isOtherCurrency = <D extends { readonly currency: string }>({
	mine,
	now,
}: Pick<Forms<D>, "mine" | "now">): boolean => mine.currency !== now.currency;
