export async function request<T>(path: string, command?: unknown): Promise<T> {
  const options: RequestInit = {};
  if (command !== undefined) {
    options.method = "POST";
    options.headers = { "Content-Type": "application/json" };
    options.body = JSON.stringify(command);
  }
  const response = await fetch(path, options);
  if (response.status >= 500) throw new Error("The form service is unavailable.");
  return (await response.json()) as T;
}
