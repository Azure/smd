import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";

import {
  buildExporterArguments,
  buildCompatibleContextGroups,
  buildDependencyContexts,
  buildPublisherMetadata,
  parseArguments,
  resolveNodeSetContext,
  selectLegacyFileName,
} from "../scripts/generate-thingmodels.mjs";

test("parses the registry base URL after positional arguments", () => {
  const options = parseArguments([
    "/exporter",
    "/nodesets",
    "/models",
    "--registry-base-url",
    "https://azureiotoperations.com/",
  ]);

  assert.equal(options.exporterLocation, "/exporter");
  assert.equal(options.inputPath, path.resolve("/nodesets"));
  assert.equal(options.outputPath, path.resolve("/models"));
  assert.equal(
    options.registryBaseUrl,
    "https://azureiotoperations.com/",
  );
});

test("passes the registry base URL to the exporter CLI", () => {
  assert.deepEqual(
    buildExporterArguments(
      "/exporter/Opc.Ua.Wot.Exporter.csproj",
      "/nodesets",
      "/raw",
      "https://azureiotoperations.com/",
    ).slice(-4),
    [
      "/raw",
      "--registry-base-url",
      "https://azureiotoperations.com/",
      "--identifier-safe-keys",
    ],
  );
});

test("plans one version-specific dependency context per source", () => {
  const metadata = [
    { filePath: "/nodesets/v1.xml", model: { ModelUri: "urn:dependency", Version: "1" }, required: [] },
    { filePath: "/nodesets/v2.xml", model: { ModelUri: "urn:dependency", Version: "2" }, required: [] },
    {
      filePath: "/nodesets/first.xml",
      model: { ModelUri: "urn:first" },
      required: [{ ModelUri: "urn:dependency", Version: "1" }],
    },
    {
      filePath: "/nodesets/second.xml",
      model: { ModelUri: "urn:second" },
      required: [{ ModelUri: "urn:dependency", Version: "2" }],
    },
  ];
  assert.deepEqual(
    buildDependencyContexts(metadata, "/nodesets").map((context) => ({
      target: context.relativeTargetPath,
      sources: context.sources.map((source) => path.basename(source.filePath)),
    })),
    [
      { target: "v1.xml", sources: ["v1.xml"] },
      { target: "v2.xml", sources: ["v2.xml"] },
      { target: "first.xml", sources: ["first.xml", "v1.xml"] },
      { target: "second.xml", sources: ["second.xml", "v2.xml"] },
    ],
  );
});

test("builds deterministic metadata while retaining stable model names", async () => {
  const metadata = [
    {
      xml: `
        <UANodeSet>
          <NamespaceUris><Uri>urn:test:model</Uri></NamespaceUris>
          <UAObjectType NodeId="ns=1;i=1" BrowseName="1:Pump-Type" />
          <UAVariable NodeId="ns=1;i=2" BrowseName="1:Status Value" />
          <UAVariable NodeId='ns=1;i=3' BrowseName='1:ActualTemperature_&lt;No.>' />
        </UANodeSet>`,
      namespaceUris: ["http://opcfoundation.org/UA/", "urn:test:model"],
    },
  ];

  assert.deepEqual(await buildPublisherMetadata(metadata, "/missing-models"), {
    "nsu=urn:test:model;i=1": {
      name: "opcua.generated.N_5703c89f0be2.Pump_Type",
    },
    "nsu=urn:test:model;i=2": {
      name: "opcua.generated.N_5703c89f0be2.Status_Value",
    },
    "nsu=urn:test:model;i=3": {
      name: "opcua.generated.N_5703c89f0be2.ActualTemperature__No_",
    },
  });

  test("groups dependency closures only when model versions can coexist", () => {
    const v1 = { filePath: "/models/shared-v1.xml", model: { ModelUri: "urn:shared", Version: "1" } };
    const v2 = { filePath: "/models/shared-v2.xml", model: { ModelUri: "urn:shared", Version: "2" } };
    const first = { target: { filePath: "/models/first.xml" }, sources: [v1] };
    const second = { target: { filePath: "/models/second.xml" }, sources: [v1] };
    const third = { target: { filePath: "/models/third.xml" }, sources: [v2] };

    const groups = buildCompatibleContextGroups([first, second, third]);

    assert.equal(groups.length, 2);
    assert.deepEqual(groups.map((group) => group.contexts.length), [2, 1]);
    assert.deepEqual(groups.map((group) => group.sources.length), [1, 1]);
  });
});

