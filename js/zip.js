// Minimal pure-JS STORE-mode ZIP encoder. window.ZIP.make(files) -> Blob
// files: [{ name: string, content: string|Uint8Array }]
(function () {
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    crcTable[n] = c >>> 0;
  }
  function crc32(bytes) {
    let c = 0xFFFFFFFF;
    for (let i = 0; i < bytes.length; i++) c = crcTable[(c ^ bytes[i]) & 0xFF] ^ (c >>> 8);
    return (c ^ 0xFFFFFFFF) >>> 0;
  }

  function make(files) {
    const te = new TextEncoder();
    const entries = files.map(f => {
      const data = typeof f.content === "string" ? te.encode(f.content) : f.content;
      const nameBytes = te.encode(f.name);
      return { name: f.name, nameBytes, data, crc: crc32(data) };
    });
    const parts = [];
    let localOffset = 0;
    for (const e of entries) {
      const h = new ArrayBuffer(30);
      const v = new DataView(h);
      v.setUint32(0, 0x04034b50, true);
      v.setUint16(4, 20, true);
      v.setUint16(6, 0, true);
      v.setUint16(8, 0, true); // store
      v.setUint16(10, 0, true);
      v.setUint16(12, 0, true);
      v.setUint32(14, e.crc, true);
      v.setUint32(18, e.data.length, true);
      v.setUint32(22, e.data.length, true);
      v.setUint16(26, e.nameBytes.length, true);
      v.setUint16(28, 0, true);
      e.localOffset = localOffset;
      parts.push(new Uint8Array(h), e.nameBytes, e.data);
      localOffset += 30 + e.nameBytes.length + e.data.length;
    }
    let cdSize = 0;
    const cdStart = localOffset;
    for (const e of entries) {
      const h = new ArrayBuffer(46);
      const v = new DataView(h);
      v.setUint32(0, 0x02014b50, true);
      v.setUint16(4, 20, true);
      v.setUint16(6, 20, true);
      v.setUint16(8, 0, true);
      v.setUint16(10, 0, true);
      v.setUint16(12, 0, true);
      v.setUint16(14, 0, true);
      v.setUint32(16, e.crc, true);
      v.setUint32(20, e.data.length, true);
      v.setUint32(24, e.data.length, true);
      v.setUint16(28, e.nameBytes.length, true);
      v.setUint16(30, 0, true);
      v.setUint16(32, 0, true);
      v.setUint16(34, 0, true);
      v.setUint16(36, 0, true);
      v.setUint32(38, 0, true);
      v.setUint32(42, e.localOffset, true);
      parts.push(new Uint8Array(h), e.nameBytes);
      cdSize += 46 + e.nameBytes.length;
    }
    const eocd = new ArrayBuffer(22);
    const v = new DataView(eocd);
    v.setUint32(0, 0x06054b50, true);
    v.setUint16(4, 0, true);
    v.setUint16(6, 0, true);
    v.setUint16(8, entries.length, true);
    v.setUint16(10, entries.length, true);
    v.setUint32(12, cdSize, true);
    v.setUint32(16, cdStart, true);
    v.setUint16(20, 0, true);
    parts.push(new Uint8Array(eocd));
    return new Blob(parts, { type: "application/zip" });
  }

  window.ZIP = { make };
})();
