import {spawn} from "node:child_process";
import {createHash, randomUUID} from "node:crypto";
import {mkdir, readFile, writeFile} from "node:fs/promises";
import {createServer} from "node:http";
import {homedir} from "node:os";
import {basename, dirname, join} from "node:path";
import type {ParseArgsConfig} from "node:util";
import {parseArgs} from "node:util";
import {JSDOM} from "jsdom";
import type {Cell, CellMode, Notebook} from "../src/lib/notebook.js";
import {toNotebook} from "../src/lib/notebook.js";
import {deserialize, serialize} from "../src/lib/serialize.js";

const DEFAULT_ORIGIN = "https://observablehq.com";
const SYNC_PATH = ".observable/sync.json";
const MAX_ID = 2 ** 31 - 1; // the web stores cell ids as Postgres integers
const WEB_MODES = new Set<CellMode>(["js", "ts", "tsx", "ojs", "md", "html", "tex", "dot", "sql"]);

const options = {
  origin: {type: "string"},
  help: {type: "boolean", short: "h"}
} as const satisfies ParseArgsConfig["options"];

const originHelp = `  --origin <url>           the Observable origin; defaults to $OBSERVABLE_ORIGIN or ${DEFAULT_ORIGIN}
  -h, --help               show this message`;

/** A notebook as the web’s /api/notebook routes exchange it. */
type WebNotebook = {
  title?: string;
  theme?: string;
  cells: {id: number; mode: CellMode; value: string; pinned?: boolean; hidden?: boolean; output?: string; database?: string}[]; // prettier-ignore
};

type SyncEntry = {origin: string; id: string; version: number; hash: string};

export async function login(args?: string[]): Promise<void> {
  const {values} = parseArgs({args, options});
  if (values.help) {
    console.log(`usage: notebooks login

Signs in to Observable in the browser, for notebooks push and pull. Set
$BROWSER to the command that opens a URL, or to none to only print it.

${originHelp}
`);
    return;
  }
  const origin = getOrigin(values.origin);
  const state = randomUUID();
  const session = await new Promise<string>((resolve, reject) => {
    const server = createServer((request, response) => {
      if (request.method !== "POST" || request.url !== "/") return void response.writeHead(404).end(); // prettier-ignore
      let body = "";
      request.setEncoding("utf-8");
      request.on("data", (chunk) => (body += chunk));
      request.on("end", () => {
        const form = new URLSearchParams(body);
        const session = form.get("session");
        if (form.get("state") !== state || !session) return void response.writeHead(400).end("Bad request"); // prettier-ignore
        response.writeHead(200, {"Content-Type": "text/html; charset=utf-8"});
        response.end("<!doctype html><p>Signed in to the notebooks CLI. You can close this tab.</p>");
        clearTimeout(timeout);
        server.close();
        resolve(session);
      });
    });
    const timeout = setTimeout(() => {
      server.close();
      reject(new Error("timed out waiting for sign-in"));
    }, 600_000);
    server.listen(0, "127.0.0.1", () => {
      const {port} = server.address() as {port: number};
      const url = `${origin}/cli/signin?${new URLSearchParams({port: String(port), state})}`;
      console.error(`Sign in at ${url}`);
      openBrowser(url);
    });
  });
  const credentials = await readCredentials();
  credentials[origin] = session;
  const path = getCredentialsPath();
  await mkdir(dirname(path), {recursive: true});
  await writeFile(path, JSON.stringify(credentials, null, 2), {mode: 0o600});
  console.error(`Signed in to ${origin}`);
}