test("parses publisher metadata and identifier-safe keys around positional arguments", () => {
  const options = parseArguments([
    "--identifier-safe-keys",
    "/exporter",
    "--metadata",
    "./publisher.json",
    "/nodesets",
    "/models",
  ]);

  assert.equal(options.metadataPath, path.resolve("./publisher.json"));
  assert.equal(options.identifierSafeKeys, true);
  assert.equal(options.inputPath, path.resolve("/nodesets"));
  assert.equal(options.outputPath, path.resolve("/models"));
});

test("enables identifier-safe naming by default and keeps publisher metadata opt-in", () => {
  const options = parseArguments(["/exporter", "/nodesets"]);
  const args = buildExporterArguments("/exporter/project.csproj", "/nodesets", "/raw");

  assert.equal(options.metadataPath, undefined);
  assert.equal(options.identifierSafeKeys, true);
  assert.equal(args.includes("--metadata"), false);
  assert.equal(args.includes("--identifier-safe-keys"), true);
  assert.equal(args.includes("--summary-warnings"), false);
});

test("passes batch plans and opt-in warning summaries to the exporter", () => {
  const options = parseArguments(["/exporter", "/nodesets", "--summary-warnings"]);
  const args = buildExporterArguments("/exporter/project.csproj", "/nodesets", "/raw", undefined, {
    batchPlanPath: "/batch.json",
    summaryWarnings: options.summaryWarnings,
  });

  assert.equal(options.summaryWarnings, true);
  assert.deepEqual(args.slice(-3), ["--batch-plan", "/batch.json", "--summary-warnings"]);
});

test("passes publisher options after the dotnet argument separator", () => {
  for (const input of ["/nodesets", "/nodesets/Pump.NodeSet2.xml"]) {
    const args = buildExporterArguments(
      "/exporter/project.csproj",
      input,
      "/raw",
      "https://registry.example.com",
      { metadataPath: "/publisher.json", identifierSafeKeys: true },
    );

    assert.deepEqual(args.slice(args.indexOf("--") + 1), [
      input,
      "/raw",
      "--registry-base-url",
      "https://registry.example.com",
      "--metadata",
      "/publisher.json",
      "--identifier-safe-keys",
    ]);
    assert.ok(args.indexOf("-p:CustomTestTarget=net10.0") < args.indexOf("--"));
    assert.deepEqual(args.slice(args.indexOf("--framework"), args.indexOf("--framework") + 2),
      ["--framework", "net10.0"]);
  }
});

test("rejects missing values, duplicate publisher options, and unknown options", () => {
  for (const args of [
    ["--metadata"],
    ["--metadata", "--identifier-safe-keys"],
    ["--metadata", "one.json", "--metadata", "two.json"],
    ["--identifier-safe-keys", "--identifier-safe-keys"],
    ["--summary-warnings", "--summary-warnings"],
    ["--registry-base-url", "--metadata", "publisher.json"],
    ["--unknown"],
  ]) {
    assert.throws(() => parseArguments(["/exporter", "/nodesets", ...args]));
  }
});

test("resolves exact transitive NodeSet dependencies", () => {
  const core = {
    filePath: "/core.xml",
    model: { ModelUri: "urn:core", Version: "1.0" },
    required: [],
  };
  const dependency = {
    filePath: "/dependency.xml",
    model: { ModelUri: "urn:dependency", Version: "2.0" },
    required: [{ ModelUri: "urn:core", Version: "1.0" }],
  };
  const otherVersion = {
    filePath: "/dependency-old.xml",
    model: { ModelUri: "urn:dependency", Version: "1.0" },
    required: [],
  };
  const target = {
    filePath: "/target.xml",
    model: { ModelUri: "urn:target", Version: "1.0" },
    required: [{ ModelUri: "urn:dependency", Version: "2.0" }],
  };

  assert.deepEqual(
    resolveNodeSetContext(
      target,
      [target, otherVersion, dependency, core],
    ).map((item) => item.filePath),
    ["/target.xml", "/dependency.xml", "/core.xml"],
  );
});

