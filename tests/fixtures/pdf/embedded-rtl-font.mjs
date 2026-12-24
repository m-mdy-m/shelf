import { readFile } from "node:fs/promises";

function requireTable(font, tag) {
  const numTables = font.readUInt16BE(4);
  for (let index = 0; index < numTables; index += 1) {
    const record = 12 + index * 16;
    const name = font.toString("ascii", record, record + 4);
    if (name !== tag) continue;
    const offset = font.readUInt32BE(record + 8);
    const length = font.readUInt32BE(record + 12);
    if (offset + length > font.length) throw new Error("Invalid " + tag + " table bounds.");
    return { offset, length };
  }
  throw new Error("The TTF file does not contain a " + tag + " table.");
}

function glyphFromCmap(font, cmapOffset, codePoint) {
  const tableCount = font.readUInt16BE(cmapOffset + 2);
  const subtables = [];
  for (let index = 0; index < tableCount; index += 1) {
    const record = cmapOffset + 4 + index * 8;
    const offset = cmapOffset + font.readUInt32BE(record + 4);
    const format = font.readUInt16BE(offset);
    subtables.push({ offset, format });
  }

  const format12 = subtables.find((entry) => entry.format === 12);
  if (format12 !== undefined) {
    const groups = font.readUInt32BE(format12.offset + 12);
    let low = 0;
    let high = groups - 1;
    while (low <= high) {
      const middle = (low + high) >>> 1;
      const group = format12.offset + 16 + middle * 12;
      const start = font.readUInt32BE(group);
      const end = font.readUInt32BE(group + 4);
      if (codePoint < start) high = middle - 1;
      else if (codePoint > end) low = middle + 1;
      else return font.readUInt32BE(group + 8) + codePoint - start;
    }
  }

  if (codePoint <= 0xffff) {
    const format4 = subtables.find((entry) => entry.format === 4);
    if (format4 !== undefined) {
      const offset = format4.offset;
      const segmentCount = font.readUInt16BE(offset + 6) / 2;
      const endCodeStart = offset + 14;
      const startCodeStart = endCodeStart + segmentCount * 2 + 2;
      const deltaStart = startCodeStart + segmentCount * 2;
      const rangeOffsetStart = deltaStart + segmentCount * 2;
      for (let index = 0; index < segmentCount; index += 1) {
        const endCode = font.readUInt16BE(endCodeStart + index * 2);
        const startCode = font.readUInt16BE(startCodeStart + index * 2);
        if (codePoint < startCode || codePoint > endCode) continue;
        const delta = font.readInt16BE(deltaStart + index * 2);
        const rangeOffset = font.readUInt16BE(rangeOffsetStart + index * 2);
        if (rangeOffset === 0) return (codePoint + delta) & 0xffff;
        const glyphOffset = rangeOffsetStart + index * 2 + rangeOffset + (codePoint - startCode) * 2;
        const glyph = font.readUInt16BE(glyphOffset);
        return glyph === 0 ? 0 : (glyph + delta) & 0xffff;
      }
    }
  }
  return 0;
}

function readFontMetrics(font) {
  const head = requireTable(font, "head").offset;
  const hhea = requireTable(font, "hhea").offset;
  const maxp = requireTable(font, "maxp").offset;
  const hmtx = requireTable(font, "hmtx").offset;
  const unitsPerEm = font.readUInt16BE(head + 18);
  const numGlyphs = font.readUInt16BE(maxp + 4);
  const numHMetrics = font.readUInt16BE(hhea + 34);
  const lastAdvance = font.readUInt16BE(hmtx + (numHMetrics - 1) * 4);
  const scale = 1000 / unitsPerEm;
  const glyphWidth = (glyphId) => {
    if (glyphId < 0 || glyphId >= numGlyphs) throw new Error("Invalid glyph id in embedded font.");
    const advance = glyphId < numHMetrics
      ? font.readUInt16BE(hmtx + glyphId * 4)
      : lastAdvance;
    return Math.max(0, Math.round(advance * scale));
  };
  const bbox = [
    font.readInt16BE(head + 36),
    font.readInt16BE(head + 38),
    font.readInt16BE(head + 40),
    font.readInt16BE(head + 42),
  ].map((value) => Math.round(value * scale));
  const ascent = Math.round(font.readInt16BE(hhea + 4) * scale);
  const descent = Math.round(font.readInt16BE(hhea + 6) * scale);
  return { glyphWidth, bbox, ascent, descent };
}

function utf16Hex(codePoint) {
  if (codePoint <= 0xffff) return codePoint.toString(16).padStart(4, "0").toUpperCase();
  const adjusted = codePoint - 0x10000;
  const high = 0xd800 + (adjusted >>> 10);
  const low = 0xdc00 + (adjusted & 0x3ff);
  return high.toString(16).padStart(4, "0").toUpperCase() +
    low.toString(16).padStart(4, "0").toUpperCase();
}

function makeStream(dictionary, bytes) {
  return Buffer.concat([
    Buffer.from("<< " + dictionary + " /Length " + String(bytes.length) + " >>\nstream\n", "ascii"),
    bytes,
    Buffer.from("\nendstream", "ascii"),
  ]);
}

function buildPdf(objects) {
  const parts = [Buffer.from("%PDF-1.7\n% Shelf embedded Arabic/Persian fixture\n", "ascii")];
  const offsets = [0];
  let length = parts[0].length;
  for (let id = 1; id < objects.length; id += 1) {
    const object = objects[id];
    offsets[id] = length;
    const wrapped = Buffer.concat([
      Buffer.from(String(id) + " 0 obj\n", "ascii"),
      object,
      Buffer.from("\nendobj\n", "ascii"),
    ]);
    parts.push(wrapped);
    length += wrapped.length;
  }
  const xrefOffset = length;
  const xref = ["xref", "0 " + String(objects.length), "0000000000 65535 f "];
  for (let id = 1; id < objects.length; id += 1) {
    xref.push(String(offsets[id]).padStart(10, "0") + " 00000 n ");
  }
  parts.push(Buffer.from(
    xref.join("\n") + "\ntrailer\n<< /Size " + String(objects.length) +
    " /Root 1 0 R >>\nstartxref\n" + String(xrefOffset) + "\n%%EOF\n",
    "ascii",
  ));
  return Buffer.concat(parts);
}

