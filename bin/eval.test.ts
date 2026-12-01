import {execFile} from "node:child_process";
import {mkdtemp, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {promisify} from "node:util";
import {beforeAll, expect, test} from "vitest";

const exec = promisify(execFile);

let root: string;

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "notebooks-eval-"));
  await writeFile(
    join(root, "index.html"),
    `<!doctype html>
<notebook>
  <script type="module">
    const x = 21;
  </script>
  <script type="module">
    const doubled = await new Promise((resolve) => setTimeout(() => resolve(x * 2), 10));
  </script>
  <script type="module">
    const n = view(Inputs.range([0, 10], {value: 3}));
  </script>
  <script type="module">
    oops.nope
  </script>
</notebook>`
  );
});

function notebooks(...args: string[]) {
  return exec("tsx", ["bin/notebooks.ts", "eval", "--root", root, join(root, "index.html"), ...args]).then(
    ({stdout, stderr}) => ({stdout, stderr, code: 0}),
    ({stdout, stderr, code}) => ({stdout, stderr, code})
  );
}

test("notebooks eval prints values and errors", {timeout: 60_000}, async () => {
  const {stdout, stderr, code} = await notebooks("doubled + 1", "n", "nope", "x +", "--json", "-d", "x=50"); // prettier-ignore
  expect(code).toBe(1);
  expect(stderr).toBe("");
  expect(JSON.parse(stdout)).toEqual({
    results: [
      {expression: "doubled + 1", value: 101},
      {expression: "n", value: 3},
      {expression: "nope", error: {name: "RuntimeError", message: "nope is not defined"}},
      {expression: "x +", error: {name: "SyntaxError", message: "Unexpected token (1:3)"}}
    ],
    pending: 0,
    errors: [expect.objectContaining({index: 4, source: "oops.nope", message: "RuntimeError: oops is not defined"})], // prettier-ignore
    pageErrors: []
  });
});

test("notebooks eval without expressions checks for errors", {timeout: 60_000}, async () => {
  const {stdout, stderr, code} = await notebooks();
  expect(code).toBe(1);
  expect(stdout).toBe("");
  expect(stderr).toBe("cell 4 `oops.nope`: RuntimeError: oops is not defined\n");
});
