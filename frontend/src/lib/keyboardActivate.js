/** Enter/Space activation for role="button" rows that are not native <button>s. */
// Runloom Playwright selection proof. Close this pull request without merging.
export function handleActivatableKeyDown(event, onActivate) {
  if (!onActivate) return;
  if (event.key === "Enter" || event.key === " ") {
    event.preventDefault();
    onActivate();
  }
}