function buildEmbeddedRtlPdf(fontBytes) {
  const font = Buffer.from(fontBytes);
  const cmap = requireTable(font, "cmap");
  const { glyphWidth, bbox, ascent, descent } = readFontMetrics(font);
  const lines = [
    { text: "متن فارسی برای آزمون", direction: "rtl" },
    { text: "هذا نص عربي لاختبار القراءة", direction: "rtl" },
    { text: "Shelf PDF-123", direction: "ltr" },
  ];
  const codePoints = [...new Set(lines.map((line) => line.text).join("").split("").map((character) => character.codePointAt(0)))];
  const cidByCodePoint = new Map();
  const glyphByCid = [0];
  const widthByCid = [0];
  for (const codePoint of codePoints) {
    const glyphId = glyphFromCmap(font, cmap.offset, codePoint);
    if (glyphId === 0) {
      throw new Error("The selected embedded font is missing U+" + codePoint.toString(16).toUpperCase());
    }
    const cid = glyphByCid.length;
    cidByCodePoint.set(codePoint, cid);
    glyphByCid.push(glyphId);
    widthByCid.push(glyphWidth(glyphId));
  }

  const cidMap = Buffer.alloc(glyphByCid.length * 2);
  for (let cid = 1; cid < glyphByCid.length; cid += 1) cidMap.writeUInt16BE(glyphByCid[cid], cid * 2);

  const cmapLines = [
    "/CIDInit /ProcSet findresource begin",
    "12 dict begin",
    "begincmap",
    "/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def",
    "/CMapName /Adobe-Identity-UCS def",
    "/CMapType 2 def",
    "1 begincodespacerange",
    "<0000> <FFFF>",
    "endcodespacerange",
    String(codePoints.length) + " beginbfchar",
    ...codePoints.map((codePoint) =>
      "<" + cidByCodePoint.get(codePoint).toString(16).padStart(4, "0").toUpperCase() +
      "> <" + utf16Hex(codePoint) + ">"),
    "endbfchar",
    "endcmap",
    "CMapName currentdict /CMap defineresource pop",
    "end",
    "end",
  ];
  const unicodeMap = Buffer.from(cmapLines.join("\n"), "ascii");
  const widths = widthByCid.slice(1).map((width, index) =>
    String(index + 1) + " [" + String(width) + "]").join(" ");
  const content = Buffer.from(lines.map((line, index) => {
    // PDF content streams store right-to-left glyphs in visual drawing order.
    const visualText = line.direction === "rtl" ? [...line.text].reverse().join("") : line.text;
    const codes = [...visualText].map((character) => {
      const cid = cidByCodePoint.get(character.codePointAt(0));
      if (cid === undefined) throw new Error("Missing CID for a fixture character.");
      return cid.toString(16).padStart(4, "0").toUpperCase();
    }).join("");
    return "BT /F1 14 Tf 48 " + String(780 - index * 36) + " Td <" + codes + "> Tj ET";
  }).join("\n"), "ascii");

  const objects = new Array(11);
  objects[1] = Buffer.from("<< /Type /Catalog /Pages 2 0 R >>", "ascii");
  objects[2] = Buffer.from("<< /Type /Pages /Kids [3 0 R] /Count 1 >>", "ascii");
  objects[3] = Buffer.from(
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] " +
    "/Resources << /Font << /F1 4 0 R >> >> /Contents 10 0 R >>",
    "ascii",
  );
  objects[4] = Buffer.from(
    "<< /Type /Font /Subtype /Type0 /BaseFont /DejaVuSans " +
    "/Encoding /Identity-H /DescendantFonts [5 0 R] /ToUnicode 8 0 R >>",
    "ascii",
  );
  objects[5] = Buffer.from(
    "<< /Type /Font /Subtype /CIDFontType2 /BaseFont /DejaVuSans " +
    "/CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> " +
    "/FontDescriptor 6 0 R /DW 600 /W [" + widths + "] /CIDToGIDMap 9 0 R >>",
    "ascii",
  );
  objects[6] = Buffer.from(
    "<< /Type /FontDescriptor /FontName /DejaVuSans /Flags 32 " +
    "/FontBBox [" + bbox.join(" ") + "] /ItalicAngle 0 " +
    "/Ascent " + ascent + " /Descent " + descent + " /CapHeight " + ascent +
    " /StemV 80 /FontFile2 7 0 R >>",
    "ascii",
  );
  objects[7] = makeStream("/Length1 " + String(font.length), font);
  objects[8] = makeStream("", unicodeMap);
  objects[9] = makeStream("", cidMap);
  objects[10] = makeStream("", content);
  return new Uint8Array(buildPdf(objects));
}

export async function createEmbeddedRtlPdfFixture(fontPath) {
  return buildEmbeddedRtlPdf(await readFile(fontPath));
}

export async function findDejaVuSansFont() {
  const candidates = [
    process.env.SHELF_TEST_ARABIC_FONT,
    "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
    "/usr/share/fonts/truetype/dejavu/DejaVuSansCondensed.ttf",
  ].filter(Boolean);
  for (const candidate of candidates) {
    try {
      await readFile(candidate);
      return candidate;
    } catch {
      /* continue */
    }
  }
  return null;
}
