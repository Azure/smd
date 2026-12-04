## Trademarks

This project may contain trademarks or logos for projects, products, or services. Authorized use of Microsoft
trademarks or logos is subject to and must follow
[Microsoft's Trademark & Brand Guidelines](https://www.microsoft.com/legal/intellectualproperty/trademarks/usage/general).
Use of Microsoft trademarks or logos in modified versions of this project must not cause confusion or imply Microsoft sponsorship.
Any use of third-party trademarks or logos are subject to those third-party's policies.

## Thing Model validation

Files in `models/` contain W3C Web of Things Thing Models. Each file must
contain exactly one top-level Thing Model object. Top-level arrays are invalid.
Every model is validated against the official WoT Thing Description 1.1 Thing
Model JSON Schema from the maintained
[W3C WoT resources repository](https://github.com/w3c/wot-resources/tree/main/td/v1.1).
The validator uses the same Ajv configuration as the W3C schema tests.
Exporter-generated models add the OPC UA WoT Binding JSON-LD context. During
W3C schema validation, that context is projected to the standard TD 1.1 core
context; the generated files themselves are not rewritten.

Run the validation locally with:

```sh
npm ci
npm test
```

Pull requests that change models or validation files run the same command in
GitHub Actions.

## Generate ThingModels

The generator wrapper accepts the exporter project or its containing folder,
the NodeSet input folder, and an optional output folder. The output defaults to
`./output`. It runs the exporter into a temporary directory, keeps only
`tm:ThingModel` documents, rejects conflicting file names, and replaces the
output only after a successful export.

```sh
npm run generate:models -- \
  /path/to/UA-.NETStandard/tools/Opc.Ua.Wot.Exporter \
  /path/to/UA-Nodeset \
  ./models \
  --registry-base-url https://azureiotoperations.com/
```

The wrapper builds and runs the exporter with the `net10.0` profile and
enables identifier-safe interaction keys by default.
To use publisher metadata, add:

```sh
--metadata /path/to/publisher.json
```

Metadata is optional. Its path is resolved from the current folder and passed
to the exporter. Without it, the wrapper derives deterministic publisher names
from the NodeSets and reuses stable names from the existing output models. An
explicit `--identifier-safe-keys` option is still accepted.
The metadata JSON object uses portable native NodeIds as keys. Entries can
provide `name`, `isStandalone`, `eventContractType`, or paired `unitCodeSystem`
and `unitCode` values. For example:

```json
{
  "nsu=urn:plant:pump;i=1001": {
    "name": "com.example.plant.PumpType",
    "isStandalone": true
  }
}
```

The exporter requires explicit name mappings for invalid or ambiguous
reverse-DNS names. Supply mappings for affected declarations and DataTypes
in the target and its dependencies. Identifier-safe keys do not replace these
name mappings. Interaction keys prefer native SymbolicNames and otherwise use
sanitized BrowseNames. Native BrowseNames and DisplayNames remain in
`uav:browseName` and `title`, respectively.

The wrapper finds every `*NodeSet2.xml` below the input folder and groups
targets whose dependency versions can coexist. It sends these group assignments
to one exporter invocation. Each NodeSet has one
target group and is converted and checked for source preservation once.
Other groups reuse its validated documents when they resolve model links.
Incompatible versions remain in separate resolution contexts. The exporter
stages JSON in temporary files instead of keeping all generated documents in
memory or converting the sources again. Export or collection errors leave
the existing output folder unchanged.

Add `--summary-warnings` to reduce console output. This option prints warning
counts and representative locations. Errors remain in full. Without it, the
exporter prints all warnings.
