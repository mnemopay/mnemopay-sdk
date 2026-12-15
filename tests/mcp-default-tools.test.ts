import { describe, expect, it } from "vitest";
import { TOOL_GROUPS, resolveToolFilter } from "../src/mcp/server.js";

describe("MCP default tool set", () => {
  it("includes the governance tools by default", () => {
    const tools = resolveToolFilter(undefined);
    for (const name of TOOL_GROUPS.governance) expect(tools.has(name)).toBe(true);
    for (const name of ["remember", "balance", "charge", "settle"]) expect(tools.has(name)).toBe(true);
    expect(tools.size).toBe(25);
  });

  it("treats an empty spec and an unknown group as the default", () => {
    const essentials = [...resolveToolFilter("essentials")].sort();
    expect([...resolveToolFilter("")].sort()).toEqual(essentials);
    expect([...resolveToolFilter("nope")].sort()).toEqual(essentials);
  });

  it("accepts reputation as an alias for the fico group", () => {
    expect([...resolveToolFilter("reputation")].sort()).toEqual([...TOOL_GROUPS.fico].sort());
  });
});
