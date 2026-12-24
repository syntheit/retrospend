import { neverFunction } from "./never";

/** serve.ts asks this about every error. A phone has no text it cannot open: rows are opened before they load. */
export const textUnavailableProblem = () => null;
export const openInstanceCells = neverFunction("openInstanceCells");
