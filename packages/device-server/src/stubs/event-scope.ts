/**
 * A write on the phone tells nobody: the feed, webhooks and push are the
 * server's, and a protected account's personal writes reach none of them.
 */
export const recordMutationEvent = async (): Promise<boolean> => false;
export const appendRouteEvent = async (): Promise<void> => {};
