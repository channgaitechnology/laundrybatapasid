/* Test murni Node untuk netlify/functions/mcp.js (server MCP untuk AI agent).
 * Jalankan: node tests/test-mcp-function.mjs
 * fetch ke Supabase di-mock; yang diuji: validasi permintaan, autentikasi header,
 * batas ukuran, pemetaan alat -> RPC, dan pesan error yang boleh bocor. */
import assert from 'assert';

process.env.SUPABASE_URL = 'https://contoh.supabase.co';
process.env.SUPABASE_ANON_KEY = 'anon-test';
const { handler } = await import('../netlify/functions/mcp.js');

const KEY = 'dla_' + 'a1'.repeat(24);
const errors = [];
async function step(name, fn) {
  try { await fn(); console.log(`OK: ${name}`); }
  catch (e) { errors.push(name); console.log(`FAIL: ${name} -> ${e.message}`); }
}
const post = (body, auth = `Bearer ${KEY}`) => handler({
  httpMethod: 'POST', headers: auth ? { authorization: auth } : {},
  body: typeof body === 'string' ? body : JSON.stringify(body)
});
const rpc = (method, params, id = 1) => ({ jsonrpc: '2.0', id, method, params });
const parse = (r) => JSON.parse(r.body);

let calls = [];
function mockFetch(status, payload) {
  calls = [];
  globalThis.fetch = async (url, opts) => {
    calls.push({ url, opts });
    return { ok: status < 400, status, text: async () => typeof payload === 'string' ? payload : JSON.stringify(payload) };
  };
}

