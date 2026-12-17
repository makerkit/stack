// Node-postgres and PGlite reuse the parent session. Give the savepoint its
// own prepareQuery guard without expiring the parent's builders on RELEASE.
function scopeSharedSession(native: object, shared: object): object {
  const scoped = Object.create(shared) as object;
  Reflect.set(native, "session", scoped);

  // Drizzle has already bound each relational query builder to the same session.
  const queries: unknown = Reflect.get(native, "query");
  if (typeof queries === "object" && queries !== null) {
    for (const builder of Object.values(queries) as unknown[]) {
      if (typeof builder !== "object" || builder === null) continue;
      if (Reflect.get(builder, "session") === shared) Reflect.set(builder, "session", scoped);
    }
  }
  return scoped;
}

/**
 * Builders and relational queries bypass PgDatabase.execute. Observe their
 * prepared-query boundary too, including statements prepared before expiry.
 * These session methods are shared by the supported Drizzle PostgreSQL drivers.
 */
export function observeSessionQueries(
  native: object,
  parent: object | undefined,
  assertActive: () => void,
  onFailure: (error: unknown) => void,
): void {
  const original: unknown = Reflect.get(native, "session");
  if (typeof original !== "object" || original === null) return;

  const prepare: unknown = Reflect.get(original, "prepareQuery");
  if (typeof prepare !== "function") return;

  const session =
    parent && Reflect.get(parent, "session") === original
      ? scopeSharedSession(native, original)
      : original;
  Reflect.set(
    session,
    "prepareQuery",
    new Proxy(prepare, {
      apply(target, receiver, args) {
        const prepared: object = Reflect.apply(target, receiver, args);
        for (const method of ["execute", "all"]) {
          const execute: unknown = Reflect.get(prepared, method);
          if (typeof execute !== "function") continue;

          Reflect.set(
            prepared,
            method,
            new Proxy(execute, {
              async apply(target, receiver, args) {
                assertActive();
                try {
                  return await Reflect.apply(target, receiver, args);
                } catch (error) {
                  onFailure(error);
                  throw error;
                }
              },
            }),
          );
        }
        return prepared;
      },
    }),
  );
}
