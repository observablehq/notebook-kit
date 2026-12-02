import {execFile, spawn} from "node:child_process";
import type {Server} from "node:http";
import {createServer} from "node:http";
import {mkdtemp, readFile, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {promisify} from "node:util";
import {afterAll, beforeAll, beforeEach, expect, test} from "vitest";

const exec = promisify(execFile);

type Stored = {version: number; notebook: {title?: string; theme?: string; cells: {id: number}[]}};

// A stand-in for the web app’s /api/notebook routes.
const notebooks = new Map<string, Stored>();
let server: Server;
let origin: string;
let root: string;

beforeAll(async () => {
  server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const json = (status: number, value: unknown) => response.writeHead(status, {"Content-Type": "application/json"}).end(JSON.stringify(value)); // prettier-ignore
    if (request.headers.cookie !== "sesh=s3cret.1") return json(404, "Not found");
    if (request.method === "POST" && request.url === "/api/notebook/import") {
      const id = String(notebooks.size + 1).padStart(16, "0");
      notebooks.set(id, {version: 1, notebook: JSON.parse(body).notebook});
      return json(201, {id, version: 1});
    }
    const id = /^\/api\/notebook\/(\w+)\/document$/.exec(request.url!)?.[1];
    const stored = id && notebooks.get(id);
    if (!stored) return json(404, "Not found");
    if (request.method === "GET") return json(200, stored);
    const {version, notebook} = JSON.parse(body);
    if (version !== stored.version) return json(409, "Conflict");
    stored.version++;
    stored.notebook = notebook;
    return json(200, {version: stored.version});
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as {port: number}).port}`;
});

afterAll(() => {
  server.close();
});

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "notebooks-sync-"));
});

function notebooksCli(...args: string[]) {
  const env = {...process.env, OBSERVABLE_ORIGIN: origin, OBSERVABLE_SESSION: "s3cret.1"};
  return exec("tsx", ["bin/notebooks.ts", ...args], {env}).then(
    ({stdout, stderr}) => ({stdout, stderr, code: 0}),
    ({stdout, stderr, code}) => ({stdout, stderr, code})
  );
}

const source = `<!doctype html>
<notebook theme="midnight">
  <title>Sync</title>
  <script type="text/markdown">
    # Sync
  </script>
  <script id="7" type="module" pinned>
    const s = "<script>";
  </script>
  <script type="module">
    s.length
  </script>
</notebook>
`;

test("notebooks push assigns ids, creates, then edits", {timeout: 60_000}, async () => {
  const path = join(root, "index.html");
  await writeFile(path, source);
  const first = await notebooksCli("push", path);
  expect(first).toMatchObject({code: 0, stdout: `${origin}/d/0000000000000001\n`});
  expect(first.stderr).toBe(`added ids to 2 cells in ${path}\n`);
  const assigned = await readFile(path, "utf-8");
  expect(assigned).toBe(source.replace('<script type="text/markdown">', '<script id="8" type="text/markdown">').replace('<script type="module">', '<script id="9" type="module">')); // prettier-ignore
  expect(notebooks.get("0000000000000001")).toMatchObject({
    version: 1,
    notebook: {
      title: "Sync",
      theme: "midnight",
      cells: [
        {id: 8, mode: "md", value: "# Sync", pinned: false},
        {id: 7, mode: "js", value: 'const s = "<script>";', pinned: true},
        {id: 9, mode: "js", value: "s.length"}
      ]
    }
  });

  await writeFile(path, assigned.replace("s.length", "s.length * 2"));
  expect(await notebooksCli("push", path)).toMatchObject({code: 0, stderr: ""});
  expect(notebooks.get("0000000000000001")).toMatchObject({version: 2, notebook: {cells: [{}, {}, {id: 9, value: "s.length * 2"}]}}); // prettier-ignore
  const sync = JSON.parse(await readFile(join(root, ".observable", "sync.json"), "utf-8"));
  expect(sync).toMatchObject({"index.html": {origin, id: "0000000000000001", version: 2}});
});

test("notebooks push refuses a stale version unless --force", {timeout: 60_000}, async () => {
  const path = join(root, "index.html");
  await writeFile(path, source);
  const {stdout} = await notebooksCli("push", path);
  const id = stdout.trim().split("/").pop()!;
  notebooks.get(id)!.version = 5; // edited on the web
  const stale = await notebooksCli("push", path);
  expect(stale.code).toBe(2);
  expect(stale.stderr).toMatch(/changed since the last sync/);
  expect(await notebooksCli("push", path, "--force")).toMatchObject({code: 0});
  expect(notebooks.get(id)!.version).toBe(6);
});

test("notebooks push rejects data loaders", {timeout: 60_000}, async () => {
  const path = join(root, "index.html");
  await writeFile(path, `<notebook><script id="1" type="text/x-python">print(1)</script></notebook>`);
  const {code, stderr} = await notebooksCli("push", path);
  expect(code).toBe(2);
  expect(stderr).toMatch(/doesn’t support python cell 1/);
});

test("notebooks pull replaces the file, keeping local-only fields", {timeout: 60_000}, async () => {
  const path = join(root, "index.html");
  await writeFile(path, source);
  const {stdout} = await notebooksCli("push", path);
  const id = stdout.trim().split("/").pop()!;
  const stored = notebooks.get(id)!;
  stored.version = 3;
  stored.notebook = {...stored.notebook, title: "Edited", cells: stored.notebook.cells.slice(1)};
  expect(await notebooksCli("pull", path)).toMatchObject({code: 0, stdout: `${origin}/d/${id}@3\n`}); // prettier-ignore
  const pulled = await readFile(path, "utf-8");
  expect(pulled).toMatch(/<title>Edited<\/title>/);
  expect(pulled).not.toMatch(/# Sync/);

  await writeFile(path, pulled.replace("s.length", "s.size"));
  const refused = await notebooksCli("pull", path);
  expect(refused.code).toBe(2);
  expect(refused.stderr).toMatch(/has edits since the last sync/);
});

test("notebooks pull links a new file to a URL", {timeout: 60_000}, async () => {
  notebooks.set("00000000000000ff", {version: 4, notebook: {title: "Remote", cells: [{id: 1, mode: "md", value: "hi"} as {id: number}]}}); // prettier-ignore
  const path = join(root, "remote.html");
  expect(await notebooksCli("pull", path, `${origin}/d/00000000000000ff`)).toMatchObject({code: 0});
  expect(await readFile(path, "utf-8")).toBe(`<!doctype html>
<notebook theme="air">
  <title>Remote</title>
  <script id="1" type="text/markdown">
    hi
  </script>
</notebook>
`);
});

test("notebooks login stores the session the browser posts", {timeout: 60_000}, async () => {
  const env = {...process.env, OBSERVABLE_ORIGIN: origin, XDG_CONFIG_HOME: root, BROWSER: "none"};
  const child = spawn("tsx", ["bin/notebooks.ts", "login"], {env});
  let stderr = "";
  const url = await new Promise<URL>((resolve) => {
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
      const match = /Sign in at (\S+)/.exec(stderr);
      if (match) resolve(new URL(match[1]));
    });
  });
  expect(url.pathname).toBe("/cli/signin");
  const callback = `http://127.0.0.1:${url.searchParams.get("port")}/`;
  const wrong = await fetch(callback, {method: "POST", body: new URLSearchParams({state: "nope", session: "x"})}); // prettier-ignore
  expect(wrong.status).toBe(400);
  const right = await fetch(callback, {method: "POST", body: new URLSearchParams({state: url.searchParams.get("state")!, session: "s3cret.1"})}); // prettier-ignore
  expect(right.status).toBe(200);
  await new Promise((resolve) => child.on("exit", resolve));
  expect(JSON.parse(await readFile(join(root, "observablehq", "notebooks.json"), "utf-8"))).toEqual({[origin]: "s3cret.1"}); // prettier-ignore
});