await step('menolak method selain POST', async () => {
  const r = await handler({ httpMethod: 'GET', headers: {} });
  assert.strictEqual(r.statusCode, 405);
});
await step('menolak body lebih dari 10 KB (413) sebelum diproses', async () => {
  const r = await post('x'.repeat(10 * 1024 + 1));
  assert.strictEqual(r.statusCode, 413);
});
await step('tanpa/salah format kunci -> 401, tidak menyentuh database', async () => {
  mockFetch(200, {});
  for (const h of [null, 'Bearer salah', `Basic ${KEY}`, `Bearer ${KEY}x`, 'Bearer dla_' + 'A1'.repeat(24)]) {
    const r = await post(rpc('tools/list'), h);
    assert.strictEqual(r.statusCode, 401, String(h));
  }
  assert.strictEqual(calls.length, 0);
});
await step('JSON rusak -> error JSON-RPC -32700', async () => {
  const r = await post('{bukan json');
  assert.strictEqual(parse(r).error.code, -32700);
});
await step('initialize & ping & notifications/initialized', async () => {
  assert.strictEqual(parse(await post(rpc('initialize', {}))).result.serverInfo.name, 'dokter-laundry');
  assert.deepStrictEqual(parse(await post(rpc('ping'))).result, {});
  assert.strictEqual((await post({ jsonrpc: '2.0', method: 'notifications/initialized' })).statusCode, 202);
});
await step('tools/list: 3 alat baca, tanpa bocoran field internal (rpc/args)', async () => {
  const tools = parse(await post(rpc('tools/list'))).result.tools;
  assert.deepStrictEqual(tools.map(t => t.name).sort(), ['cari_transaksi', 'cek_tagihan', 'rekap_harian']);
  for (const t of tools) { assert.ok(!('rpc' in t) && !('args' in t)); assert.ok(t.inputSchema); }
});
await step('cek_tagihan -> RPC agent_cek_tagihan memakai kunci anon + p_key', async () => {
  mockFetch(200, { jumlah_nota: 2 });
  const r = parse(await post(rpc('tools/call', { name: 'cek_tagihan', arguments: {} })));
  assert.strictEqual(r.result.isError, false);
  assert.ok(calls[0].url.endsWith('/rest/v1/rpc/agent_cek_tagihan'));
  assert.strictEqual(calls[0].opts.headers.apikey, 'anon-test');
  assert.deepStrictEqual(JSON.parse(calls[0].opts.body), { p_key: KEY });
});
await step('rekap_harian: tanggal valid diteruskan, format salah ditolak tanpa panggil database', async () => {
  mockFetch(200, {});
  await post(rpc('tools/call', { name: 'rekap_harian', arguments: { tanggal: '2026-12-22' } }));
  assert.deepStrictEqual(JSON.parse(calls[0].opts.body), { p_key: KEY, p_tanggal: '2026-12-22' });
  mockFetch(200, {});
  for (const bad of ['22-12-2026', '2026-13-45x', 12345, "2026-12-22'; drop table"]) {
    const r = parse(await post(rpc('tools/call', { name: 'rekap_harian', arguments: { tanggal: bad } })));
    assert.strictEqual(r.result.isError, true, String(bad));
  }
  assert.strictEqual(calls.length, 0);
});
await step('cari_transaksi: validasi kata_kunci (wajib, maks 60) & batas (1-50)', async () => {
  mockFetch(200, []);
  for (const args of [{}, { kata_kunci: '   ' }, { kata_kunci: 'x'.repeat(61) }, { kata_kunci: 5 }, { kata_kunci: 'a', batas: 0 }, { kata_kunci: 'a', batas: 51 }, { kata_kunci: 'a', batas: 1.5 }]) {
    const r = parse(await post(rpc('tools/call', { name: 'cari_transaksi', arguments: args })));
    assert.strictEqual(r.result.isError, true, JSON.stringify(args));
  }
  assert.strictEqual(calls.length, 0);
  await post(rpc('tools/call', { name: 'cari_transaksi', arguments: { kata_kunci: 'Budi', batas: 5 } }));
  assert.deepStrictEqual(JSON.parse(calls[0].opts.body), { p_key: KEY, p_q: 'Budi', p_limit: 5 });
});
await step('pesan error dari exception database kita diteruskan; error DB lain disamarkan', async () => {
  mockFetch(400, { code: '28000', message: 'kunci tidak valid atau kedaluwarsa' });
  let r = parse(await post(rpc('tools/call', { name: 'cek_tagihan', arguments: {} })));
  assert.strictEqual(r.result.isError, true);
  assert.ok(r.result.content[0].text.includes('kedaluwarsa'));
  mockFetch(400, { code: '42703', message: 'column "rahasia" does not exist' });
  r = parse(await post(rpc('tools/call', { name: 'cek_tagihan', arguments: {} })));
  assert.ok(!r.result.content[0].text.includes('rahasia'));
  mockFetch(500, 'boom internal');
  r = parse(await post(rpc('tools/call', { name: 'cek_tagihan', arguments: {} })));
  assert.ok(!r.result.content[0].text.includes('boom'));
});
await step('alat tidak dikenal / metode tidak dikenal -> error JSON-RPC; alat tulis TIDAK ada', async () => {
  assert.strictEqual(parse(await post(rpc('tools/call', { name: 'hapus_transaksi', arguments: {} }))).error.code, -32602);
  assert.strictEqual(parse(await post(rpc('tools/call', { name: 'catat_transaksi', arguments: {} }))).error.code, -32602);
  assert.strictEqual(parse(await post(rpc('resources/list'))).error.code, -32601);
});
await step('tanpa env Supabase -> error konfigurasi, bukan crash', async () => {
  const s = process.env.SUPABASE_ANON_KEY; delete process.env.SUPABASE_ANON_KEY;
  try {
    const r = parse(await post(rpc('tools/call', { name: 'cek_tagihan', arguments: {} })));
    assert.strictEqual(r.error.code, -32603);
  } finally { process.env.SUPABASE_ANON_KEY = s; }
});

if (errors.length) { console.log(`\n${errors.length} GAGAL`); process.exit(1); }
console.log('\nSemua OK');
