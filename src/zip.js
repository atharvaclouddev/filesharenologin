// Streaming zero-dependency STORE (method 0) ZIP archive builder
// Uses ZIP Data Descriptor (flag bit 3) + UTF-8 (flag bit 11) so entries stream
// chunk-by-chunk without buffering whole files in Worker RAM.

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function updateCrc32(crc, chunk) {
  let c = crc ^ 0xffffffff;
  for (let i = 0; i < chunk.length; i++) {
    c = CRC_TABLE[(c ^ chunk[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function getDosDateTime(date = new Date()) {
  const year = Math.max(1980, date.getUTCFullYear());
  const dosTime =
    ((date.getUTCHours() & 0x1f) << 11) |
    ((date.getUTCMinutes() & 0x3f) << 5) |
    ((date.getUTCSeconds() >> 1) & 0x1f);
  const dosDate =
    (((year - 1980) & 0x7f) << 9) |
    (((date.getUTCMonth() + 1) & 0x0f) << 5) |
    (date.getUTCDate() & 0x1f);
  return { dosTime, dosDate };
}

/**
 * entries: Array<{ name: string, openStream: () => Promise<ReadableStream<Uint8Array> | null> }>
 */
export function createZipStream(entries) {
  const encoder = new TextEncoder();
  const { dosTime, dosDate } = getDosDateTime();

  return new ReadableStream({
    async start(controller) {
      const centralRecords = [];
      let offset = 0;

      try {
        for (const entry of entries) {
          const stream = await entry.openStream();
          if (!stream) continue;

          const nameBytes = encoder.encode(entry.name);
          const localOffset = offset;

          // Local file header (30 bytes + filename)
          const lfh = new Uint8Array(30 + nameBytes.length);
          const lv = new DataView(lfh.buffer);
          lv.setUint32(0, 0x04034b50, true); // Local file header signature
          lv.setUint16(4, 20, true); // Version needed (2.0)
          lv.setUint16(6, 0x0808, true); // Bit 3 (data descriptor) + Bit 11 (UTF-8)
          lv.setUint16(8, 0, true); // Compression: 0 = STORE
          lv.setUint16(10, dosTime, true);
          lv.setUint16(12, dosDate, true);
          lv.setUint32(14, 0, true); // CRC-32 (deferred to data descriptor)
          lv.setUint32(18, 0, true); // Compressed size
          lv.setUint32(22, 0, true); // Uncompressed size
          lv.setUint16(26, nameBytes.length, true);
          lv.setUint16(28, 0, true); // Extra field length
          lfh.set(nameBytes, 30);

          controller.enqueue(lfh);
          offset += lfh.length;

          // Stream entry payload while updating CRC-32 & byte length
          let crc = 0;
          let size = 0;
          const reader = stream.getReader();
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (value && value.length > 0) {
              crc = updateCrc32(crc, value);
              size += value.length;
              controller.enqueue(value);
              offset += value.length;
            }
          }

          // 16-byte Data descriptor
          const dd = new Uint8Array(16);
          const dv = new DataView(dd.buffer);
          dv.setUint32(0, 0x08074b50, true);
          dv.setUint32(4, crc >>> 0, true);
          dv.setUint32(8, size >>> 0, true);
          dv.setUint32(12, size >>> 0, true);

          controller.enqueue(dd);
          offset += dd.length;

          centralRecords.push({
            nameBytes,
            crc: crc >>> 0,
            size: size >>> 0,
            localOffset,
          });
        }

        // Write Central Directory headers
        const cdStart = offset;
        let cdSize = 0;

        for (const rec of centralRecords) {
          const cdh = new Uint8Array(46 + rec.nameBytes.length);
          const cv = new DataView(cdh.buffer);
          cv.setUint32(0, 0x02014b50, true); // Central directory signature
          cv.setUint16(4, 20, true); // Version made by
          cv.setUint16(6, 20, true); // Version needed
          cv.setUint16(8, 0x0808, true); // Flags (data descriptor + UTF-8)
          cv.setUint16(10, 0, true); // Compression: STORE
          cv.setUint16(12, dosTime, true);
          cv.setUint16(14, dosDate, true);
          cv.setUint32(16, rec.crc, true);
          cv.setUint32(20, rec.size, true);
          cv.setUint32(24, rec.size, true);
          cv.setUint16(28, rec.nameBytes.length, true);
          cv.setUint16(30, 0, true); // Extra length
          cv.setUint16(32, 0, true); // Comment length
          cv.setUint16(34, 0, true); // Disk start
          cv.setUint16(36, 0, true); // Internal attrs
          cv.setUint32(38, 0, true); // External attrs
          cv.setUint32(42, rec.localOffset >>> 0, true);
          cdh.set(rec.nameBytes, 46);

          controller.enqueue(cdh);
          cdSize += cdh.length;
        }

        // End of Central Directory (22 bytes)
        const eocd = new Uint8Array(22);
        const ev = new DataView(eocd.buffer);
        ev.setUint32(0, 0x06054b50, true);
        ev.setUint16(4, 0, true);
        ev.setUint16(6, 0, true);
        ev.setUint16(8, centralRecords.length, true);
        ev.setUint16(10, centralRecords.length, true);
        ev.setUint32(12, cdSize >>> 0, true);
        ev.setUint32(16, cdStart >>> 0, true);
        ev.setUint16(20, 0, true);

        controller.enqueue(eocd);
        controller.close();
      } catch (err) {
        controller.error(err);
      }
    },
  });
}
