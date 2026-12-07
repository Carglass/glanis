export const isMac = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform);
/** The platform's command modifier, as shown in shortcut hints. */
export const modKey = isMac ? "⌘" : "Ctrl+";