export async function push(args?: string[]): Promise<void> {
  const {values, positionals} = parseArgs({
    args,
    allowPositionals: true,
    options: {...options, owner: {type: "string"}, force: {type: "boolean"}}
  });
  const [path] = positionals;
  if (values.help || !path) {
    console.log(`usage: notebooks push <notebook>

Uploads a notebook to Observable. The first push creates a private notebook
and records its id in .observable/sync.json next to the notebook. Later
pushes edit that notebook, if no one else has edited it since the last
push or pull. The first push also adds an id attribute to each cell that
lacks one, so that edited cells keep their identity.

  --owner <login>          workspace for a new notebook; defaults to yours
  --force                  overwrite edits made on Observable since the last sync
${originHelp}
`);
    if (!values.help) process.exitCode = 1;
    return;
  }

  const source = await assignIds(path);
  const notebook = parse(source);
  const unsupported = notebook.cells.filter((cell) => !WEB_MODES.has(cell.mode));
  if (unsupported.length) {
    throw new Error(`Observable doesn’t support ${unsupported.map((cell) => `${cell.mode} cell ${cell.id}`).join(", ")}`); // prettier-ignore
  }
  for (const cell of notebook.cells) {
    if (cell.format) console.error(`warning: cell ${cell.id}’s format is local-only`);
  }
  if (notebook.readOnly) console.error("warning: readonly is local-only");

  const sync = await readSync(path);
  const name = basename(path);
  const entry = sync[name];
  const origin = getOrigin(values.origin ?? entry?.origin);
  const client = await getClient(origin);
  const body = toWeb(notebook);
  let id: string;
  let version: number;
  if (entry && entry.origin === origin) {
    id = entry.id;
    let from = entry.version;
    if (values.force) ({version: from} = await client.get(id));
    const response = await client.request(`/api/notebook/${id}/document`, "PUT", {version: from, notebook: body}); // prettier-ignore
    if (response.status === 409) {
      throw new Error(`${origin}/d/${id} changed since the last sync; run notebooks pull, or push --force to overwrite it`); // prettier-ignore
    }
    ({version} = await client.json(response));
  } else {
    const response = await client.request("/api/notebook/import", "POST", {owner: values.owner, notebook: body}); // prettier-ignore
    ({id, version} = await client.json(response));
  }
  sync[name] = {origin, id, version, hash: hash(source)};
  await writeSync(path, sync);
  console.log(`${origin}/d/${id}`);
}

export async function pull(args?: string[]): Promise<void> {
  const {values, positionals} = parseArgs({
    args,
    allowPositionals: true,
    options: {...options, force: {type: "boolean"}}
  });
  const [path, url] = positionals;
  if (values.help || !path) {
    console.log(`usage: notebooks pull <notebook> [url]

Downloads the notebook from Observable, replacing the local file. Pass the
notebook’s URL the first time; later pulls use the id that push or pull
recorded in .observable/sync.json. Refuses to replace local edits made
since the last sync unless --force.

  --force                  overwrite local edits made since the last sync
${originHelp}
`);
    if (!values.help) process.exitCode = 1;
    return;
  }

  const sync = await readSync(path);
  const name = basename(path);
  let entry: Pick<SyncEntry, "origin" | "id"> | undefined = sync[name];
  if (url) {
    const parsed = new URL(url, getOrigin(values.origin));
    const id = /^\/d\/([0-9a-f]{16})\b/.exec(parsed.pathname)?.[1];
    if (!id) throw new Error(`expected a URL like ${parsed.origin}/d/<id>: ${url}`);
    entry = {origin: parsed.origin, id};
  }
  if (!entry) throw new Error(`${path} isn’t synced yet; pass its Observable URL`);

  const local = await readFile(path, "utf-8").catch(() => null);
  if (local !== null && !values.force && hash(local) !== sync[name]?.hash) {
    throw new Error(`${path} has edits since the last sync; push them, or pull --force to discard them`); // prettier-ignore
  }

  const client = await getClient(entry.origin);
  const {version, notebook} = await client.get(entry.id);
  const output = serialize(fromWeb(notebook, local === null ? null : parse(local)), {document: new JSDOM().window.document}); // prettier-ignore
  await writeFile(path, output);
  sync[name] = {origin: entry.origin, id: entry.id, version, hash: hash(output)};
  await writeSync(path, sync);
  console.log(`${entry.origin}/d/${entry.id}@${version}`);
}

/**
 * Adds an id attribute to each cell lacking a valid, unique one, rewriting the
 * file in place, and returns its source. Without one, a cell’s id derives from
 * its value, so editing it would replace the cell.
 */
async function assignIds(path: string): Promise<string> {
  const source = await readFile(path, "utf-8");
  const tags: {index: number; id: number}[] = [];
  const ids = new Set<number>();
  const start = source.search(/<notebook\b/i);
  const pattern = /<script\b([^>]*)>/gi;
  pattern.lastIndex = Math.max(0, start);
  for (let match; (match = pattern.exec(source)); ) {
    const value = /\sid\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(match[1]);
    const id = Number(value?.[1] ?? value?.[2] ?? value?.[3]);
    const valid = Number.isInteger(id) && id > 0 && id <= MAX_ID && !ids.has(id);
    if (valid) ids.add(id);
    else if (value) throw new Error(`invalid or duplicate cell id: ${match[0]}`);
    tags.push({index: match.index + "<script".length, id: valid ? id : NaN});
    const end = source.slice(pattern.lastIndex).search(/<\/script/i); // script content is raw text
    if (end < 0) break;
    pattern.lastIndex += end;
  }
  const missing = tags.filter((tag) => isNaN(tag.id));
  if (!missing.length) return source;
  let next = Math.max(0, ...ids);
  if (next + missing.length > MAX_ID) throw new Error("too many cells");
  for (const tag of missing) tag.id = ++next;
  let output = source;
  for (const {index, id} of missing.reverse()) output = `${output.slice(0, index)} id="${id}"${output.slice(index)}`; // prettier-ignore
  await writeFile(path, output);
  console.error(`added ids to ${missing.length} cell${missing.length === 1 ? "" : "s"} in ${path}`);
  return output;
}

