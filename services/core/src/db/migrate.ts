import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { SqlError, UnknownError } from "effect/sql/SqlError";

const MIGRATIONS_DIR = fileURLToPath(new URL("./migrations/", import.meta.url));

/**
 * Splits a PostgreSQL migration script into individual top-level statements while
 * preserving `--` line comments, nested block comments, single-quoted strings,
 * double-quoted identifiers, and `$tag$...$tag$` dollar-quoted blocks.
 */
export function splitSqlStatements(script: string): string[] {
  const statements: string[] = [];
  let start = 0;
  let i = 0;
  const len = script.length;
  let inSingle = false;
  // In an E'…' escape string a backslash escapes the next character, including a quote.
  let inEscapeString = false;
  let inDouble = false;
  let blockCommentDepth = 0;
  let dollarTag: string | null = null;

  const pushSlice = (end: number) => {
    const trimmed = script.slice(start, end).trim();
    if (trimmed.length > 0 && !isCommentOnly(trimmed)) statements.push(trimmed);
  };

  while (i < len) {
    const ch = script[i];
    const next = script[i + 1];

    if (blockCommentDepth > 0) {
      if (ch === "/" && next === "*") {
        blockCommentDepth++;
        i += 2;
      } else if (ch === "*" && next === "/") {
        blockCommentDepth--;
        i += 2;
      } else {
        i++;
      }
      continue;
    }

    if (dollarTag !== null) {
      if (ch === "$" && script.startsWith(dollarTag, i)) {
        i += dollarTag.length;
        dollarTag = null;
      } else {
        i++;
      }
      continue;
    }

    if (inSingle) {
      if (inEscapeString && ch === "\\") {
        i += 2;
        continue;
      }
      if (ch === "'") {
        if (next === "'") {
          i += 2;
        } else {
          inSingle = false;
          i++;
        }
      } else {
        i++;
      }
      continue;
    }

    if (inDouble) {
      if (ch === '"') {
        if (next === '"') {
          i += 2;
        } else {
          inDouble = false;
          i++;
        }
      } else {
        i++;
      }
      continue;
    }

    if (ch === "-" && next === "-") {
      const nl = script.indexOf("\n", i + 2);
      i = nl === -1 ? len : nl + 1;
      continue;
    }

    if (ch === "/" && next === "*") {
      blockCommentDepth = 1;
      i += 2;
      continue;
    }

    if (ch === "'") {
      inSingle = true;
      inEscapeString = /[Ee]/.test(script[i - 1] ?? "") && !/[A-Za-z0-9_$]/.test(script[i - 2] ?? "");
      i++;
      continue;
    }

    if (ch === '"') {
      inDouble = true;
      i++;
      continue;
    }

    if (ch === "$") {
      const match = /^\$[A-Za-z_0-9]*\$/.exec(script.slice(i));
      if (match) {
        dollarTag = match[0];
        i += dollarTag.length;
        continue;
      }
    }

    if (ch === ";") {
      pushSlice(i);
      start = i + 1;
      i++;
      continue;
    }

    i++;
  }

  pushSlice(len);
  return statements;
}

function isCommentOnly(stmt: string): boolean {
  // One left-to-right pass, so `--` inside a block comment (or `/*` after `--`) is never taken for the other.
  return stmt.replace(/--[^\n]*|\/\*[\s\S]*?\*\//g, "").trim().length === 0;
}

/**
 * Applies pending numbered SQL migrations in order, each in its own transaction,
 * using Effect `SqlClient` identically on both `@effect/sql-pg` and `@effect/sql-pglite`.
 */
export const migrate: Effect.Effect<string[], SqlError, SqlClient.SqlClient> = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql.unsafe(
    "CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())",
  ).unprepared;
  const rows = yield* sql<{ name: string }>`SELECT name FROM schema_migrations`;
  const applied = new Set(rows.map((r) => r.name));
  const files = yield* Effect.tryPromise({
    try: async () => (await readdir(MIGRATIONS_DIR)).filter((f) => /^\d{4}_.+\.sql$/.test(f)).sort(),
    catch: (cause) =>
      new SqlError({
        reason: new UnknownError({
          cause,
          message: `Failed to read migrations from ${MIGRATIONS_DIR}`,
          operation: "migrate",
        }),
      }),
  });
  const ran: string[] = [];
  for (const file of files) {
    if (applied.has(file)) continue;
    const text = yield* Effect.tryPromise({
      try: () => readFile(`${MIGRATIONS_DIR}${file}`, "utf8"),
      catch: (cause) =>
        new SqlError({
          reason: new UnknownError({ cause, message: `Failed to read migration ${file}`, operation: "migrate" }),
        }),
    });
    const statements = splitSqlStatements(text);
    yield* sql.withTransaction(
      Effect.gen(function* () {
        for (const stmt of statements) {
          yield* sql.unsafe(stmt).unprepared;
        }
        yield* sql`INSERT INTO schema_migrations (name) VALUES (${file})`;
      }),
    );
    ran.push(file);
  }
  return ran;
});
