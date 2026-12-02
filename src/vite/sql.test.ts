import {assert, test} from "vitest";
import {resolveSqlFiles} from "./sql.js";

test("resolveSqlFiles replaces string literals in FROM clauses and table functions", async () => {
  const cases: [input: string, sql: string, files: string[]][] = [
    ["FROM './data/b.csv'", "FROM 'data/b.csv'", ["data/b.csv"]],
    ["FROM read_csv('./c.csv', header = true)", "FROM read_csv('c.csv', header = true)", ["c.csv"]],
    ["FROM 'a.csv' JOIN (FROM './b.csv') USING (id)", "FROM 'a.csv' JOIN (FROM 'b.csv') USING (id)", ["a.csv", "b.csv"]], // prettier-ignore
    ["FROM './it''s.csv'", "FROM 'it''s.csv'", ["it's.csv"]],
    ["FROM './a.csv' WHERE x > ${min + 1}", "FROM 'a.csv' WHERE x > ${min + 1}", ["a.csv"]],
    ["FROM 'a.csv' WHERE x > ${min} UNION ALL FROM './b.csv'", "FROM 'a.csv' WHERE x > ${min} UNION ALL FROM 'b.csv'", ["a.csv", "b.csv"]] // prettier-ignore
  ];
  for (const [input, sql, files] of cases) {
    assert.deepStrictEqual(await resolveSqlFiles(input, () => true), {sql, files}, input);
  }
});

test("resolveSqlFiles ignores table names, values, and queries it cannot parse", async () => {
  for (const sql of [
    'FROM t JOIN "t.csv" USING (id) JOIN main.t USING (id)',
    "SELECT './a.csv' AS name",
    "SELECT * FROM",
    "CREATE TABLE t AS FROM './a.csv'"
  ]) {
    assert.deepStrictEqual(await resolveSqlFiles(sql, () => true), {sql, files: []}, sql);
  }
});

test("resolveSqlFiles ignores strings that are not local files", async () => {
  const sql = "FROM 'https://example.com/x.csv' JOIN './data/*.csv' USING (a)";
  assert.deepStrictEqual(await resolveSqlFiles(sql, () => false), {sql, files: []});
});
