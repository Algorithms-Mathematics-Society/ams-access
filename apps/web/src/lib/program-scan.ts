/**
 * Whether a look at the running programs failed.
 *
 * The desktop side answers "not clean" with an empty list when it could not read
 * the programs. That says nothing about the computer: not that a program is gone,
 * and not that none was there.
 */
export function couldNotLook(scan: { found: string[]; clean: boolean } | null): boolean {
  return !scan || !Array.isArray(scan.found) || (!scan.clean && scan.found.length === 0);
}
