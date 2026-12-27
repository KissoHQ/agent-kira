import type { Database } from "@request-agent/core";

// The database, whose given method fails while `down` says so, as when the connection is lost.
export function failingWhen(
  db: Database,
  method: "select" | "insert" | "transaction" | "update" | "execute",
  down: () => boolean,
): Database {
  return new Proxy(db, {
    get(target, property) {
      if (property === method && down()) {
        return () => {
          throw new Error("Connection terminated");
        };
      }
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}
