import type {DuckDBConnection} from "@duckdb/node-api";
import {Sourcemap} from "../javascript/sourcemap.js";
import {parseTemplate} from "../javascript/template.js";
import {normalize} from "../lib/path.js";

/** A DuckDB connection, or null if @duckdb/node-api is not installed. */
let connection: Promise<DuckDBConnection | null> | undefined;

/** Returns the given string as a SQL string literal, such as 'it''s.csv'. */
function quote(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

/**
 * Finds the local files read by the given SQL cell, as in FROM './data/b.csv'
 * or read_csv('./data/b.csv'), and replaces each with its normalized name,
 * 'data/b.csv'. Returns the new SQL and the file names.
 */
export async function resolveSqlFiles(
  input: string,
  isFile: (name: string) => boolean
): Promise<{sql: string; files: string[]}> {
  const output = new Sourcemap(input);
  const files: string[] = [];
  const db = await (connection ??= import("@duckdb/node-api").then(
    async (duckdb) => (await duckdb.DuckDBInstance.create(":memory:")).connect(),
    (error) => {
      if (error.code !== "ERR_MODULE_NOT_FOUND") throw error;
      console.warn("warning: install @duckdb/node-api to query files in SQL cells");
      return null;
    }
  ));
  if (db === null) return {sql: input, files};

  // Replace each ${…} with a parameter of the same length, so that the indexes
  // reported by DuckDB are also indexes into the input.
  let sql = input;
  const {quasis} = parseTemplate(input);
  for (let i = 1; i < quasis.length; ++i) {
    const start = quasis[i - 1].end;
    const end = quasis[i].start;
    sql = sql.slice(0, start) + "?".padEnd(end - start) + sql.slice(end);
  }

  // DuckDB parses both FROM 'a.csv' and FROM t as a table reference; only a
  // string literal (at the index reported by DuckDB) refers to a file.
  const add = (literal: unknown, start: number): void => {
    if (typeof literal !== "string" || !sql.startsWith(quote(literal), start)) return;
    const name = normalize(literal);
    if (!isFile(name)) return;
    files.push(name);
    if (name !== literal) output.replaceLeft(start, start + quote(literal).length, quote(name));
  };

  const reader = await db.runAndReadAll("SELECT json_serialize_sql($1::VARCHAR) AS json", [sql]);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (function visit(node: any): void {
    if (typeof node !== "object" || node === null) return;
    if (node.type === "BASE_TABLE") {
      add(node.table_name, node.query_location);
    } else if (node.type === "TABLE_FUNCTION") {
      const [arg] = node.function.children;
      add(arg?.value?.value, arg?.query_location);
    }
    Object.values(node).forEach(visit); // also visits array elements
  })(JSON.parse(reader.getRowObjects()[0].json as string).statements);
  return {sql: String(output), files};
}
