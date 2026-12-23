import { readFileSync } from "node:fs";
import vm from "node:vm";
import { describe, expect, it } from "vitest";
import { CATEGORY_MAP } from "../../utils.js";

let definition;
vm.runInNewContext(readFileSync("MMM-BSR-Trash-Calendar.js", "utf8"), {
  Module: { register: (_name, module) => (definition = module) },
});

describe("frontend module definition", () => {
  it("shows every known category by default, including Berlin Recycling ones", () => {
    expect([...definition.defaults.categories].sort()).toEqual(Object.keys(CATEGORY_MAP).sort());
  });

  it("requests Font Awesome, which categories without a bundled SVG need", () => {
    expect([...definition.getStyles()]).toContain("font-awesome.css");
  });
});
