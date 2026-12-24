// @ts-nocheck: throwaway spike code (docs/roadmap/e2ee-plan-2026-12-24.md).
export { getImageUrl } from "~/lib/image-url";
const no = (n: string) => async () => { throw new Error(`${n} needs the server`); };
export const deleteFile = async () => {};
export const uploadFile = no("uploadFile"), readFile = no("readFile");
