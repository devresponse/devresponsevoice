// A test child that keeps taking memory, as a decompression bomb does: only the parser's watchdog ends it.
const kept: Uint8Array[] = [];
setInterval(() => {
  kept.push(new Uint8Array(8_000_000).fill(1));
}, 2);
