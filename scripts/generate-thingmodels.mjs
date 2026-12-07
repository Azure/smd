#!/usr/bin/env node
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

async function findFiles(root, predicate) {
  const matches = [];

  async function visit(directory) {
    const entries = await fs.readdir(directory, { withFileTypes: true });
    entries.sort((left, right) => left.name.localeCompare(right.name));

    for (const entry of entries) {
      const absolutePath = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        await visit(absolutePath);
      } else if (entry.isFile() && predicate(entry.name)) {
        matches.push(absolutePath);
      }
    }
  }

  await visit(root);
  return matches;
}

async function resolveProject(exporterLocation) {
  const resolved = path.resolve(exporterLocation);
  const stats = await fs.stat(resolved);
  if (stats.isFile() && resolved.endsWith(".csproj")) {
    return resolved;
  }

  if (!stats.isDirectory()) {
    throw new Error(`Exporter location is not a directory or .csproj file: ${resolved}`);
  }

  const projects = (await fs.readdir(resolved))
    .filter((name) => name.endsWith(".csproj"))
    .sort();
  if (projects.length !== 1) {
    throw new Error(
      `Expected one .csproj in ${resolved}, found ${projects.length}: ${projects.join(", ")}`,
    );
  }

  return path.join(resolved, projects[0]);
}

function decodeXmlAttribute(value) {
  return value
    .replaceAll("&amp;", "&")
    .replaceAll("&quot;", '"')
    .replaceAll("&apos;", "'")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">");
}

