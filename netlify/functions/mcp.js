/* Netlify Function: server MCP (Model Context Protocol) untuk AI agent.
 * Lihat docs/agent-mcp.md untuk model keamanan & SQL-nya.
 *
 * Stateless, JSON-RPC 2.0 lewat POST (Streamable HTTP versi sederhana, tanpa SSE).
 * Autentikasi: header "Authorization: Bearer dla_...". Fungsi ini TIDAK memegang
 * SERVICE_ROLE_KEY -- cuma memanggil RPC Supabase (agent_*) pakai kunci anon;
 * yang memeriksa kunci agent, langganan, rate-limit, dan batas data toko adalah
 * database sendiri.
 *
 * Env var: SUPABASE_URL, SUPABASE_ANON_KEY.
 */
const MAX_BODY_BYTES = 10 * 1024;
const PROTOCOL_VERSION = '2025-03-26';

const TOOLS = [
  {
    name: 'cek_tagihan',
    description: 'Daftar nota yang belum lunas (maks 50, tertua dulu) beserta total belum dibayar seluruh toko.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    rpc: 'agent_cek_tagihan',
    args: () => ({})
  },
  {
    name: 'rekap_harian',
    description: 'Rekap satu hari: jumlah nota baru, kas masuk dari nota lunas, DP nota belum lunas, dan pengeluaran. Tanggal format YYYY-MM-DD; kosong = hari ini.',
    inputSchema: {
      type: 'object',
      properties: { tanggal: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$', description: 'YYYY-MM-DD' } },
      additionalProperties: false
    },
    rpc: 'agent_rekap_harian',
    args: (a) => {
      if (a.tanggal == null || a.tanggal === '') return {};
      if (typeof a.tanggal !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(a.tanggal) || Number.isNaN(Date.parse(a.tanggal))) {
        throw new ToolInputError('tanggal harus berformat YYYY-MM-DD');
      }
      return { p_tanggal: a.tanggal };
    }
  },
  {
    name: 'cari_transaksi',
    description: 'Cari transaksi berdasarkan nama pelanggan atau kode nota (maks 50 hasil, terbaru dulu).',
    inputSchema: {
      type: 'object',
      properties: {
        kata_kunci: { type: 'string', minLength: 1, maxLength: 60 },
        batas: { type: 'integer', minimum: 1, maximum: 50, description: 'Jumlah hasil, default 20' }
      },
      required: ['kata_kunci'],
      additionalProperties: false
    },
    rpc: 'agent_cari_transaksi',
    args: (a) => {
      if (typeof a.kata_kunci !== 'string' || !a.kata_kunci.trim() || a.kata_kunci.length > 60) {
        throw new ToolInputError('kata_kunci wajib diisi, maksimal 60 karakter');
      }
      const out = { p_q: a.kata_kunci };
      if (a.batas != null) {
        if (!Number.isInteger(a.batas) || a.batas < 1 || a.batas > 50) throw new ToolInputError('batas harus bilangan bulat 1-50');
        out.p_limit = a.batas;
      }
      return out;
    }
  }
];

class ToolInputError extends Error {}

function json(statusCode, body, extraHeaders) {
  return { statusCode, headers: { 'Content-Type': 'application/json', ...(extraHeaders || {}) }, body: JSON.stringify(body) };
}
function rpcError(id, code, message) {
  return json(200, { jsonrpc: '2.0', id: id == null ? null : id, error: { code, message } });
}
function toolText(id, text, isError) {
  return json(200, { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text }], isError: !!isError } });
}

exports.handler = async (event) => {
  if (event.httpMethod !== 'POST') {
    return json(405, { error: 'Gunakan POST' }, { Allow: 'POST' });
  }
  const rawBody = event.isBase64Encoded ? Buffer.from(event.body || '', 'base64').toString('utf8') : (event.body || '');
  if (Buffer.byteLength(rawBody, 'utf8') > MAX_BODY_BYTES) {
    return json(413, { error: 'Permintaan terlalu besar' });
  }
  let msg;
  try { msg = JSON.parse(rawBody); } catch (e) { return rpcError(null, -32700, 'JSON tidak valid'); }
  if (!msg || Array.isArray(msg) || typeof msg !== 'object' || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
    return rpcError(msg && msg.id, -32600, 'Permintaan JSON-RPC tidak valid');
  }

  const headers = event.headers || {};
  const authHeader = headers.authorization || headers.Authorization || '';
  const m = /^Bearer\s+(dla_[0-9a-f]{48})$/.exec(authHeader.trim());
  if (!m) return json(401, { error: 'Kunci agent tidak ada atau salah format' }, { 'WWW-Authenticate': 'Bearer' });
  const key = m[1];

  const id = msg.id;
  switch (msg.method) {
    case 'initialize':
      return json(200, { jsonrpc: '2.0', id, result: {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: { name: 'dokter-laundry', version: '1.0.0' },
        instructions: 'Alat baca untuk toko laundry pemilik kunci. Data toko lain tidak bisa diakses.'
      } });
    case 'notifications/initialized':
      return { statusCode: 202, headers: {}, body: '' };
    case 'ping':
      return json(200, { jsonrpc: '2.0', id, result: {} });
    case 'tools/list':
      return json(200, { jsonrpc: '2.0', id, result: { tools: TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) } });
    case 'tools/call': {
      const params = msg.params || {};
      const tool = TOOLS.find(t => t.name === params.name);
      if (!tool) return rpcError(id, -32602, 'Alat tidak dikenal');
      const url = process.env.SUPABASE_URL, anon = process.env.SUPABASE_ANON_KEY;
      if (!url || !anon) return rpcError(id, -32603, 'Server belum dikonfigurasi');
      let args;
      try { args = tool.args(params.arguments || {}); }
      catch (e) {
        if (e instanceof ToolInputError) return toolText(id, e.message, true);
        throw e;
      }
      let res;
      try {
        res = await fetch(`${url.replace(/\/$/, '')}/rest/v1/rpc/${tool.rpc}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', apikey: anon, Authorization: `Bearer ${anon}` },
          body: JSON.stringify({ p_key: key, ...args })
        });
      } catch (e) {
        return rpcError(id, -32603, 'Gagal menghubungi database');
      }
      const text = await res.text();
      if (!res.ok) {
        let message = 'Permintaan ditolak';
        /* Hanya teruskan pesan dari exception buatan kita sendiri (errcode di bawah);
           error database lain (kolom hilang dsb.) tidak boleh bocor ke agent. */
        try {
          const j = JSON.parse(text);
          if (j && j.message && ['28000', '42501', '54000', '22023'].includes(j.code)) message = String(j.message).slice(0, 200);
        } catch (e) {}
        if (res.status >= 500) message = 'Kesalahan di database';
        return toolText(id, message, true);
      }
      return toolText(id, text.length > 60000 ? text.slice(0, 60000) : text, false);
    }
    default:
      return rpcError(id, -32601, 'Metode tidak dikenal');
  }
};
