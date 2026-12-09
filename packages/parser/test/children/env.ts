// A test child that answers with its environment's names, so a test can check it holds only PATH.
process.stdin.resume();
process.stdin.on('end', () => {
  const pages = [{ n: 1, text: Object.keys(process.env).sort().join(','), source: 'text' }];
  process.stdout.write(`${JSON.stringify({ ok: true, pages, warnings: [] })}\n`, () => process.exit(0));
});