function parse(source: string): Notebook {
  return deserialize(source, {parser: new new JSDOM().window.DOMParser()});
}

function toWeb({title, theme, cells}: Notebook): WebNotebook {
  return {
    title,
    theme: typeof theme === "string" ? theme : `light-dark(${theme.light}, ${theme.dark})`,
    cells: cells.map(({id, mode, value, pinned, hidden, output, database}) => ({id, mode, value, pinned, hidden, output, database})) // prettier-ignore
  };
}

/** Returns the given web notebook, keeping local-only fields from the local notebook. */
function fromWeb({title, theme, cells}: WebNotebook, local: Notebook | null): Notebook {
  const localCells = new Map<number, Cell>(local?.cells.map((cell) => [cell.id, cell]));
  const match = theme && /^light-dark\(([\w-]+),\s*([\w-]+)\)$/.exec(theme);
  return toNotebook({
    title,
    theme: (match ? {light: match[1], dark: match[2]} : theme) as Notebook["theme"],
    readOnly: local?.readOnly,
    cells: cells.map((cell) => ({...cell, format: localCells.get(cell.id)?.format}))
  });
}

function getOrigin(origin = process.env.OBSERVABLE_ORIGIN ?? DEFAULT_ORIGIN): string {
  return new URL(origin).origin;
}

async function getClient(origin: string) {
  const session = process.env.OBSERVABLE_SESSION ?? (await readCredentials())[origin];
  if (!session) throw new Error(`not signed in to ${origin}; run notebooks login`);
  const client = {
    request(path: string, method = "GET", body?: unknown): Promise<Response> {
      return fetch(new URL(path, origin), {
        method,
        headers: {Cookie: `sesh=${session}`, ...(body !== undefined && {"Content-Type": "application/json"})}, // prettier-ignore
        body: body === undefined ? undefined : JSON.stringify(body)
      });
    },
    async json(response: Response) {
      if (response.ok) return response.json();
      const text = await response.text();
      if (response.status === 401 || response.status === 404) {
        throw new Error(`${response.url}: ${response.status} ${text}; run notebooks login if your session expired`); // prettier-ignore
      }
      throw new Error(`${response.url}: ${response.status} ${text}`);
    },
    async get(id: string): Promise<{version: number; notebook: WebNotebook}> {
      return client.json(await client.request(`/api/notebook/${id}/document`));
    }
  };
  return client;
}

function getCredentialsPath(): string {
  return join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "observablehq", "notebooks.json"); // prettier-ignore
}

async function readCredentials(): Promise<Record<string, string>> {
  return JSON.parse(await readFile(getCredentialsPath(), "utf-8").catch(() => "{}"));
}

function getSyncPath(path: string): string {
  return join(dirname(path), SYNC_PATH);
}

async function readSync(path: string): Promise<Record<string, SyncEntry>> {
  return JSON.parse(await readFile(getSyncPath(path), "utf-8").catch(() => "{}"));
}

async function writeSync(path: string, sync: Record<string, SyncEntry>): Promise<void> {
  await mkdir(dirname(getSyncPath(path)), {recursive: true});
  await writeFile(getSyncPath(path), `${JSON.stringify(sync, null, 2)}\n`);
}

function hash(source: string): string {
  return createHash("sha256").update(source).digest("hex");
}

function openBrowser(url: string): void {
  const browser = process.env.BROWSER;
  if (browser === "none") return;
  const [command, ...args] = browser
    ? [browser, url]
    : process.platform === "darwin"
      ? ["open", url]
      : process.platform === "win32"
        ? ["cmd", "/c", "start", "", url]
        : ["xdg-open", url];
  spawn(command, args, {stdio: "ignore", detached: true}).on("error", () => {}).unref();
}
