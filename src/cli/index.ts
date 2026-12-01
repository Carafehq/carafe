#!/usr/bin/env bun
/**
 * The carafe entrypoint: a thin shell that loads every command from ./main.
 * Kept separate so a command that must start fast can be dispatched here
 * before the rest of the CLI is loaded.
 */
import { processStartedAt, startupLog } from "./startup";

if (process.argv[2] === "watch") startupLog(`process start (processStartedAt=${processStartedAt})`);

if (process.argv[2] === "reflex" && (process.argv.includes("--hook") || process.argv.includes("--pretool"))) {
  const { runHookEntry } = await import("../reflex/hook-entry");
  process.exitCode = await runHookEntry(process.argv.slice(3));
} else {
  await import("./main");
}

export {};
