import pg from "pg";

/** A promise that is resolved from outside. */
interface Deferred {
  promise: Promise<void>;
  resolve: () => void;
}

function deferred(): Deferred {
  let resolve = () => {};
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function wait(milliseconds: number): Promise<void> {
  return new Promise((done) => setTimeout(done, milliseconds));
}

/** What a transaction callback uses to deadlock itself against the competing session. */
export interface DeadlockProbe {
  /** Schema-qualified table with rows `id = 1` and `id = 2`, each with an integer `v`. */
  readonly table: string;
  /** Call first in every callback run; returns the attempt number (1, 2, ...). */
  nextAttempt(): number;
  /**
   * Call after locking row 1: waits until the competitor holds row 2. The callback's next
   * statement, locking row 2, then deadlocks with the competitor's request for row 1.
   */
  holdsFirst(attempt: number): Promise<void>;
}

/**
 * Real lock contention, with no mocks: a second session deadlocks with the transaction under
 * test on every attempt. The transaction under test starts waiting first, so PostgreSQL aborts
 * it (SQLSTATE 40P01) after `deadlock_timeout` (1s by default) while the competitor proceeds.
 *
 * `run` receives the probe and should call the adapter's owned transaction with a callback that
 * locks row 1, awaits `holdsFirst`, then locks row 2. The helper stops the competitor and drops
 * its table afterwards, whatever `run` returns or throws.
 */
export async function withDeadlockingCompetitor<T>(
  url: string,
  schema: string,
  run: (probe: DeadlockProbe) => Promise<T>,
): Promise<{ outcome: PromiseSettledResult<T>; attempts: number }> {
  const table = `"${schema}".deadlock_probe`;
  const setup = new pg.Client({ connectionString: url });
  const competitor = new pg.Client({ connectionString: url });
  await setup.connect();
  await competitor.connect();

  await setup.query(`CREATE SCHEMA IF NOT EXISTS "${schema}"`);
  await setup.query(`CREATE TABLE ${table} (id integer PRIMARY KEY, v integer NOT NULL)`);
  await setup.query(`INSERT INTO ${table} VALUES (1, 0), (2, 0)`);

  let attempts = 0;
  let stopped = false;
  const started = new Map<number, Deferred>();
  const aHolds = new Map<number, Deferred>();
  const bHolds = new Map<number, Deferred>();
  const slot = (map: Map<number, Deferred>, attempt: number) => {
    let entry = map.get(attempt);
    if (entry === undefined) {
      entry = deferred();
      map.set(attempt, entry);
    }
    return entry;
  };
  const stopSignal = deferred();

  const probe: DeadlockProbe = {
    table,
    nextAttempt() {
      attempts++;
      slot(started, attempts).resolve();
      return attempts;
    },
    async holdsFirst(attempt) {
      slot(aHolds, attempt).resolve();
      await slot(bHolds, attempt).promise;
    },
  };

  const rival = (async () => {
    for (let attempt = 1; !stopped; attempt++) {
      await Promise.race([slot(started, attempt).promise, stopSignal.promise]);
      if (stopped) return;

      await competitor.query("BEGIN");
      try {
        await competitor.query(`UPDATE ${table} SET v = v + 1 WHERE id = 2`);
        slot(bHolds, attempt).resolve();
        await Promise.race([slot(aHolds, attempt).promise, stopSignal.promise]);
        if (stopped) return;

        // Let the transaction under test block on row 2 first, so it is the one aborted.
        await wait(300);
        await competitor.query(`UPDATE ${table} SET v = v + 1 WHERE id = 1`);
        await competitor.query("COMMIT");
      } catch {
        await competitor.query("ROLLBACK").catch(() => {});
      }
    }
  })();

  let outcome: PromiseSettledResult<T>;
  try {
    outcome = { status: "fulfilled", value: await run(probe) };
  } catch (reason) {
    outcome = { status: "rejected", reason };
  } finally {
    stopped = true;
    stopSignal.resolve();
    await rival;
    await competitor.query("ROLLBACK").catch(() => {});
    await competitor.end();
    await setup.query(`DROP TABLE ${table}`);
    await setup.end();
  }

  return { outcome, attempts };
}
