/** Keep caller-controlled metadata keys bounded in public diagnostics. */
export function boundedPath(path: readonly (string | number)[]): (string | number)[] {
  return path.slice(0, 32).map((segment) => {
    if (typeof segment === "string") return segment.slice(0, 64);
    return Number.isSafeInteger(segment) ? segment : "index";
  });
}

export function commandPath(path: readonly (string | number)[]): string {
  let result = "";
  for (const segment of boundedPath(path)) {
    if (typeof segment === "number") result += `[${segment}]`;
    else result += result.length === 0 ? segment : `.${segment}`;
  }
  return result.slice(0, 1024);
}
