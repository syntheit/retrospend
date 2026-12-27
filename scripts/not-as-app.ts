/**
 * Import this first in a script that opens the database. In the image a script
 * gets the container's own environment, with the superuser's DATABASE_URL, and
 * `docker exec` runs it as the user the app runs as: code in the app could read
 * that environment from /proc while the script runs. So it stops there and says
 * how to run it. Anywhere else (a checkout) it does nothing.
 *
 * In the image /app belongs to root and only the app's build to its user.
 */
import { statSync } from "node:fs";
import { join } from "node:path";

const ownerOf = (path: string) =>
	statSync(path, { throwIfNoEntry: false })?.uid;

/** Whether `uid` is the user the app of the image at `root` runs as. */
export function isAppUser(
	root: string,
	uid: number | undefined,
	owner: (path: string) => number | undefined = ownerOf,
): boolean {
	return (
		uid !== undefined &&
		uid !== 0 &&
		owner(root) === 0 &&
		owner(join(root, ".next")) === uid
	);
}

if (isAppUser(process.cwd(), process.getuid?.())) {
	console.error(
		"Nothing ran: run this as root, so that the app cannot read its database password.\n  docker exec -u root retrospend node_modules/.bin/tsx scripts/<name>.ts",
	);
	process.exit(1);
}
