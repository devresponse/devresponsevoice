// fake engine: each connection gets 20 JSON events/s (transcript deltas)
const ev = JSON.stringify({ type: 'response.output_audio_transcript.delta', delta: 'hello there, how can I help you today', item_id: 'item_'+'x'.repeat(20) });
Bun.serve({ port: 47001, fetch(r, s) { if (s.upgrade(r)) return; return new Response('no'); },
  websocket: { open(ws) { (ws as any).t = setInterval(() => ws.send(ev), 50); }, close(ws) { clearInterval((ws as any).t); }, message() {} } });
