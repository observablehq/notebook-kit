#!/usr/bin/env node

const [, , command] = process.argv;

switch (command) {
  case "build": {
    const {default: run} = await import("./build.js");
    await run(process.argv.slice(3));
    break;
  }
  case "download": {
    const {default: run} = await import("./download.js");
    await run(process.argv.slice(3));
    break;
  }
  case "cells":
  case "eval":
  case "screenshot": {
    const {default: run} = await import(`./${command}.js`);
    try {
      await run(process.argv.slice(3));
    } catch (error) {
      console.error(error instanceof Error ? `${error.name}: ${error.message}` : error);
      process.exitCode = 2;
    }
    break;
  }
  case "login":
  case "push":
  case "pull": {
    const sync = await import("./sync.js");
    try {
      await sync[command](process.argv.slice(3));
    } catch (error) {
      console.error(error instanceof Error ? `${error.name}: ${error.message}` : error);
      process.exitCode = 2;
    }
    break;
  }
  case "preview": {
    const {default: run} = await import("./preview.js");
    await run(process.argv.slice(3));
    break;
  }
  case "query": {
    const {default: run} = await import("./query.js");
    await run(process.argv.slice(3));
    break;
  }
  case "version": {
    const {version} = (await import("../package.json", {with: {type: "json"}})).default;
    console.log(version);
    break;
  }
  default: {
    console.log(
      `usage: notebooks <command>

  preview      start the preview server
  build        generate a static site
  cells        list a notebook’s cells and their state
  eval         evaluate expressions in a notebook
  screenshot   screenshot cells or charts in a notebook
  download     download an Observable Notebook as HTML
  login        sign in to Observable, for push and pull
  push         upload a notebook to Observable
  pull         download a notebook from Observable, replacing the local file
  query        run a database query
  help         print usage information
  version      print the version
`
    );
    if (command !== "help") process.exit(1);
    break;
  }
}
