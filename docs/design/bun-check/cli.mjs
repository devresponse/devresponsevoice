import WebSocket from 'ws';
const N = +process.argv[2]; let msgs = 0, open = 0;
const t0 = process.cpuUsage();
for (let i = 0; i < N; i++) { const w = new WebSocket('ws://127.0.0.1:47001', { headers: { Authorization: 'Bearer x' } }); w.on('open', () => open++); w.on('message', d => { const e = JSON.parse(d.toString()); if (e.type) msgs++; }); }
setTimeout(() => { const c = process.cpuUsage(t0); const rt = globalThis.Bun ? 'bun' : 'node';
  console.log(`${rt} N=${N} open=${open} msgs/s=${Math.round(msgs/20)} rssMB=${Math.round(process.memoryUsage().rss/1048576)} cpu%=${Math.round((c.user+c.system)/1e6/20*100)}`); process.exit(0); }, 20000);