function parseAttributes(value) {
  return Object.fromEntries(
    [...value.matchAll(/([A-Za-z][A-Za-z0-9:]*)=(["'])(.*?)\2/g)]
      .map((match) => [match[1], decodeXmlAttribute(match[3])]),
  );
}

async function readNodeSetMetadata(filePath) {
  const xml = await fs.readFile(filePath, "utf8");
  const modelMatch = xml.match(/<Model\b((?:"[^"]*"|'[^']*'|[^>])*)>/);
  const namespaceUris = [
    "http://opcfoundation.org/UA/",
    ...[...xml.matchAll(/<Uri>([^<]*)<\/Uri>/g)]
      .map((match) => decodeXmlAttribute(match[1])),
  ];
  return {
    filePath,
    xml,
    namespaceUris,
    model: modelMatch ? parseAttributes(modelMatch[1]) : undefined,
    required: [...xml.matchAll(/<RequiredModel\b((?:"[^"]*"|'[^']*'|[^>])*)\/?>/g)]
      .map((match) => parseAttributes(match[1])),
  };
}

function canonicalNodeId(nodeId, namespaceUris) {
  const match = nodeId.match(/^ns=(\d+);(.+)$/);
  if (!match) {
    return nodeId;
  }
  const namespaceUri = namespaceUris[Number(match[1])];
  return namespaceUri ? `nsu=${namespaceUri};${match[2]}` : nodeId;
}

function safeNameSegment(value) {
  const normalized = value.replaceAll(/[^A-Za-z0-9_]+/g, "_");
  return /^[A-Za-z_]/.test(normalized) ? normalized : `A_${normalized}`;
}

function namespaceName(namespaceUri) {
  try {
    const url = new URL(namespaceUri);
    if (url.protocol === "http:" || url.protocol === "https:") {
      return [
        ...url.hostname.toLowerCase().split(".").reverse(),
        ...url.pathname.split("/").filter(Boolean),
      ].map(safeNameSegment).join(".");
    }
  } catch {
    // Non-URL namespace URIs use a stable generated publisher prefix.
  }
  return `opcua.generated.N_${crypto.createHash("sha256")
    .update(namespaceUri)
    .digest("hex")
    .slice(0, 12)}`;
}

async function loadExistingNames(modelOutputPath) {
  const names = new Map();
  for (const filePath of await findFiles(
    modelOutputPath,
    (name) => name.endsWith(".json"),
  ).catch((error) => error.code === "ENOENT" ? [] : Promise.reject(error))) {
    try {
      const document = JSON.parse(await fs.readFile(filePath, "utf8"));
      if (
        typeof document["uav:id"] === "string" &&
        typeof document.id === "string" &&
        document.id.startsWith("urn:")
      ) {
        names.set(
          document["uav:id"],
          document.id.slice(4).split(".").map(safeNameSegment).join("."),
        );
      }
    } catch {
      // Invalid existing models cannot provide stable publisher names.
    }
  }
  return names;
}

export async function buildPublisherMetadata(metadata, modelOutputPath) {
  const existingNames = await loadExistingNames(modelOutputPath);
  const candidates = new Map(existingNames);
  for (const source of metadata) {
    for (const match of source.xml.matchAll(
      /<(?:UAObject|UAVariable|UAMethod|UAObjectType|UAVariableType|UADataType|UAReferenceType|UAView)\b((?:"[^"]*"|'[^']*'|[^>])*)>/g,
    )) {
      const attributes = parseAttributes(match[1]);
      if (!attributes.NodeId || !attributes.BrowseName) {
        continue;
      }
      const identity = canonicalNodeId(attributes.NodeId, source.namespaceUris);
      if (candidates.has(identity)) {
        continue;
      }
      const namespaceMatch = attributes.NodeId.match(/^ns=(\d+);/);
      const namespaceUri = source.namespaceUris[Number(namespaceMatch?.[1] ?? 0)];
      const browseName = attributes.BrowseName.replace(/^\d+:/, "");
      candidates.set(
        identity,
        `${namespaceName(namespaceUri)}.${safeNameSegment(browseName)}`,
      );
    }
  }

  const owners = new Map();
  const result = {};
  for (const [identity, candidate] of [...candidates].sort()) {
    let name = candidate;
    if (owners.has(name) && owners.get(name) !== identity) {
      name = `${candidate}.N_${crypto.createHash("sha256")
        .update(identity)
        .digest("hex")
        .slice(0, 12)}`;
    }
    owners.set(name, identity);
    result[identity] = { name };
  }
  return result;
}

function dependencyScore(required, candidate) {
  if (candidate.model?.ModelUri !== required.ModelUri) {
    return -1;
  }
  return Number(
    Boolean(required.Version) &&
    candidate.model.Version === required.Version,
  ) * 2 + Number(
    Boolean(required.PublicationDate) &&
    candidate.model.PublicationDate === required.PublicationDate,
  );
}

export function resolveNodeSetContext(target, allMetadata) {
  const resolved = new Map([[target.filePath, target]]);
  const pending = [target];
  while (pending.length > 0) {
    const current = pending.pop();
    for (const required of current.required) {
      const candidates = allMetadata
        .map((candidate) => ({
          candidate,
          score: dependencyScore(required, candidate),
        }))
        .filter((entry) => entry.score >= 0)
        .sort((left, right) =>
          right.score - left.score ||
          String(right.candidate.model.PublicationDate ?? "").localeCompare(
            String(left.candidate.model.PublicationDate ?? ""),
          ) ||
          String(right.candidate.model.Version ?? "").localeCompare(
            String(left.candidate.model.Version ?? ""),
          ) ||
          left.candidate.filePath.localeCompare(right.candidate.filePath),
        );
      if (candidates.length === 0) {
        continue;
      }
      const selected = candidates[0].candidate;
      if (!resolved.has(selected.filePath)) {
        resolved.set(selected.filePath, selected);
        pending.push(selected);
      }
    }
  }
  return [...resolved.values()];
}

export function buildDependencyContexts(metadata, inputPath) {
  return metadata.map((target) => ({
    target,
    sources: resolveNodeSetContext(target, metadata),
    relativeTargetPath: path.relative(inputPath, target.filePath),
  }));
}

export function buildCompatibleContextGroups(contexts) {
  const groups = [];
  for (const context of contexts) {
    let selected;
    for (const group of groups) {
      const compatible = context.sources.every((source) => {
        const modelUri = source.model?.ModelUri;
        return !modelUri ||
          !group.models.has(modelUri) ||
          group.models.get(modelUri) === source.filePath;
      });
      if (compatible) {
        selected = group;
        break;
      }
    }
    if (!selected) {
      selected = {
        contexts: [],
        models: new Map(),
        sources: new Map(),
      };
      groups.push(selected);
    }
    selected.contexts.push(context);
    for (const source of context.sources) {
      selected.sources.set(source.filePath, source);
      if (source.model?.ModelUri) {
        selected.models.set(source.model.ModelUri, source.filePath);
      }
    }
  }
  return groups.map((group) => ({
    contexts: group.contexts,
    sources: [...group.sources.values()],
  }));
}

export function buildExporterArguments(
  projectPath,
  inputPath,
  rawOutputPath,
  registryBaseUrl,
  { metadataPath, identifierSafeKeys = true, batchPlanPath, summaryWarnings = false } = {},
) {
  const argumentsList = [
    "run",
    "--project",
    projectPath,
    "--configuration",
    "Release",
    "-p:CustomTestTarget=net10.0",
    "--framework",
    "net10.0",
    "--no-build",
    "--",
    inputPath,
    rawOutputPath,
  ];
  if (registryBaseUrl) {
    argumentsList.push("--registry-base-url", registryBaseUrl);
  }
  if (metadataPath) {
    argumentsList.push("--metadata", metadataPath);
  }
  if (identifierSafeKeys) {
    argumentsList.push("--identifier-safe-keys");
  }
  if (batchPlanPath) {
    argumentsList.push("--batch-plan", batchPlanPath);
  }
  if (summaryWarnings) {
    argumentsList.push("--summary-warnings");
  }
  return argumentsList;
}

async function runProcess(command, argumentsList, allowFailure = false) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, argumentsList, { stdio: "inherit" });
    child.once("error", reject);
    child.once("exit", (code, signal) => {
      if (signal) {
        reject(new Error(`${command} terminated by signal ${signal}.`));
      } else if (code !== 0 && !allowFailure) {
        reject(new Error(`${command} failed with exit code ${code}.`));
      } else {
        resolve(code);
      }
    });
  });
}

async function buildExporter(projectPath) {
  await runProcess("dotnet", [
    "build",
    projectPath,
    "--configuration",
    "Release",
    "-p:CustomTestTarget=net10.0",
    "--nologo",
  ]);
}

async function runExporterForNodeSet(
  projectPath,
  nodeSetPath,
  rawOutputPath,
  registryBaseUrl,
  exportOptions,
) {
  const argumentsList = buildExporterArguments(
    projectPath,
    nodeSetPath,
    rawOutputPath,
    registryBaseUrl,
    exportOptions,
  );
  return runProcess("dotnet", argumentsList, true);
}

function isThingModel(document) {
  const types = Array.isArray(document?.["@type"])
    ? document["@type"]
    : [document?.["@type"]];
  return types.includes("tm:ThingModel");
}

function pathTokens(value) {
  return new Set(
    value
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((token) => token.length > 1 && token !== "opc" && token !== "ua"),
  );
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function legacyPrefix(oldTitle, generatedTitle) {
  if (oldTitle === generatedTitle) {
    return oldTitle;
  }
  const match = oldTitle.match(
    new RegExp(`^(.*)_${escapeRegExp(generatedTitle)}(?:_\\d+)?$`),
  );
  return match?.[1];
}

async function loadExistingModels(modelOutputPath) {
  try {
    const files = await findFiles(modelOutputPath, (name) => name.endsWith(".json"));
    const models = [];
    for (const filePath of files) {
      try {
        const document = JSON.parse(await fs.readFile(filePath, "utf8"));
        if (isThingModel(document) && typeof document.title === "string") {
          models.push({
            fileName: path.basename(filePath),
            title: document.title,
          });
        }
      } catch {
        // Existing invalid JSON is handled by validation; it cannot help name generated models.
      }
    }
    return models;
  } catch (error) {
    if (error.code === "ENOENT") {
      return [];
    }
    throw error;
  }
}

export function selectLegacyFileName(
  title,
  sourcePath,
  existingModels,
  usedFileNames = new Set(),
) {
  const candidates = existingModels
    .map((model) => ({
      ...model,
      prefix: legacyPrefix(model.title, title),
    }))
    .filter((model) => !usedFileNames.has(model.fileName) && model.prefix !== undefined)
    .map((model) => {
      const source = pathTokens(sourcePath);
      const overlap = [...pathTokens(model.prefix)]
        .filter((token) => source.has(token)).length;
      return {
        ...model,
        score: model.title === title ? 1000 : 100 + overlap,
      };
    })
    .sort((left, right) =>
      right.score - left.score || left.fileName.localeCompare(right.fileName),
    );

  if (candidates.length === 0) {
    return undefined;
  }
  if (
    candidates.length === 1 ||
    candidates[0].score > candidates[1].score ||
    candidates[0].prefix === candidates[1].prefix
  ) {
    return candidates[0].fileName;
  }
  return undefined;
}

function fallbackFileName(title, rawOutputPath, filePath) {
  const relativePath = path.relative(rawOutputPath, filePath);
  const directories = path.dirname(relativePath).split(path.sep);
  const nodeSetIndex = directories.findIndex((segment) =>
    segment.toLowerCase().endsWith("nodeset2.xml"),
  );
  const namespaceParts = (nodeSetIndex >= 0
    ? directories.slice(0, nodeSetIndex)
    : directories.slice(0, -1))
    .map((segment) => segment.replaceAll(/[^A-Za-z0-9]+/g, "_"))
    .filter(Boolean);
  const safeTitle = title.replaceAll(/[^A-Za-z0-9_]+/g, "_");
  return `${namespaceParts.length > 0 ? `${namespaceParts.join("_")}_` : ""}${safeTitle}.TM.json`;
}

async function collectThingModels(rawOutputPath, modelOutputPath, existingOutputPath) {
  const outputFiles = await findFiles(rawOutputPath, () => true);
  const existingModels = await loadExistingModels(existingOutputPath);
  const models = [];
  const fileNames = new Map();
  const usedFileNames = new Set();

  for (const filePath of outputFiles) {
    let document;
    try {
      document = JSON.parse(await fs.readFile(filePath, "utf8"));
    } catch (error) {
      throw new Error(`Exporter produced invalid JSON at ${filePath}: ${error.message}`);
    }

    if (!isThingModel(document)) {
      continue;
    }

    if (typeof document.title !== "string" || document.title.length === 0) {
      throw new Error(`ThingModel has no title: ${filePath}`);
    }
    const relativePath = path.relative(rawOutputPath, filePath);
    let fileName =
      selectLegacyFileName(
        document.title,
        relativePath,
        existingModels,
        usedFileNames,
      ) ?? fallbackFileName(document.title, rawOutputPath, filePath);
    const existing = fileNames.get(fileName);
    if (existing) {
      const [oldContent, newContent] = await Promise.all([
        fs.readFile(existing),
        fs.readFile(filePath),
      ]);
      if (!oldContent.equals(newContent)) {
        const extension = path.extname(fileName);
        const stem = fileName.slice(0, -extension.length);
        const suffix = Buffer.from(relativePath)
          .toString("base64url")
          .slice(0, 10);
        fileName = `${stem}-${suffix}${extension}`;
      }
      if (oldContent.equals(newContent)) {
        continue;
      }
    }

    fileNames.set(fileName, filePath);
    usedFileNames.add(fileName);
    models.push({ fileName, filePath });
  }

  if (models.length === 0) {
    throw new Error(`Exporter completed but produced no ThingModels under ${rawOutputPath}.`);
  }

  models.sort((left, right) => left.fileName.localeCompare(right.fileName));
  await fs.mkdir(modelOutputPath, { recursive: true });
  for (const model of models) {
    await fs.copyFile(model.filePath, path.join(modelOutputPath, model.fileName));
  }

  return models.length;
}

async function replaceDirectory(stagedPath, outputPath) {
  const backupPath = `${outputPath}.previous-${process.pid}`;
  let movedExisting = false;

  try {
    await fs.rename(outputPath, backupPath);
    movedExisting = true;
  } catch (error) {
    if (error.code !== "ENOENT") {
      throw error;
    }
  }

  try {
    await fs.rename(stagedPath, outputPath);
  } catch (error) {
    if (movedExisting) {
      await fs.rename(backupPath, outputPath);
    }
    throw error;
  }

  if (movedExisting) {
    await fs.rm(backupPath, { recursive: true, force: true });
  }
}

export function parseArguments(argv) {
  if (argv.includes("--help") || argv.includes("-h")) {
    return { help: true };
  }

  const positional = [];
  const seenOptions = new Set();
  let registryBaseUrl;
  let metadataPath;
  let identifierSafeKeys = true;
  let summaryWarnings = false;
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (
      argument === "--registry-base-url" ||
      argument === "--metadata" ||
      argument === "--identifier-safe-keys" ||
      argument === "--summary-warnings"
    ) {
      if (seenOptions.has(argument)) {
        throw new Error(`${argument} must not be repeated.`);
      }
      seenOptions.add(argument);
      if (argument === "--identifier-safe-keys") {
        identifierSafeKeys = true;
        continue;
      }
      if (argument === "--summary-warnings") {
        summaryWarnings = true;
        continue;
      }
      const value = argv[index + 1];
      if (!value || value.startsWith("--")) {
        throw new Error(
          `${argument} requires ${argument === "--metadata" ? "a file path" : "a URL"}.`,
        );
      }
      if (argument === "--metadata") {
        metadataPath = path.resolve(value);
      } else {
        registryBaseUrl = value;
      }
      index += 1;
    } else if (argument.startsWith("--")) {
      throw new Error(`Unknown option: ${argument}`);
    } else {
      positional.push(argument);
    }
  }

  if (positional.length < 2 || positional.length > 3) {
    throw new Error(
      "Usage: generate-thingmodels.mjs <exporter-location> <nodeset-input> " +
      "[output-folder] [--registry-base-url <url>] " +
      "[--metadata <file>] [--identifier-safe-keys] [--summary-warnings]",
    );
  }

  return {
    exporterLocation: positional[0],
    inputPath: path.resolve(positional[1]),
    outputPath: path.resolve(positional[2] ?? "./output"),
    registryBaseUrl,
    metadataPath,
    identifierSafeKeys,
    summaryWarnings,
  };
}

export async function generateThingModels({
  exporterLocation,
  inputPath,
  outputPath,
  registryBaseUrl,
  metadataPath,
  identifierSafeKeys = true,
  summaryWarnings = false,
}) {
  const projectPath = await resolveProject(exporterLocation);
  const exportOptions = {
    metadataPath: metadataPath ? path.resolve(metadataPath) : undefined,
    identifierSafeKeys,
    summaryWarnings,
  };
  if (exportOptions.metadataPath) {
    await fs.access(exportOptions.metadataPath);
  }
  const nodeSets = await findFiles(
    inputPath,
    (name) => name.toLowerCase().endsWith("nodeset2.xml"),
  );
  if (nodeSets.length === 0) {
    throw new Error(`No *NodeSet2.xml files found under ${inputPath}.`);
  }

  const temporaryRoot = await fs.mkdtemp(path.join(os.tmpdir(), "thingmodel-export-"));
  const rawOutputPath = path.join(temporaryRoot, "raw");
  const automaticMetadataPath = path.join(temporaryRoot, "publisher-metadata.json");
  const stagedPath = path.join(path.dirname(outputPath), `.${path.basename(outputPath)}.staged-${process.pid}`);

  await fs.rm(stagedPath, { recursive: true, force: true });
  try {
    await buildExporter(projectPath);
    const metadata = await Promise.all(nodeSets.map(readNodeSetMetadata));
    if (!exportOptions.metadataPath) {
      await fs.writeFile(
        automaticMetadataPath,
        JSON.stringify(await buildPublisherMetadata(metadata, outputPath)),
      );
      exportOptions.metadataPath = automaticMetadataPath;
    }
    const contexts = buildDependencyContexts(metadata, inputPath);
    const groups = buildCompatibleContextGroups(contexts);
    const batchPlanPath = path.join(temporaryRoot, "batch-plan.json");
    await fs.writeFile(batchPlanPath, JSON.stringify({
      groups: groups.map((group) => ({
        sources: group.sources.map((source) => path.relative(inputPath, source.filePath)),
        targets: group.contexts.map((context) => context.relativeTargetPath),
      })),
    }));
    console.error(
      `Export ${nodeSets.length} targets in ${groups.length} version contexts; ` +
      "convert shared dependencies once.",
    );
    const exitCode = await runExporterForNodeSet(
      projectPath,
      inputPath,
      rawOutputPath,
      registryBaseUrl,
      { ...exportOptions, batchPlanPath },
    );
    if (exitCode !== 0) {
      throw new Error(`Exporter batch failed with exit code ${exitCode}.`);
    }
    for (const context of contexts) {
      try {
        await fs.access(path.join(rawOutputPath, context.relativeTargetPath));
      } catch {
        throw new Error(
          `Exporter produced no target output for ${context.relativeTargetPath}.`,
        );
      }
    }
    const modelCount = await collectThingModels(
      rawOutputPath,
      stagedPath,
      outputPath,
    );
    await replaceDirectory(stagedPath, outputPath);
    return {
      exporterProject: projectPath,
      inputPath,
      outputPath,
      nodeSetCount: nodeSets.length,
      modelCount,
      registryBaseUrl: registryBaseUrl ?? null,
      metadataPath: exportOptions.metadataPath ?? null,
      identifierSafeKeys,
      summaryWarnings,
      contexts: contexts.length,
      groups: groups.length,
    };
  } finally {
    await fs.rm(stagedPath, { recursive: true, force: true });
    await fs.rm(temporaryRoot, { recursive: true, force: true });
  }
}

async function main() {
  const options = parseArguments(process.argv.slice(2));
  if (options.help) {
    console.log(
      "Usage: node scripts/generate-thingmodels.mjs <exporter-location> " +
      "<nodeset-input> [output-folder] [--registry-base-url <url>] " +
      "[--metadata <file>] [--identifier-safe-keys] [--summary-warnings]",
    );
    console.log("The output folder defaults to ./output and is replaced only after a successful export.");
    return;
  }

  const summary = await generateThingModels(options);
  console.log(JSON.stringify(summary, null, 2));
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
