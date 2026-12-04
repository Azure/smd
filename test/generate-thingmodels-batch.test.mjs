import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execute = promisify(execFile);
const runner = fileURLToPath(new URL("../scripts/generate-thingmodels.mjs", import.meta.url));

test("exports shared dependencies once across incompatible version groups", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "thingmodel-batch-test-"));
  try {
    const input = path.join(root, "input");
    const exporter = path.join(root, "exporter");
    const bin = path.join(root, "bin");
    const log = path.join(root, "converted.jsonl");
    await Promise.all([input, exporter, bin].map((directory) =>
      fs.mkdir(directory, { recursive: true })));
    await fs.writeFile(path.join(exporter, "Exporter.csproj"), "<Project />");
    const sources = [
      ["Schema", "https://core.test/", "1", ""],
      ["SharedV1", "https://shared.test/", "1",
        '<RequiredModel ModelUri="https://core.test/" Version="1" />'],
      ["SharedV2", "https://shared.test/", "2",
        '<RequiredModel ModelUri="https://core.test/" Version="1" />'],
      ["First", "https://first.test/", "1",
        '<RequiredModel ModelUri="https://shared.test/" Version="1" />'],
      ["Second", "https://second.test/", "1",
        '<RequiredModel ModelUri="https://shared.test/" Version="2" />'],
    ];
    for (const [name, uri, version, required] of sources) {
      await fs.writeFile(path.join(input, `${name}.NodeSet2.xml`),
        `<UANodeSet><Models><Model ModelUri="${uri}" Version="${version}">` +
        `${required}</Model></Models></UANodeSet>`);
    }
    await fs.writeFile(path.join(bin, "dotnet"), `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
if (args[0] === "build") process.exit(0);
const options = args.slice(args.indexOf("--") + 1);
const [input, output] = options;
const planIndex = options.indexOf("--batch-plan");
function find(directory) {
  return fs.readdirSync(directory).flatMap(name => {
    const full = path.join(directory, name);
    return fs.statSync(full).isDirectory() ? find(full) : [path.relative(input, full)];
  });
}
const files = planIndex < 0 ? find(input) :
  JSON.parse(fs.readFileSync(options[planIndex + 1], "utf8"))
    .groups.flatMap(group => group.targets);
for (const relative of files) {
  fs.appendFileSync(process.env.EXPORT_TEST_LOG, JSON.stringify(path.basename(relative)) + "\\n");
  const target = path.join(output, relative);
  fs.mkdirSync(target, { recursive: true });
  fs.writeFileSync(path.join(target, "model.TM.json"), JSON.stringify({
    "@type": "tm:ThingModel",
    title: path.basename(relative, ".NodeSet2.xml"),
  }));
}
if (process.env.EXPORT_TEST_FAILURE) process.exit(1);
`, { mode: 0o755 });

    await execute(process.execPath, [runner, exporter, input, path.join(root, "models")], {
      env: {
        ...process.env,
        PATH: `${bin}${path.delimiter}${process.env.PATH}`,
        EXPORT_TEST_LOG: log,
      },
    });

    const converted = (await fs.readFile(log, "utf8")).trim().split("\n").map(JSON.parse);
    assert.equal(converted.filter((name) => name === "Schema.NodeSet2.xml").length, 1);
    assert.equal(converted.length, sources.length);
    assert.equal(new Set(converted).size, sources.length);
    assert.equal((await fs.readdir(path.join(root, "models"))).length, sources.length);
    const marker = path.join(root, "models", "keep.txt");
    await fs.writeFile(marker, "preserve existing output");
    await assert.rejects(execute(process.execPath, [runner, exporter, input, path.join(root, "models")], {
      env: {
        ...process.env,
        PATH: `${bin}${path.delimiter}${process.env.PATH}`,
        EXPORT_TEST_LOG: log,
        EXPORT_TEST_FAILURE: "1",
      },
    }));
    assert.equal(await fs.readFile(marker, "utf8"), "preserve existing output");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