test("uses the newest available dependency when the requested release is absent", () => {
  const target = {
    filePath: "/target.xml",
    model: { ModelUri: "urn:target" },
    required: [{ ModelUri: "urn:dependency", Version: "1.0" }],
  };
  const older = {
    filePath: "/older.xml",
    model: {
      ModelUri: "urn:dependency",
      Version: "1.1",
      PublicationDate: "2025-01-01T00:00:00Z",
    },
    required: [],
  };
  const newer = {
    filePath: "/newer.xml",
    model: {
      ModelUri: "urn:dependency",
      Version: "1.2",
      PublicationDate: "2026-01-01T00:00:00Z",
    },
    required: [],
  };

  assert.deepEqual(
    resolveNodeSetContext(target, [target, older, newer])
      .map((item) => item.filePath),
    ["/target.xml", "/newer.xml"],
  );
});

test("reuses legacy file names for generated namespace-suffixed titles", () => {
  const fileName = selectLegacyFileName(
    "IBaseFlowType",
    "Machinery/Energy/Opc.Ua.Machinery.Energy.NodeSet2.xml/model.TM.json-ibaseflowtype",
    [
      {
        fileName: "Machinery_Energy_IBaseFlowType.TM.json",
        title: "Machinery_Energy_IBaseFlowType",
      },
      {
        fileName: "Other_IBaseFlowType.TM.json",
        title: "Other_IBaseFlowType",
      },
    ],
  );

  assert.equal(fileName, "Machinery_Energy_IBaseFlowType.TM.json");
});

test("allocates separate legacy names for duplicate generated titles", () => {
  const existingModels = [
    {
      fileName: "AML_AutomationMLBaseInterface.TM.json",
      title: "AML_AutomationMLBaseInterface",
    },
    {
      fileName: "AMLLibs_AutomationMLBaseInterface.TM.json",
      title: "AMLLibs_AutomationMLBaseInterface",
    },
  ];
  const used = new Set();
  const first = selectLegacyFileName(
    "AutomationMLBaseInterface",
    "AML/Opc.Ua.AMLBaseTypes.NodeSet2.xml/model.TM.json-automationmlbaseinterface",
    existingModels,
    used,
  );
  used.add(first);
  const second = selectLegacyFileName(
    "AutomationMLBaseInterface",
    "AML/Opc.Ua.AMLLibraries.NodeSet2.xml/model.TM.json-automationmlbaseinterface",
    existingModels,
    used,
  );

  assert.notEqual(first, second);
  assert.deepEqual(
    [first, second].sort(),
    [
      "AMLLibs_AutomationMLBaseInterface.TM.json",
      "AML_AutomationMLBaseInterface.TM.json",
    ].sort(),
  );
});

test("reuses numbered legacy names for repeated generated titles", () => {
  const existingModels = [
    {
      fileName: "AMLLibs_Communication_1.TM.json",
      title: "AMLLibs_Communication_1",
    },
    {
      fileName: "AMLLibs_Communication_2.TM.json",
      title: "AMLLibs_Communication_2",
    },
  ];
  const used = new Set();
  const first = selectLegacyFileName(
    "Communication",
    "AML/Opc.Ua.AMLLibraries.NodeSet2.xml/model.TM.json-communication",
    existingModels,
    used,
  );
  used.add(first);
  const second = selectLegacyFileName(
    "Communication",
    "AML/Opc.Ua.AMLLibraries.NodeSet2.xml/model.TM.json-communication-2",
    existingModels,
    used,
  );

  assert.deepEqual(
    [first, second].sort(),
    [
      "AMLLibs_Communication_1.TM.json",
      "AMLLibs_Communication_2.TM.json",
    ],
  );
});
