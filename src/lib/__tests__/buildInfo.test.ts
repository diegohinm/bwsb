import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";

import {
  describeBuildInfo,
  developmentBuildInfo,
  getBuildInfo,
  loadBuildInfo,
  parseBuildInfo,
} from "../buildInfo.js";

/**
 * The runtime half of versioning: reading the dist/build-info.json that
 * scripts/generate-version.mjs writes during `npm run build`, and the
 * development fallback when there is no compiled build (tsx).
 */

let dir: string;
const file = (name: string, contents: string) => {
  const full = path.join(dir, name);
  writeFileSync(full, contents);
  return full;
};

before(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), "bwsb-build-info-"));
});

after(() => {
  rmSync(dir, { recursive: true, force: true });
});

const RELEASE = {
  application: "bwsb",
  version: "1.0.15",
  commit: "abc1234",
  buildDate: "2026-12-02T18:00:00Z",
};

describe("parseBuildInfo", () => {
  it("accepts the metadata generate-version.mjs writes", () => {
    assert.deepEqual(
      parseBuildInfo({ ...RELEASE, commitSha: "abc1234".padEnd(40, "0"), tag: "v1.0.15", source: "remote-tag" }),
      RELEASE,
    );
    assert.deepEqual(parseBuildInfo({ ...RELEASE, version: "1.0.0-dev+abc1234" })?.version, "1.0.0-dev+abc1234");
  });

  it("keeps only the four public fields, whatever else the file carries", () => {
    const parsed = parseBuildInfo({ ...RELEASE, DATABASE_URL: "postgres://user:secret@host/db", token: "x" });
    assert.deepEqual(Object.keys(parsed ?? {}).sort(), ["application", "buildDate", "commit", "version"]);
  });

  it("rejects malformed metadata instead of serving it", () => {
    for (const bad of [
      null,
      "1.0.0",
      { ...RELEASE, version: "latest" },
      { ...RELEASE, version: 1 },
      { ...RELEASE, commit: "<script>" },
      { ...RELEASE, buildDate: "yesterday" },
      { ...RELEASE, application: "" },
    ]) {
      assert.equal(parseBuildInfo(bad), null, JSON.stringify(bad));
    }
  });
});

describe("loadBuildInfo", () => {
  it("reads the compiled build's metadata file", () => {
    const info = loadBuildInfo({ buildInfoFile: file("build-info.json", JSON.stringify(RELEASE)) });
    assert.deepEqual(info, RELEASE);
  });

  it("falls back to a development version when there is no compiled build", () => {
    const versionFile = file("version.json", JSON.stringify({ major: 2, minor: 3 }));
    const info = loadBuildInfo({
      buildInfoFile: path.join(dir, "missing.json"),
      versionFile,
      env: { RENDER_GIT_COMMIT: "def5678".padEnd(40, "9") },
      now: new Date("2026-12-02T18:00:00.500Z"),
    });
    assert.deepEqual(info, {
      application: "bwsb",
      version: "2.3.0-dev+def5678",
      commit: "def5678",
      buildDate: "2026-12-02T18:00:00Z",
    });
  });

  it("falls back as well when the file exists but is corrupt", () => {
    const info = loadBuildInfo({
      buildInfoFile: file("corrupt.json", "{ not json"),
      versionFile: file("v.json", JSON.stringify({ major: 1, minor: 0 })),
    });
    assert.match(info.version, /^1\.0\.0-dev/);
  });

  it("under tsx (this test run) reports a development build of the repository's version.json", () => {
    const info = getBuildInfo();
    assert.equal(info.application, "bwsb");
    assert.match(info.version, /^\d+\.\d+\.0-dev/);
    assert.equal(getBuildInfo(), info, "read once per process");
  });

  it("the development fallback never claims a release version", () => {
    const info = developmentBuildInfo({ versionFile: path.join(dir, "nope.json"), env: {} });
    assert.match(info.version, /-dev/);
  });
});

describe("describeBuildInfo", () => {
  it("formats the startup log line", () => {
    assert.equal(describeBuildInfo(RELEASE), "bwsb v1.0.15 (commit abc1234, built 2026-12-02T18:00:00Z)");
  });
});
