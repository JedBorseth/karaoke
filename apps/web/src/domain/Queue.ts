/** Singer names match ignoring case and surrounding spaces. */
export const sameSinger = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase()
