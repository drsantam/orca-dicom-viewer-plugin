# DICOM Metadata (Orca plugin)

A custom editor that reads the DICOM metadata of `.dcm` / `.dicom` files and shows it in a
read-only table: patient, study and series fields up top, then every tag (hex tag, name, VR,
value, length) with a filter box and a "Copy JSON" button.

Open a `.dcm` file in Orca's files pane and its metadata view appears in the editor tab
(Orca's plugin system does not support adding items to the files-pane right-click menu —
custom editors are the supported way to change how a file type opens; the editor is the
default view, and the plain "Source" view is still available from the tab toggle).

## How it works

- `orca-plugin.json` — manifest: one `customEditors` entry, `contentKind: "bytes"` (Orca hands
  the editor the file's raw bytes), `frame: "isolated"` (desktop app only).
- `editor/dicom.ts` — dependency-free DICOM parser: explicit/implicit VR little endian,
  explicit big endian, sequences expanded fully (items and nested content, no
  truncation of values). Tag names, expected VRs and retired flags come from the
  standard data dictionary shipped as `editor/dictionary.json` (~5,200 tags,
  including retired ones); unknown/private tags are still parsed and shown by hex
  tag. Handles a handful of real-world non-conformances: in the file meta, long-
  VR values stored with a 2-byte length or with a stray 2-byte field before the
  4-byte length (auto-detected by checking that the value end still aligns with
  the next element, and for the group length by checking the declared meta end);
  and main datasets declared implicit VR but stored with 4-byte value lengths.
- `editor/main.ts` — the view: summary card, filterable tree table (sequences
  expandable/collapsible, retired tags marked, long values expand on click) and
  Copy JSON.
- `editor/dicom.test.ts` — parser tests, run by `orca plugin test`.

## Develop

```sh
orca plugin validate .            # manifest + files, offline
orca plugin test .                # parser unit tests in Node
orca plugin check .               # static checks of the editor
npx -y -p typescript tsc -p .     # typecheck (Orca transpiles without checking)
orca plugin dev watch .           # load into Orca, stream logs, reload on save (Ctrl-C unloads)
orca plugin open local.dicom-metadata-plugin --editor path/to/file.dcm
```

Loading needs approval once (`sandboxed-ui`: "an editor reads every file it opens");
`orca plugin dev load .` prints the exact command with `--approve <fingerprint>`.

## Note on the test dataset

The `1.2.826.0.1.3680043…/` folder in here is a real (anonymized) CT/RTDOSE study used to
validate the parser. It is 307 MB — plugins are limited to 50 MiB / 2000 files, so **move it
out of the plugin folder before installing or publishing the plugin**.
