import { describe, expect, test } from "bun:test";
import { readFileSync } from "fs";
import { join } from "path";

describe("session pane", () => {
  test("openSession puts its markup in the page before wiring the buttons", () => {
    const source = readFileSync(join(import.meta.dir, "html.ts"), "utf8");
    const start = source.indexOf("async function openSession(");
    const render = source.indexOf("d.innerHTML=h;", start);
    const firstWire = source.indexOf('document.getElementById("loadup").onclick', start);
    expect(start).toBeGreaterThan(-1);
    expect(render).toBeGreaterThan(start);
    expect(firstWire).toBeGreaterThan(render);
  });
});
