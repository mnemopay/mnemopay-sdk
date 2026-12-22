import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { loadTransformers } from "../src/recall/transformers.js";

describe("optional @huggingface/transformers", () => {
  it("is an optional peer dependency, never installed by default (~470 MB with onnxruntime)", () => {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    expect(pkg.dependencies["@huggingface/transformers"]).toBeUndefined();
    // optionalDependencies ARE installed by a plain `npm install`; that is what made
    // a fresh install 530 MB. It must be an opt-in peer instead.
    expect(pkg.optionalDependencies?.["@huggingface/transformers"]).toBeUndefined();
    expect(pkg.peerDependencies["@huggingface/transformers"]).toBeTruthy();
    expect(pkg.peerDependenciesMeta["@huggingface/transformers"]?.optional).toBe(true);
  });

  it("CONTROL: when installed, the real package loads", async () => {
    const t = await loadTransformers("test");
    expect(typeof t.pipeline).toBe("function");
  });

  it("when missing, the error names the feature and how to install it", async () => {
    const missing = () => Promise.reject(Object.assign(new Error("Cannot find package"), { code: "ERR_MODULE_NOT_FOUND" }));
    await expect(loadTransformers('embeddingProvider "bge"', missing)).rejects.toThrow(
      /embeddingProvider "bge" needs the optional package @huggingface\/transformers.*npm install @huggingface\/transformers/,
    );
  });

  it("other load errors are passed through unchanged", async () => {
    const broken = () => Promise.reject(new Error("onnxruntime binding failed"));
    await expect(loadTransformers("x", broken)).rejects.toThrow("onnxruntime binding failed");
  });
});
