// Extracts the lending contract's ScSpecEntry list from a built WASM into the
// JSON fixture consumed by src/__tests__/contractAbi.test.ts.
//
// stellar-base 14 caps ScSpecUdtErrorEnumV0 cases at 50 while the lending
// contract defines more, so error-enum entries are skipped during extraction.
const fs = require('fs');
const path = require('path');
const { xdr, cereal, contract } = require('@stellar/stellar-sdk');

const wasmPath =
  process.argv[2] ||
  path.resolve(__dirname, '../../stellar-lend/target/wasm32v1-none/release/stellarlend_lending.wasm');
const outPath =
  process.argv[3] || path.resolve(__dirname, '../src/__tests__/fixtures/lending-spec.json');

const wasm = fs.readFileSync(wasmPath);
let offset = 8;
let payload;
while (offset < wasm.length) {
  const id = wasm[offset++];
  let size = 0;
  let shift = 0;
  let byte;
  do {
    byte = wasm[offset++];
    size |= (byte & 0x7f) << shift;
    shift += 7;
  } while (byte & 0x80);
  const sectionEnd = offset + size;
  if (id === 0) {
    let nameLen = 0;
    let nameShift = 0;
    let nameByte;
    do {
      nameByte = wasm[offset++];
      nameLen |= (nameByte & 0x7f) << nameShift;
      nameShift += 7;
    } while (nameByte & 0x80);
    const name = wasm.slice(offset, offset + nameLen).toString();
    if (name === 'contractspecv0') {
      payload = wasm.slice(offset + nameLen, sectionEnd);
    }
  }
  offset = sectionEnd;
}

if (!payload) {
  throw new Error(`No contractspecv0 section found in ${wasmPath}`);
}

const reader = new cereal.XdrReader(payload);
const entries = [];
const skipString = () => reader.advance((reader.readUInt32BE() + 3) & ~3);
while (!reader.eof) {
  const start = reader._index;
  const kind = xdr.ScSpecEntryKind.read(reader);
  if (kind.name === 'scSpecEntryUdtErrorEnumV0') {
    skipString(); // doc
    skipString(); // lib
    skipString(); // name
    const caseCount = reader.readUInt32BE();
    for (let i = 0; i < caseCount; i++) {
      skipString(); // case doc
      skipString(); // case name
      reader.readUInt32BE(); // case value
    }
    continue;
  }
  reader._index = start;
  entries.push(xdr.ScSpecEntry.read(reader));
}

// Validate that the SDK can load the extracted entries before writing.
const spec = new contract.Spec(entries);
fs.mkdirSync(path.dirname(outPath), { recursive: true });
fs.writeFileSync(outPath, JSON.stringify(entries.map((e) => e.toXDR('base64')), null, 2) + '\n');
console.log(`Wrote ${entries.length} spec entries (${spec.funcs().length} functions) to ${outPath}`);
