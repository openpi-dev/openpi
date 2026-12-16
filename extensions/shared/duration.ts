/** Format a millisecond duration compactly (e.g. `42s`, `3m05s`, `1h12m`). */
export function formatTurnDuration(ms: number) {
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) {
    return `${minutes}m${(seconds % 60).toString().padStart(2, "0")}s`;
  }
  return `${Math.floor(minutes / 60)}h${(minutes % 60).toString().padStart(2, "0")}m`;
}
