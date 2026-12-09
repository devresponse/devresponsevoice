// A test child that never answers, as a parse that hangs on a crafted file: only the parser's timer ends it.
const spin = { n: 0 };
for (;;) spin.n += 1;
