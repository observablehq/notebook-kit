import {execFile} from "node:child_process";
import {mkdtemp, readFile, realpath, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {promisify} from "node:util";
import {beforeAll, expect, test} from "vitest";

const exec = promisify(execFile);

let root: string;

beforeAll(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "notebooks-eval-")));
  await writeFile(
    join(root, "index.html"),
    `<!doctype html>
<notebook>
  <script type="module">
    const x = 21;
    console.log("x is", x);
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
  <script id="7" type="module">
    html\`<div style="width: 200px; height: 100px; background: red;">\`
  </script>
</notebook>`
  );
  await writeFile(
    join(root, "duplicate.html"),
    `<!doctype html>
<notebook>
  <script type="module">
    const a = 1;
  </script>
  <script type="module">
    const a = 2;
  </script>
</notebook>`
  );
  await writeFile(
    join(root, "remote.html"),
    `<!doctype html>
<notebook>
  <script type="module">
    const now = new Date().toISOString();
    const data = await fetch("https://example.test/data.json").then((r) => r.json());
  </script>
</notebook>`
  );
  await writeFile(
    join(root, "remote.har"),
    JSON.stringify({
      log: {
        version: "1.2",
        creator: {name: "test", version: "1"},
        entries: [
          {
            startedDateTime: "2020-01-01T00:00:00.000Z",
            time: 1,
            request: {method: "GET", url: "https://example.test/data.json", httpVersion: "HTTP/1.1", headers: [], queryString: [], cookies: [], headersSize: -1, bodySize: 0}, // prettier-ignore
            response: {status: 200, statusText: "OK", httpVersion: "HTTP/1.1", headers: [{name: "Content-Type", value: "application/json"}], cookies: [], content: {size: 11, mimeType: "application/json", text: '{"value":1}'}, redirectURL: "", headersSize: -1, bodySize: 11}, // prettier-ignore
            cache: {},
            timings: {send: 0, wait: 1, receive: 0}
          }
        ]
      }
    })
  );
});

function notebooks(command: string, notebook: string, ...args: string[]) {
  return exec("tsx", ["bin/notebooks.ts", command, "--root", root, join(root, notebook), ...args]).then(
    ({stdout, stderr}) => ({stdout, stderr: withoutFonts(stderr), code: 0}),
    ({stdout, stderr, code}) => ({stdout, stderr: withoutFonts(stderr), code})
  );
}

// The fonts come from notebook-kit’s own node_modules, which the temporary
// root’s preview server isn’t allowed to serve.
function withoutFonts(stderr: string): string {
  return stderr.split("\n").filter((line) => !line.includes(".woff2")).join("\n");
}

test("notebooks eval prints values and errors", {timeout: 60_000}, async () => {
  const {stdout, stderr, code} = await notebooks("eval", "index.html", "doubled + 1", "n", "nope", "x +", "--json", "-d", "x=50"); // prettier-ignore
  expect(code).toBe(1);
  expect(stderr).toBe("");
  const response = JSON.parse(stdout);
  expect(response).toMatchObject({
    results: [
      {expression: "doubled + 1", value: 101},
      {expression: "n", value: 3},
      {expression: "nope", error: {name: "RuntimeError", message: "nope is not defined"}},
      {expression: "x +", error: {name: "SyntaxError", message: "Unexpected token (1:3)"}}
    ],
    pending: 0,
    errors: [{index: 4, source: "oops.nope", message: "RuntimeError: oops is not defined"}],
    warnings: [],
    pageErrors: []
  });
});

test("notebooks eval without expressions checks for errors", {timeout: 60_000}, async () => {
  const {stdout, stderr, code} = await notebooks("eval", "index.html");
  expect(code).toBe(1);
  expect(stdout).toBe("");
  expect(stderr).toBe(
    "cell 4 `oops.nope`: RuntimeError: oops is not defined\n" +
    "cell 1 x: console.log: x is 21\n"
  );
});

test("notebooks eval reports duplicate definitions", {timeout: 60_000}, async () => {
  const {stderr, code} = await notebooks("eval", "duplicate.html");
  expect(code).toBe(1);
  expect(stderr).toMatch(/^warning: a is defined in cells 1 and 2$/m);
});

test("notebooks eval --timings reports each cell", {timeout: 60_000}, async () => {
  const {stdout} = await notebooks("eval", "index.html", "doubled", "--timings");
  expect(stdout).toMatch(/^42\n/);
  expect(stdout).toMatch(/ms {2}×1 +last +\d+\.\d ms {2}cell 2 doubled$/m);
});

test("notebooks cells lists each cell", {timeout: 60_000}, async () => {
  const {stdout, code} = await notebooks("cells", "index.html");
  expect(code).toBe(1); // cell 4 is rejected
  const lines = stdout.trimEnd().split("\n");
  expect(lines[0]).toMatch(/^ {2}1 {2}#\d+ +fulfilled +\d+\.\d ms {2}x$/);
  expect(lines[1]).toMatch(/^ {2}2 {2}#\d+ +fulfilled +\d+\.\d ms {2}doubled {2}← x$/);
  expect(lines[3]).toMatch(/^ {2}4 {2}#\d+ +rejected +`oops\.nope`$/); // fails before running, so no time
  expect(lines[4]).toMatch(/RuntimeError: oops is not defined$/);
  expect(lines[5]).toMatch(/^ {2}5 {2}#7 +fulfilled +\d+\.\d ms {2}`html`/);
});

test("notebooks eval --replay serves recorded requests at their time", {timeout: 60_000}, async () => {
  const {stdout, code} = await notebooks("eval", "remote.html", "now", "data", "--replay", join(root, "remote.har")); // prettier-ignore
  expect(code).toBe(0);
  expect(stdout).toBe("now: '2020-01-01T00:00:00.000Z'\ndata: { value: 1 }\n");
});

test("notebooks screenshot targets cells by name and id", {timeout: 60_000}, async () => {
  const {stdout, stderr, code} = await notebooks("screenshot", "index.html", "n", "#7", "doubled", "#8", "-o", join(root, "named")); // prettier-ignore
  expect(code).toBe(1);
  expect(stdout).toBe(`${join(root, "named", "index-n.png")}\n${join(root, "named", "index-id-7.png")}\n`);
  expect(stderr).toMatch(/^doubled: Error: cell doubled displays nothing$/m);
  expect(stderr).toMatch(/^#8: Error: no cell with id 8$/m);
});

test("notebooks screenshot writes PNGs of cells and nodes", {timeout: 60_000}, async () => {
  const {stdout, stderr, code} = await notebooks("screenshot", "index.html", "5", "html`<b>hi</b>`", "1", "-o", join(root, "shots")); // prettier-ignore
  expect(code).toBe(1);
  expect(stdout).toBe(`${join(root, "shots", "index-cell-5.png")}\n${join(root, "shots", "index-2.png")}\n`);
  expect(stderr).toMatch(/^1: Error: cell 1 displays nothing$/m);
  const png = await readFile(join(root, "shots", "index-cell-5.png"));
  expect(png.subarray(1, 4).toString()).toBe("PNG");
  const height = png.readUInt32BE(20); // the 100px div at 2x, plus the cell’s line box
  expect(height).toBeGreaterThanOrEqual(200);
  expect(height).toBeLessThan(220);
});
