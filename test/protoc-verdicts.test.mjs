import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { compileProtoFiles, parseProto } from "../dist/index.js";

const { options, cases } = JSON.parse(readFileSync(new URL("./fixtures/protoc-verdicts.json", import.meta.url), "utf8"));

/** Compiles the files of a case and returns the error message, if any. */
function compileCase({ files }) {
  try {
    compileProtoFiles(Object.entries(files).map(([name, source]) => parseProto(source.replace("<options>", options), name)));
    return undefined;
  } catch (error) {
    return error.message;
  }
}

for (const verdict of ["accepts", "rejects"]) {
  test(`${verdict} the same schemas as protoc`, () => {
    for (const item of cases.filter((candidate) => (candidate.error === undefined) === (verdict === "accepts"))) {
      const error = compileCase(item);
      if (verdict === "accepts") assert.equal(error, undefined, `${item.name} is valid, but the compiler says: ${error}`);
      else assert.notEqual(error, undefined, `${item.name} is accepted, but protoc says: ${item.error}`);
    }
  });
}
