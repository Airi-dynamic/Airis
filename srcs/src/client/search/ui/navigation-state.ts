/** Search navigation is UI coordination, not an authored root style input. */
let pending = false;
export const searchNavigationPending = (): boolean => pending;
export function setSearchNavigationPending(value: boolean): void {
  pending = value;
}
