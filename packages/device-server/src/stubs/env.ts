/** Nothing a personal route does depends on a setting; a new one that does fails to typecheck here. */
export const env = { NODE_ENV: "production" } as const;
