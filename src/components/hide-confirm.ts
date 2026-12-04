export const DISMISS_CONFIRM =
  "Remove this trader for good? Their data is deleted and they won't be suggested again. If you copy them, copying stops and everything copied from them is sold now (your sell floor still applies); anything that can't be sold closes when they sell or the market settles.";

/** Whether a click on "No" should go ahead: it can't be undone, so it asks first (UI-11). */
export function confirmDismiss(ask: (message: string) => boolean): boolean {
  return ask(DISMISS_CONFIRM);
}
