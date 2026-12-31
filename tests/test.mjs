import { chromium } from 'playwright';

const errors = [];
// PW_CHROMIUM_PATH hanya perlu di-set di sandbox tertentu yang tidak menyediakan
// Chromium bawaan Playwright di lokasi default (lihat tests/README.md). Di mesin
// biasa (sudah `npx playwright install chromium`), biarkan kosong.
const launchOpts = process.env.PW_CHROMIUM_PATH ? { executablePath: process.env.PW_CHROMIUM_PATH } : {};
const browser = await chromium.launch(launchOpts);
const page = await browser.newPage();
await page.route(/^https:\/\/(fonts\.googleapis\.com|cdn\.jsdelivr\.net)\//, r => r.fulfill({ status: 200, contentType: 'text/plain', body: '' }));
page.on('pageerror', e => errors.push('PAGEERROR: ' + e.message));
page.on('console', msg => { if (msg.type() === 'error') errors.push('CONSOLE: ' + msg.text()); });

// The real @supabase/supabase-js CDN script can't load in this sandbox (network blocked),
// so `const sb = supabase.createClient(...)` at the top of index.html would throw and leave
// the lexical `sb` binding permanently in the TDZ. Stub `window.supabase` BEFORE the page's
// own script runs, so that assignment succeeds and `sb` becomes a real (fake) client object
// whose methods we can still override per-test from inside page.evaluate.
await page.addInitScript(() => {
  function fakeQuery(data) {
    const q = {
      select: () => q, eq: () => q, in: () => q, order: () => q, limit: () => q, range: () => q,
      update: () => q, insert: () => q, delete: () => q, gte: () => q, lt: () => q,
      single: () => Promise.resolve({ data: Array.isArray(data) ? data[0] : data, error: null }),
      maybeSingle: () => Promise.resolve({ data: Array.isArray(data) ? data[0] : data, error: null }),
      then: (resolve) => resolve({ data, error: null }),
    };
    return q;
  }
  window.supabase = {
    createClient: () => ({
      auth: {
        // Fires the caller's callback with a fake "already logged in" session via a
        // microtask -- this mimics real supabase-js's _emitInitialSession() timing,
        // which can resolve BETWEEN two <script src="js/*.js"> tags finishing/starting
        // (classic scripts only block each other, they don't wait out queued microtasks
        // from the previous one). This is exactly the shape of a real regression that
        // shipped once: the auth listener called resolveRoleAndInit() (defined in a
        // LATER-loaded module) and threw "ReferenceError: resolveRoleAndInit is not
        // defined" in production, silently forcing every user to log in again on every
        // visit. Exercising the real callback here on every test run is the cheapest
        // possible regression guard for that whole class of "works in one script,
        // breaks once split across <script src> tags" bug.
        onAuthStateChange: (cb) => {
          // Both the js/00-globals.js listener AND the final <script> listener (see
          // index.html) call this -- track every one of them so a later test step can
          // simulate a real PASSWORD_RECOVERY event firing to ALL subscribers at once,
          // the way supabase-js actually broadcasts it.
          (window.__authListeners = window.__authListeners || []).push(cb);
          Promise.resolve().then(() => cb('SIGNED_IN', { user: { id: 'init-load-test-user', email: 'init-load@test.com' } }));
          return { data: { subscription: { unsubscribe(){} } } };
        },
        signInWithPassword: async () => ({ data:null, error:{message:'stubbed'} }),
        signUp: async () => ({ data:null, error:{message:'stubbed'} }),
        signOut: async () => ({ error:null }),
        resetPasswordForEmail: async () => ({ error:null }),
        updateUser: async () => ({ error:null }),
        getSession: async () => ({ data:{ session:null }, error:null }),
      },
      from: () => fakeQuery([]),
    }),
  };
});

await page.goto('http://127.0.0.1:8931/index.html', { waitUntil: 'networkidle' });
await page.waitForTimeout(300); // let the fake-session microtask above (and whatever it triggers) settle

console.log('--- initial load errors ---');
console.log(errors.length ? errors.join('\n') : '(none)');

// Known-benign noise from this sandbox's blocked network (CDN fetches for the real
// supabase-js/jspdf/html2canvas/Google Fonts scripts, and the manifest icon files) --
// anything else here is a REAL bug (like the resolveRoleAndInit ReferenceError above)
// and must fail the run, not just get printed.
const BENIGN_INITIAL_LOAD_ERROR = /ERR_CONNECTION_RESET|bad HTTP response code \(404\)|status of 404|favicon|icon-(192|512)\.png/i;
const unexpectedInitialErrors = errors.filter(e => !BENIGN_INITIAL_LOAD_ERROR.test(e));
if (unexpectedInitialErrors.length) {
  console.log('--- UNEXPECTED initial load errors (failing) ---');
  console.log(unexpectedInitialErrors.join('\n'));
  await browser.close();
  process.exit(1);
}

// Now stub environment and exercise the tempo feature functions directly,
// bypassing real Supabase network calls.
const result = await page.evaluate(async () => {
  const out = { steps: [], errors: [] };
  async function step(name, fn) {
    try { await fn(); out.steps.push(`OK: ${name}`); }
    catch (e) { out.errors.push(`FAIL: ${name} -> ${e.message}\n${e.stack}`); }
  }

  // Fake chainable supabase query builder that resolves to given data.
  function fakeQuery(data) {
    const q = {
      select: () => q, eq: () => q, in: () => q, order: () => q, limit: () => q, range: () => q,
      update: () => q, insert: () => q, delete: () => q, gte: () => q, lt: () => q,
      single: () => Promise.resolve({ data: Array.isArray(data) ? data[0] : data, error: null }),
      maybeSingle: () => Promise.resolve({ data: Array.isArray(data) ? data[0] : data, error: null }),
      then: (resolve) => resolve({ data, error: null }),
    };
    return q;
  }
  // `sb` itself is `const` (declared in index.html), but the client object it points to
  // (created from our addInitScript stub) is a plain mutable object, so overriding its
  // `.from` method here works fine without touching the `sb` binding itself.
  //
  // refreshSubsDetail()/openSubsDetail() always REFETCH `subscription_usage` from the DB
  // and overwrite `currentUsageList` with the result — so a test that calls either of those
  // (directly or via markSubsLunas) must drive `fakeUsageRows` (DB-shaped), not just set
  // `currentUsageList` (app-shaped) and expect it to survive.
  let fakeTxCounter = 0;
  let fakeUsageRows = [];
  function toDbRow(u) {
    return { id:u.id, subscription_id: currentSubscriptionId, tanggal:u.tanggal, berat_kg:u.berat||0,
      catatan:u.catatan||'', type:u.type, layanan_nama:u.layananNama||'', qty:u.qty||0,
      satuan:u.satuan||'', harga:u.harga||0, subtotal:u.subtotal||0 };
  }
  function fakeUsageQuery() {
    // Real supabase-js builds the request lazily across chained calls (.delete().eq('id',x),
    // or .insert(row).select().single()) and only executes on await/.single() — so this mock
    // tracks mode + filters and only mutates fakeUsageRows once the chain is actually run,
    // instead of acting immediately inside delete()/insert() (which would run before .eq()
    // even attaches its filter).
    let mode = 'select', eqFilters = {}, insertRow = null;
    const makeId = () => 'fake-usage-' + Math.random().toString(36).slice(2);
    const q = {
      select: () => q,
      eq: (col, val) => { eqFilters[col] = val; return q; },
      in: () => q, order: () => q, range: () => q, update: () => q,
      insert: (row) => { mode = 'insert'; insertRow = row; return q; },
      delete: () => { mode = 'delete'; return q; },
      single: () => {
        if (mode === 'insert' && insertRow) {
          const withId = { id: insertRow.id || makeId(), ...insertRow };
          fakeUsageRows.push(withId);
          insertRow = null;
          return Promise.resolve({ data: withId, error: null });
        }
        return Promise.resolve({ data: fakeUsageRows[0], error: null });
      },
      then: (resolve) => {
        if (mode === 'delete') {
          if (eqFilters.id !== undefined) fakeUsageRows = fakeUsageRows.filter(r => r.id !== eqFilters.id);
          else if (eqFilters.subscription_id !== undefined) fakeUsageRows = fakeUsageRows.filter(r => r.subscription_id !== eqFilters.subscription_id);
          else fakeUsageRows = [];
          return resolve({ data: null, error: null });
        }
        if (mode === 'insert' && insertRow) {
          const withId = { id: insertRow.id || makeId(), ...insertRow };
          fakeUsageRows.push(withId);
          insertRow = null;
          return resolve({ data: [withId], error: null });
        }
        return resolve({ data: fakeUsageRows, error: null });
      },
    };
    return q;
  }
  let lastSettingsUpsert = null;
  function fakeSettingsQuery() {
    const q = {
      select: () => q, eq: () => q, in: () => q, order: () => q, delete: () => q, insert: () => q, update: () => q,
      upsert: (row) => { lastSettingsUpsert = { ...(lastSettingsUpsert||{}), ...row }; return q; },
      single: () => Promise.resolve({ data: lastSettingsUpsert, error: null }),
      maybeSingle: () => Promise.resolve({ data: lastSettingsUpsert, error: null }),
      then: (resolve) => resolve({ data: lastSettingsUpsert ? [lastSettingsUpsert] : [], error: null }),
    };
    return q;
  }
  let fakeReferralCode = null; // satu baris registration_codes (referral ATAU admin, tergantung test) yang dikembalikan select()/dibuat insert()
  let lastRegCodeUpdate = null; // payload update() terakhir (buat cek kode admin ditandai 'terpakai')
  function fakeRegistrationCodesQuery() {
    const q = {
      select: () => q, eq: () => q, in: () => q, order: () => q, limit: () => q, delete: () => q,
      insert: (row) => { fakeReferralCode = { id: 'fake-regcode-1', ...row }; return q; },
      update: (row) => { lastRegCodeUpdate = row; return q; },
      single: () => Promise.resolve({ data: fakeReferralCode, error: null }),
      maybeSingle: () => Promise.resolve({ data: fakeReferralCode, error: null }),
      then: (resolve) => resolve({ data: fakeReferralCode ? [fakeReferralCode] : [], error: null }),
    };
    return q;
  }
  let lastAppBrandingUpsert = null;
  function fakeAppBrandingQuery() {
    const q = {
      select: () => q, eq: () => q, in: () => q, order: () => q, delete: () => q, insert: () => q, update: () => q,
      upsert: (row) => { lastAppBrandingUpsert = { ...(lastAppBrandingUpsert||{}), ...row }; return q; },
      single: () => Promise.resolve({ data: lastAppBrandingUpsert, error: null }),
      maybeSingle: () => Promise.resolve({ data: lastAppBrandingUpsert, error: null }),
      then: (resolve) => resolve({ data: lastAppBrandingUpsert ? [lastAppBrandingUpsert] : [], error: null }),
    };
    return q;
  }
  function fakeTransactionsQuery() {
    // insert() echoes back the actual payload (plus a fake id/kode), like a real Supabase
    // .insert(row).select().single() round-trip, so assertions on total/dp/items are meaningful.
    const q = {
      select: () => q, eq: () => q, in: () => q, order: () => q, update: () => q, delete: () => q, range: () => q,
      // gte/lt: loadTransactionsFromDB()/ensureAllTransactionsLoaded() (js/05-admin.js) memfilter
      // tanggal lewat ini -- no-op di mock (selalu resolve [] lewat then() di bawah kalau bukan
      // insert), supaya tidak TypeError ("...gte is not a function") begitu dipanggil lewat jalur
      // initUserData()/openRekapPelanggan() dkk di tengah suite ini (bukan test backfill khusus
      // yang sudah override sb.from sendiri).
      gte: () => q, lt: () => q,
      insert: (row) => { q._inserted = { id: 'fake-tx-' + (++fakeTxCounter), kode: 'TX-TEST-' + fakeTxCounter, ...row }; return q; },
      single: () => Promise.resolve({ data: q._inserted, error: null }),
      then: (resolve) => resolve({ data: q._inserted ? [q._inserted] : [], error: null }),
    };
    return q;
  }
  // Same lazy-chain-then-execute shape as fakeUsageQuery(), backing a shared
  // `fakeExpenseRows` array so insert/delete/select stay consistent across calls.
  let fakeExpenseRows = [];
  let fakeExpCounter = 0;
  function fakeExpensesQuery() {
    let mode = 'select', eqFilters = {}, insertRow = null;
    const q = {
      select: () => q,
      eq: (col, val) => { eqFilters[col] = val; return q; },
      in: () => q, order: () => q, update: () => q,
      insert: (row) => { mode = 'insert'; insertRow = row; return q; },
      delete: () => { mode = 'delete'; return q; },
      single: () => {
        if (mode === 'insert' && insertRow) {
          const withId = { id: insertRow.id || ('fake-exp-' + (++fakeExpCounter)), ...insertRow };
          fakeExpenseRows.push(withId);
          insertRow = null;
          return Promise.resolve({ data: withId, error: null });
        }
        return Promise.resolve({ data: fakeExpenseRows[0], error: null });
      },
      then: (resolve) => {
        if (mode === 'delete') {
          if (eqFilters.id !== undefined) fakeExpenseRows = fakeExpenseRows.filter(r => r.id !== eqFilters.id);
          else fakeExpenseRows = [];
          return resolve({ data: null, error: null });
        }
        if (mode === 'insert' && insertRow) {
          const withId = { id: insertRow.id || ('fake-exp-' + (++fakeExpCounter)), ...insertRow };
          fakeExpenseRows.push(withId);
          insertRow = null;
          return resolve({ data: [withId], error: null });
        }
        return resolve({ data: fakeExpenseRows, error: null });
      },
    };
    return q;
  }
  let fakeExpenseCatalogRows = [];
  let fakeExpCatCounter = 0;
  function fakeExpenseCatalogQuery() {
    let mode = 'select', eqFilters = {}, insertRow = null, updateRow = null;
    const q = {
      select: () => q,
      eq: (col, val) => { eqFilters[col] = val; return q; },
      in: () => q, order: () => q,
      update: (row) => { mode = 'update'; updateRow = row; return q; },
      insert: (row) => { mode = 'insert'; insertRow = row; return q; },
      delete: () => { mode = 'delete'; return q; },
      single: () => {
        if (mode === 'insert' && insertRow) {
          const withId = { id: insertRow.id || ('fake-expcat-' + (++fakeExpCatCounter)), ...insertRow };
          fakeExpenseCatalogRows.push(withId);
          insertRow = null;
          return Promise.resolve({ data: withId, error: null });
        }
        return Promise.resolve({ data: fakeExpenseCatalogRows[0], error: null });
      },
      then: (resolve) => {
        if (mode === 'delete') {
          if (eqFilters.id !== undefined) fakeExpenseCatalogRows = fakeExpenseCatalogRows.filter(r => r.id !== eqFilters.id);
          else fakeExpenseCatalogRows = [];
          return resolve({ data: null, error: null });
        }
        if (mode === 'update' && updateRow) {
          if (eqFilters.id !== undefined) {
            fakeExpenseCatalogRows = fakeExpenseCatalogRows.map(r => r.id === eqFilters.id ? { ...r, ...updateRow } : r);
          }
          updateRow = null;
          return resolve({ data: null, error: null });
        }
        if (mode === 'insert' && insertRow) {
          const withId = { id: insertRow.id || ('fake-expcat-' + (++fakeExpCatCounter)), ...insertRow };
          fakeExpenseCatalogRows.push(withId);
          insertRow = null;
          return resolve({ data: [withId], error: null });
        }
        return resolve({ data: fakeExpenseCatalogRows, error: null });
      },
    };
    return q;
  }
  let fakeOutletRows = [];
  let fakeOutletCounter = 0;
  function fakeOutletsQuery() {
    let mode = 'select', eqFilters = {}, insertRow = null;
    const q = {
      select: () => q,
      eq: (col, val) => { eqFilters[col] = val; return q; },
      in: () => q, order: () => q, update: () => q,
      insert: (row) => { mode = 'insert'; insertRow = row; return q; },
      delete: () => { mode = 'delete'; return q; },
      single: () => {
        if (mode === 'insert' && insertRow) {
          const withId = { id: insertRow.id || ('fake-outlet-' + (++fakeOutletCounter)), ...insertRow };
          fakeOutletRows.push(withId);
          insertRow = null;
          return Promise.resolve({ data: withId, error: null });
        }
        return Promise.resolve({ data: fakeOutletRows[0], error: null });
      },
      then: (resolve) => {
        if (mode === 'delete') {
          if (eqFilters.id !== undefined) fakeOutletRows = fakeOutletRows.filter(r => r.id !== eqFilters.id);
          else fakeOutletRows = [];
          return resolve({ data: null, error: null });
        }
        if (mode === 'insert' && insertRow) {
          const withId = { id: insertRow.id || ('fake-outlet-' + (++fakeOutletCounter)), ...insertRow };
          fakeOutletRows.push(withId);
          insertRow = null;
          return resolve({ data: [withId], error: null });
        }
        return resolve({ data: fakeOutletRows, error: null });
      },
    };
    return q;
  }
  let fakeEditLogRows = [];
  let fakeEditLogCounter = 0;
  function fakeEditLogQuery() {
    let mode = 'select', eqFilters = {}, insertRow = null;
    const q = {
      select: () => q,
      eq: (col, val) => { eqFilters[col] = val; return q; },
      in: () => q, order: () => q, update: () => q,
      insert: (row) => { mode = 'insert'; insertRow = row; return q; },
      delete: () => { mode = 'delete'; return q; },
      single: () => {
        if (mode === 'insert' && insertRow) {
          const withId = { id: insertRow.id || ('fake-editlog-' + (++fakeEditLogCounter)), edited_at: insertRow.edited_at || new Date().toISOString(), ...insertRow };
          fakeEditLogRows.push(withId);
          insertRow = null;
          return Promise.resolve({ data: withId, error: null });
        }
        return Promise.resolve({ data: fakeEditLogRows[0], error: null });
      },
      then: (resolve) => {
        if (mode === 'insert' && insertRow) {
          const withId = { id: insertRow.id || ('fake-editlog-' + (++fakeEditLogCounter)), edited_at: insertRow.edited_at || new Date().toISOString(), ...insertRow };
          fakeEditLogRows.push(withId);
          insertRow = null;
          return resolve({ data: [withId], error: null });
        }
        let rows = fakeEditLogRows;
        if (eqFilters.owner_id !== undefined) rows = rows.filter(r => r.owner_id === eqFilters.owner_id);
        if (eqFilters.entity_type !== undefined) rows = rows.filter(r => r.entity_type === eqFilters.entity_type);
        if (eqFilters.entity_id !== undefined) rows = rows.filter(r => r.entity_id === eqFilters.entity_id);
        return resolve({ data: rows, error: null });
      },
    };
    return q;
  }
  let fakeNoteRows = [];
  let fakeNoteCounter = 0;
  // Unlike fakeOutletsQuery()/fakeExpensesQuery(), update() here actually mutates the
  // stored row (notes are edited in place via saveNote()'s edit path).
  function fakeNotesQuery() {
    let mode = 'select', eqFilters = {}, payload = null;
    const q = {
      select: () => q,
      eq: (col, val) => { eqFilters[col] = val; return q; },
      in: () => q, order: () => q,
      update: (row) => { mode = 'update'; payload = row; return q; },
      insert: (row) => { mode = 'insert'; payload = row; return q; },
      delete: () => { mode = 'delete'; return q; },
      single: () => {
        if (mode === 'insert') {
          const withId = { id: payload.id || ('fake-note-' + (++fakeNoteCounter)), created_at: new Date().toISOString(), updated_at: new Date().toISOString(), ...payload };
          fakeNoteRows.push(withId);
          return Promise.resolve({ data: withId, error: null });
        }
        if (mode === 'update') {
          const idx = fakeNoteRows.findIndex(r => String(r.id) === String(eqFilters.id));
          if (idx >= 0) { fakeNoteRows[idx] = { ...fakeNoteRows[idx], ...payload }; return Promise.resolve({ data: fakeNoteRows[idx], error: null }); }
          return Promise.resolve({ data: null, error: { message: 'not found' } });
        }
        return Promise.resolve({ data: fakeNoteRows[0], error: null });
      },
      then: (resolve) => {
        if (mode === 'delete') {
          if (eqFilters.id !== undefined) fakeNoteRows = fakeNoteRows.filter(r => String(r.id) !== String(eqFilters.id));
          else fakeNoteRows = [];
          return resolve({ data: null, error: null });
        }
        return resolve({ data: fakeNoteRows, error: null });
      },
    };
    return q;
  }
  sb.from = (table) => {
    if (table === 'transactions') return fakeTransactionsQuery();
    if (table === 'subscription_usage') return fakeUsageQuery();
    if (table === 'settings') return fakeSettingsQuery();
    if (table === 'app_branding') return fakeAppBrandingQuery();
    if (table === 'registration_codes') return fakeRegistrationCodesQuery();
    if (table === 'expenses') return fakeExpensesQuery();
    if (table === 'expense_catalog') return fakeExpenseCatalogQuery();
    if (table === 'outlets') return fakeOutletsQuery();
    if (table === 'edit_log') return fakeEditLogQuery();
    if (table === 'notes') return fakeNotesQuery();
    return fakeQuery([]);
  };
  shopOwnerId = 'test-owner';
  settings = { shopName: 'Laundry Test' };
  serviceCatalog = [{ id: 'svc1', nama: 'Cuci Reguler', type: 'reguler', satuan: 'kg', harga: 7000 }];

  const tempoSub = {
    id: 'sub-tempo-1', nama: 'Budi Tempo', hp: '081234567890', paketNama: 'Tempo (Bayar Nanti)',
    hargaPaket: 0, hargaLebihKg: 0, kuotaKg: 0, tanggalMulai: '2026-08-01', tanggalSelesai: '2026-08-01',
    status: 'aktif', statusBayar: 'belum', dp: 0, lunasAt: null, transactionId: null, terpakai: 0,
    tempoTotal: 21000, tempoCount: 2
  };
  const bulananSub = {
    id: 'sub-bulanan-1', nama: 'Sari Bulanan', hp: '081298765432', paketNama: 'Paket 50kg',
    hargaPaket: 150000, hargaLebihKg: 8000, kuotaKg: 50, tanggalMulai: '2026-08-01', tanggalSelesai: '2026-09-01',
    status: 'aktif', statusBayar: 'belum', dp: 0, lunasAt: null, transactionId: null, terpakai: 10
  };
  subscriptions = [tempoSub, bulananSub];
  currentSubscriptionId = 'sub-tempo-1';
  currentUsageList = [
    { id:'u1', tanggal:'2026-08-10', berat:0, catatan:'', type:'layanan_tambahan', layananNama:'Cuci Reguler', qty:1, satuan:'kg', harga:7000, subtotal:7000 },
    { id:'u2', tanggal:'2026-08-15', berat:0, catatan:'', type:'layanan_tambahan', layananNama:'Cuci Reguler', qty:2, satuan:'kg', harga:7000, subtotal:14000 },
  ];
  fakeUsageRows = currentUsageList.map(toDbRow);
  transactions = [];
  // Semua test di file ini membangun `transactions` langsung di memori dan
  // menganggap itu SUDAH data lengkap -- default-kan transactionsFullyLoaded=true
  // di sini supaya awaitensureAllTransactionsLoaded() di
  // renderPerPelangganReport()/renderLabaRugi()/renderPeringkatPelanggan()/
  // showRekapNamaSuggest()/searchRekapPelanggan()/downloadWorkBoardImage() jadi
  // no-op (early-return SYNCHRONOUS, tidak pernah masuk await) dan tidak
  // memaksa test lama yang memanggilnya tanpa `await` jadi rusak. Test khusus
  // untuk fitur lazy-load SENDIRI yang mau menguji jalur backfill wajib
  // override ke false (+ set transactionsWindowStart) lalu restore di finally.
  transactionsFullyLoaded = true;
  transactionsWindowStart = null;

  await step('isTempo() detects tempo vs bulanan', () => {
    if (!isTempo(tempoSub)) throw new Error('expected tempoSub to be tempo');
    if (isTempo(bulananSub)) throw new Error('expected bulananSub to NOT be tempo');
  });

  await step('toISODateLocal()/todayISO() membangun tanggal dari komponen LOKAL, bukan toISOString() (REGRESI -- dulu UTC, menggeser mundur 1 hari pagi-pagi di semua zona waktu Indonesia)', () => {
    const d = new Date(2026, 9, 9); // 9 Oktober 2026, lokal
    if (toISODateLocal(d) !== '2026-10-09') throw new Error('expected 2026-10-09, got ' + toISODateLocal(d));
    const now = new Date();
    const expected = `${now.getFullYear()}-${String(now.getMonth()+1).padStart(2,'0')}-${String(now.getDate()).padStart(2,'0')}`;
    if (todayISO() !== expected) throw new Error('todayISO() should match local Y-M-D components, got ' + todayISO() + ' expected ' + expected);
  });

  await step('REGRESI (audit 9 Okt 2026): addOneMonthClamped() tidak boleh menggeser mundur 1 hari (dulu toISOString() setelah new Date(y,m,d) lokal menggeser ke UTC)', () => {
    const result = addOneMonthClamped('2026-01-15');
    if (result !== '2026-02-15') throw new Error('expected 2026-02-15, got ' + result);
    const clamped = addOneMonthClamped('2026-01-31'); // Februari 2026 bukan tahun kabisat -> clamp ke 28
    if (clamped !== '2026-02-28') throw new Error('expected clamp to 2026-02-28, got ' + clamped);
  });

  await step('REGRESI (audit 9 Okt 2026): papanHapusDateThreshold() tidak boleh menggeser mundur 1 hari EKSTRA (bug independen -- threshold "2 hari" dulu jadi mundur 3 hari di semua zona waktu Indonesia)', () => {
    const today = new Date();
    const expected2 = new Date(today); expected2.setDate(expected2.getDate() - 2);
    const expected2Str = `${expected2.getFullYear()}-${String(expected2.getMonth()+1).padStart(2,'0')}-${String(expected2.getDate()).padStart(2,'0')}`;
    const got = papanHapusDateThreshold('2-hari');
    if (got !== expected2Str) throw new Error(`expected threshold 2 hari lalu = ${expected2Str}, got ${got}`);
  });

  await step('fetchAllRows() mengumpulkan SEMUA halaman lewat .range() berulang, bukan cuma 1000 baris pertama (REGRESI -- query tanpa paginasi diam-diam kepotong di batas default Supabase)', async () => {
    const totalRows = 2500; // > 2x SUPABASE_PAGE_SIZE, memaksa 3 halaman
    const allFakeRows = Array.from({ length: totalRows }, (_, i) => ({ id: i }));
    function pagedQuery() {
      return { range: (from, to) => Promise.resolve({ data: allFakeRows.slice(from, to + 1), error: null }) };
    }
    const { data, error } = await fetchAllRows(pagedQuery);
    if (error) throw new Error('unexpected error: ' + JSON.stringify(error));
    if (data.length !== totalRows) throw new Error(`expected all ${totalRows} rows across pages, got ${data.length}`);
    if (data[0].id !== 0 || data[totalRows - 1].id !== totalRows - 1) throw new Error('rows out of order/incomplete: ' + JSON.stringify([data[0], data[data.length - 1]]));
  });

  await step('renderSubscriptions() renders both card types', () => {
    switchTab('paket');
    // Filter status default "aktif" membandingkan tanggalSelesai bulananSub ('2026-09-01')
    // dengan todayISO() (jam sistem ASLI, bukan tanggal dunia fixture ini) -- begitu waktu
    // nyata lewat awal September, kartu Bulanan "kedaluwarsa" dan hilang meski markup-nya
    // sendiri benar. Set eksplisit ke "semua" supaya test ini murni menguji markup kartu,
    // bukan ikut terseret filter periode aktif (yang bukan fokus test ini).
    const filterStatusEl = document.getElementById('subsFilterStatus');
    if (filterStatusEl) filterStatusEl.value = 'semua';
    renderSubscriptions();
    const html = document.getElementById('subscriptionList').innerHTML;
    if (!html.includes('Budi Tempo') || !html.includes('Tempo — Bayar Nanti')) throw new Error('tempo card missing');
    if (!html.includes('Sari Bulanan') || !html.includes('Paket 50kg')) throw new Error('bulanan card missing');
    if (filterStatusEl) filterStatusEl.value = 'aktif';
  });

  await step('subsFilterTipe=tempo filters list to tempo only', () => {
    document.getElementById('subsFilterTipe').value = 'tempo';
    renderSubscriptions();
    const html = document.getElementById('subscriptionList').innerHTML;
    if (html.includes('Sari Bulanan')) throw new Error('bulanan leaked into tempo filter');
    if (!html.includes('Budi Tempo')) throw new Error('tempo missing from tempo filter');
    document.getElementById('subsFilterTipe').value = 'semua';
  });

  await step('subsSearchInput: mencari nama pelanggan paket/tempo (case-insensitive, substring), baik sendiri maupun digabung dengan filter Jenis, dan menampilkan empty-state khusus kalau tidak cocok', () => {
    const filterStatusEl = document.getElementById('subsFilterStatus');
    const savedFilterStatus = filterStatusEl ? filterStatusEl.value : 'aktif';
    const searchEl = document.getElementById('subsSearchInput');
    try {
      if (filterStatusEl) filterStatusEl.value = 'semua'; // sama alasannya dengan test render kartu di atas -- lepas dari filter periode aktif
      searchEl.value = 'budi';
      renderSubscriptions();
      let html = document.getElementById('subscriptionList').innerHTML;
      if (!html.includes('Budi Tempo')) throw new Error('search "budi" (huruf kecil) should still match "Budi Tempo"');
      if (html.includes('Sari Bulanan')) throw new Error('search "budi" should not also show Sari Bulanan');

      searchEl.value = 'SARI';
      renderSubscriptions();
      html = document.getElementById('subscriptionList').innerHTML;
      if (!html.includes('Sari Bulanan')) throw new Error('search "SARI" (uppercase) should match "Sari Bulanan" case-insensitively');
      if (html.includes('Budi Tempo')) throw new Error('search "SARI" should not also show Budi Tempo');

      // Digabung dengan filter Jenis=tempo: nama cocok tapi jenisnya bulanan -> tidak boleh muncul
      document.getElementById('subsFilterTipe').value = 'tempo';
      searchEl.value = 'sari';
      renderSubscriptions();
      html = document.getElementById('subscriptionList').innerHTML;
      if (html.includes('Sari Bulanan')) throw new Error('search "sari" + filter Jenis=tempo should exclude Sari Bulanan (name matches but type does not)');
      document.getElementById('subsFilterTipe').value = 'semua';

      searchEl.value = 'nama-yang-tidak-ada-sama-sekali';
      renderSubscriptions();
      html = document.getElementById('subscriptionList').innerHTML;
      if (!html.includes('Tidak ada pelanggan yang cocok')) throw new Error('a search with zero matches should show the "no matching customer" empty state, not the generic "belum ada pelanggan" one: ' + html);

      searchEl.value = '';
      renderSubscriptions();
      html = document.getElementById('subscriptionList').innerHTML;
      if (!html.includes('Budi Tempo') || !html.includes('Sari Bulanan')) throw new Error('clearing the search should restore both customers');
    } finally {
      searchEl.value = '';
      if (filterStatusEl) filterStatusEl.value = savedFilterStatus;
      document.getElementById('subsFilterTipe').value = 'semua';
      renderSubscriptions();
    }
  });

  await step('openNewSubscription() + onSubsTipeChange() toggles fields', () => {
    openNewSubscription();
    document.getElementById('subsTipe').value = 'tempo';
    onSubsTipeChange();
    if (document.getElementById('subsPaketField').style.display !== 'none') throw new Error('paket field should hide for tempo');
    if (document.getElementById('subsKuotaField').style.display !== 'none') throw new Error('kuota field should hide for tempo');
    document.getElementById('subsTipe').value = 'bulanan';
    onSubsTipeChange();
    if (document.getElementById('subsPaketField').style.display === 'none') throw new Error('paket field should show for bulanan');
    closeNewSubscription();
  });

  await step('refreshSubsDetail() computes tempo totals without kuota/hargaPaket UI', async () => {
    await openSubsDetail('sub-tempo-1');
    if (document.getElementById('subsKuotaCard').style.display !== 'none') throw new Error('kuota card should be hidden for tempo');
    if (document.getElementById('subsTempoCard').style.display !== 'block') throw new Error('tempo card should show');
    const totalTagihanText = document.getElementById('sumTotal').textContent;
    if (!totalTagihanText.includes('21.000') && !totalTagihanText.includes('21,000')) throw new Error('expected total 21000, got ' + totalTagihanText);
    closeSubsDetail();
  });

  await step('subsInvoiceTextWA() produces tempo-flavored recap text', () => {
    currentSubscriptionId = 'sub-tempo-1';
    tempoSub._calc = { excessKg:0, excessCost:0, excessRate:0, extraTotal:21000, totalTagihan:21000, sisaBayar:21000, lunasNow:false };
    const txt = subsInvoiceTextWA(tempoSub);
    if (!txt.includes('Tempo (Bayar Nanti)')) throw new Error('missing tempo label in invoice text');
    if (!txt.includes('Rekap Riwayat Transaksi')) throw new Error('missing recap section');
    if (txt.includes('Kuota')) throw new Error('should not mention kuota for tempo invoice');
  });

  await step('usageNotaTextWA() for a tempo visit uses tempo branch', () => {
    const usage = currentUsageList[1];
    const txt = usageNotaTextWA(usage, tempoSub);
    if (!txt.includes('CATATAN TRANSAKSI - TEMPO')) throw new Error('expected tempo nota header, got: ' + txt.slice(0,80));
    if (!txt.includes('Rekap Riwayat Transaksi')) throw new Error('missing recap in per-visit nota');
  });

  await step('subsInvoiceTextWA() includes bold "Timbangan Sekarang" for latest tempo entry', () => {
    currentSubscriptionId = 'sub-tempo-1';
    tempoSub._calc = { excessKg:0, excessCost:0, excessRate:0, extraTotal:21000, totalTagihan:21000, sisaBayar:21000, lunasNow:false };
    const txt = subsInvoiceTextWA(tempoSub);
    if (!txt.includes('*Timbangan Sekarang*')) throw new Error('missing Timbangan Sekarang header: ' + txt);
    if (!/\*[^*\n]*14[.,]000[^*\n]*\*/.test(txt)) throw new Error('latest entry line not bold with cost detail: ' + txt);
  });

  await step('buildSubsInvoicePDFLines() includes bold+bigger "TIMBANGAN SEKARANG" line for tempo', () => {
    const L = buildSubsInvoicePDFLines(tempoSub);
    const idx = L.findIndex(l => l.t === 'TIMBANGAN SEKARANG');
    if (idx === -1) throw new Error('TIMBANGAN SEKARANG header not found');
    const detailLine = L[idx+1];
    if (!detailLine.b || detailLine.s <= 9) throw new Error('detail line not bold/bigger: ' + JSON.stringify(detailLine));
    if (!detailLine.t.includes('14.000') && !detailLine.t.includes('14,000')) throw new Error('detail line missing cost breakdown: ' + detailLine.t);
  });

  await step('tempoUsageNotaTextWA "Timbangan Sekarang" line is bold with cost detail', () => {
    const usage = currentUsageList[1];
    const txt = usageNotaTextWA(usage, tempoSub);
    if (!txt.includes('*Timbangan Sekarang*')) throw new Error('missing bold header');
    if (!/\*15 Agu 2026.*14[.,]000\*/.test(txt) && !/\*[^*\n]*14[.,]000[^*\n]*\*/.test(txt)) throw new Error('detail line not bold with cost: ' + txt);
  });

  await step('buildTempoUsageNotaPDFLines "TIMBANGAN SEKARANG" is bold+bigger with cost detail', () => {
    const usage = currentUsageList[1];
    const L = buildUsageNotaPDFLines(usage, tempoSub);
    const idx = L.findIndex(l => l.t === 'TIMBANGAN SEKARANG');
    if (idx === -1) throw new Error('TIMBANGAN SEKARANG header not found');
    const detailLine = L[idx+1];
    if (!detailLine.b || detailLine.s <= 9) throw new Error('detail line not bold/bigger: ' + JSON.stringify(detailLine));
  });

  // REGRESI (21 Okt 2026): user mengirim FOTO NYATA struk Bluetooth tercetak --
  // baris "TIMBANGAN SEKARANG" (tanggal+layanan+qty x harga=subtotal digabung 1
  // baris) tercetak padat tidak terbaca. Akar masalah: escposBytesFromLines()
  // (Bluetooth) TIDAK PERNA melakukan word-wrap sama sekali (beda dari JPG/PDF
  // yang sudah dibungkus wrapCanvasLines()) -- cuma kirim teks mentah, dan
  // printer auto-wrap firmware-nya sendiri tidak tahu soal indent, jadi hasilnya
  // terpotong berantakan. Diperbaiki di SUMBER datanya (bukan nambah logic wrap
  // baru di sisi Bluetooth): baris raksasa itu dipecah jadi 2 baris pendek
  // (tanggal+layanan / qty x harga=subtotal) -- otomatis ikut benar di SEMUA
  // format (JPG/PDF/Bluetooth/Browser-print) sekaligus, karena semuanya
  // konsumsi array `lines` yang sama.
  await step('REGRESI (21 Okt 2026): baris "TIMBANGAN SEKARANG" (buildTempoUsageNotaPDFLines/buildTempoBatchUsageNotaPDFLines) dipecah jadi 2 baris pendek (tanggal+layanan / qty x harga=subtotal), BUKAN 1 baris raksasa lagi -- supaya tidak terpotong berantakan saat dicetak Bluetooth (tidak ada word-wrap di jalur itu)', () => {
    const usage = currentUsageList[1];
    const L = buildUsageNotaPDFLines(usage, tempoSub);
    const idx = L.findIndex(l => l.t === 'TIMBANGAN SEKARANG');
    const headerLine = L[idx+1], detailLine = L[idx+2];
    if (headerLine.t.includes(' x ') || headerLine.t.includes('=')) throw new Error('REGRESI: baris pertama (tanggal+layanan) tidak boleh ikut memuat "qty x harga=subtotal" lagi: ' + JSON.stringify(headerLine));
    if (!detailLine.t.trim().match(/^[\d.,]+ \S+ x Rp/)) throw new Error('REGRESI: baris kedua (qty x harga=subtotal) harus terpisah sendiri: ' + JSON.stringify(detailLine));
    if (!detailLine.b) throw new Error('baris detail (qty x harga=subtotal) harus tetap bold seperti sebelumnya: ' + JSON.stringify(detailLine));

    // Versi batch (newItems.forEach) harus ikut dipecah per-item juga.
    const s = subscriptions.find(x=>x.id==='sub-tempo-1');
    const newItems = [{ id:'split-1', tanggal:'2026-08-25', layananNama:'Sprei 180x200 1 Set', qty:1, satuan:'pcs', harga:20000, subtotal:20000 }];
    const Lb = buildTempoBatchUsageNotaPDFLines(newItems, s);
    const idxB = Lb.findIndex(l => l.t === 'TIMBANGAN SEKARANG');
    if (Lb[idxB+1].t.includes(' x ')) throw new Error('REGRESI (batch): baris pertama tidak boleh ikut memuat qty x harga lagi: ' + JSON.stringify(Lb[idxB+1]));
    if (!Lb[idxB+2].t.includes('20.000')) throw new Error('REGRESI (batch): baris kedua (detail harga) tidak ditemukan: ' + JSON.stringify(Lb[idxB+2]));

    // extraGroupLinesPDF() kasus 1 layanan per transaksi (REKAP RIWAYAT) -- risiko sama persis.
    const pdfLines = extraGroupLinesPDF([{ tanggal:'2026-08-10', layananNama:'Cuci Setrika Ekspress Antar Jemput', qty:7, satuan:'kg', harga:15000, subtotal:105000, batchId:'rg-split-1' }]);
    if (pdfLines.length < 2) throw new Error('REGRESI: extraGroupLinesPDF() kasus 1 layanan harus tetap dipecah jadi minimal 2 baris, got ' + JSON.stringify(pdfLines));
    if (pdfLines[0].t.includes(' x ')) throw new Error('REGRESI: baris header extraGroupLinesPDF() tidak boleh ikut memuat qty x harga lagi: ' + JSON.stringify(pdfLines[0]));
  });

  // --- Tempo: layanan bisa diketik manual + tombol "Tambah Layanan" bertahap (draft) sebelum jadi satu nota ---
  await step('showExtraLayananSuggest()/selectExtraLayananSuggest() autocomplete fills nama/harga/satuan from catalog', () => {
    document.getElementById('extraLayanan').value = 'Cuci';
    showExtraLayananSuggest();
    const box = document.getElementById('extraLayananSuggestBox');
    if (!box.classList.contains('show') || !box.innerHTML.includes('Cuci Reguler')) throw new Error('catalog suggest box did not show match');
    selectExtraLayananSuggest('svc1');
    if (document.getElementById('extraLayanan').value !== 'Cuci Reguler') throw new Error('selecting suggestion should fill nama');
    if (document.getElementById('extraHarga').value != 7000) throw new Error('selecting suggestion should fill harga');
    if (document.getElementById('extraSatuan').value !== 'kg') throw new Error('selecting suggestion should fill satuan');
  });

  await step('addExtraService() for Tempo: manual (non-catalog) layanan name is accepted and staged as a draft, NOT saved immediately', async () => {
    currentSubscriptionId = 'sub-tempo-1';
    draftExtraItems = [];
    renderExtraDraftList();
    const rowsBefore = fakeUsageRows.length;
    document.getElementById('extraTanggal').value = '2026-08-20';
    document.getElementById('extraLayanan').value = 'Setrika Saja'; // sengaja bukan nama dari katalog
    document.getElementById('extraQty').value = '3';
    document.getElementById('extraSatuan').value = 'pcs';
    document.getElementById('extraHarga').value = '5000';
    await addExtraService();
    if (fakeUsageRows.length !== rowsBefore) throw new Error('Tempo should NOT insert to DB immediately, only stage a draft');
    if (draftExtraItems.length !== 1) throw new Error('expected 1 draft item, got ' + draftExtraItems.length);
    const it = draftExtraItems[0];
    if (it.nama !== 'Setrika Saja' || it.qty !== 3 || it.satuan !== 'pcs' || it.harga !== 5000 || it.subtotal !== 15000) throw new Error('draft item mismatch: ' + JSON.stringify(it));
    if (document.getElementById('extraLayanan').value !== '') throw new Error('nama field should reset after staging');
    if (document.getElementById('extraDraftListWrap').style.display === 'none') throw new Error('draft list wrap should become visible once an item is staged');
    if (!document.getElementById('extraDraftList').innerHTML.includes('Setrika Saja')) throw new Error('draft list should render the staged item');
  });

  await step('addExtraService() can be called again to add multiple layanan into the same draft (like items in Transaksi Baru); removeExtraDraftItem() removes one', async () => {
    document.getElementById('extraLayanan').value = 'Cuci Reguler';
    document.getElementById('extraQty').value = '2';
    document.getElementById('extraSatuan').value = 'kg';
    document.getElementById('extraHarga').value = '7000';
    await addExtraService();
    if (draftExtraItems.length !== 2) throw new Error('expected 2 draft items after adding again, got ' + draftExtraItems.length);
    removeExtraDraftItem(0);
    if (draftExtraItems.length !== 1 || draftExtraItems[0].nama !== 'Cuci Reguler') throw new Error('removeExtraDraftItem should remove the first item, leaving the second: ' + JSON.stringify(draftExtraItems));
  });

  await step('submitExtraServiceBatch() inserts all draft items at once, clears the draft, and opens ONE combined batch nota', async () => {
    draftExtraItems = [
      { tanggal:'2026-08-25', nama:'Cuci Kilat', qty:1, satuan:'kg', harga:12000, subtotal:12000 },
      { tanggal:'2026-08-25', nama:'Setrika', qty:2, satuan:'pcs', harga:3000, subtotal:6000 },
    ];
    renderExtraDraftList();
    const rowsBefore = fakeUsageRows.length;
    await submitExtraServiceBatch();
    if (fakeUsageRows.length !== rowsBefore + 2) throw new Error('expected 2 new rows inserted, fakeUsageRows now: ' + fakeUsageRows.length);
    if (draftExtraItems.length !== 0) throw new Error('draft should be cleared after batch submit');
    if (document.getElementById('extraDraftListWrap').style.display !== 'none') throw new Error('draft wrap should hide again after batch submit');
    if (!currentBatchUsageIds || currentBatchUsageIds.length !== 2) throw new Error('expected openBatchUsageNotaOptions() to set currentBatchUsageIds to the 2 new rows');
    const modal = document.getElementById('usageNotaModal');
    if (!modal.classList.contains('show')) throw new Error('usageNotaModal should open after batch submit');
    closeUsageNotaOptions();
  });

  await step('tempoBatchUsageNotaTextWA()/buildTempoBatchUsageNotaPDFLines() show every newly-added item bold under "Timbangan Sekarang"', () => {
    const s = subscriptions.find(x=>x.id==='sub-tempo-1');
    const newItems = [
      { id:'batch1', tanggal:'2026-08-25', layananNama:'Cuci Kilat', qty:1, satuan:'kg', harga:12000, subtotal:12000 },
      { id:'batch2', tanggal:'2026-08-25', layananNama:'Setrika', qty:2, satuan:'pcs', harga:3000, subtotal:6000 },
    ];
    currentUsageList = currentUsageList.filter(u => u.id !== 'batch1' && u.id !== 'batch2').concat(newItems);
    const txt = tempoBatchUsageNotaTextWA(newItems, s);
    if (!/\*[^*\n]*Cuci Kilat[^*\n]*12[.,]000[^*\n]*\*/.test(txt)) throw new Error('Cuci Kilat line not bold with amount: ' + txt);
    if (!/\*[^*\n]*Setrika[^*\n]*6[.,]000[^*\n]*\*/.test(txt)) throw new Error('Setrika line not bold with amount: ' + txt);
    const L = buildTempoBatchUsageNotaPDFLines(newItems, s);
    const idx = L.findIndex(l => l.t === 'TIMBANGAN SEKARANG');
    if (idx === -1) throw new Error('TIMBANGAN SEKARANG header not found');
    // REGRESI (21 Okt 2026): tiap item sekarang 2 baris (tanggal+layanan / qty x harga=subtotal)
    // -- dulu 1 baris raksasa, dipecah supaya tidak "terlalu banyak kata dalam satu baris".
    if (!L[idx+1].t.includes('Cuci Kilat') || !L[idx+1].b) throw new Error('first batch item header line not bold: ' + JSON.stringify(L[idx+1]));
    if (!L[idx+2].t.includes('12.000') || !L[idx+2].b) throw new Error('first batch item detail line (qty x harga=subtotal) not bold: ' + JSON.stringify(L[idx+2]));
    if (!L[idx+3].t.includes('Setrika') || !L[idx+3].b) throw new Error('second batch item header line not bold: ' + JSON.stringify(L[idx+3]));
    if (!L[idx+4].t.includes('6.000') || !L[idx+4].b) throw new Error('second batch item detail line (qty x harga=subtotal) not bold: ' + JSON.stringify(L[idx+4]));
  });

  // Padanan non-Tempo dari test di atas -- sebelum ini, sendUsageNotaWA()/downloadUsageNotaImage()
  // dkk. memanggil usageNotaTextWA(newItems[newItems.length-1], s) untuk batch Bulanan, yang
  // cuma menampilkan item TERAKHIR (bukan semuanya) di "Timbangan Sekarang". usageBatchNotaTextWA()/
  // buildUsageBatchNotaPDFLines() (baru) memperbaiki ini supaya SEMUA item di batch tampil,
  // sama seperti versi Tempo, plus tetap menghitung kuota kg yang cuma berlaku utk Bulanan.
  await step('usageBatchNotaTextWA()/buildUsageBatchNotaPDFLines() (Paket Bulanan) show EVERY newly-added item under "Timbangan Sekarang", not just the last one (regresi bug nyata)', () => {
    const savedList = currentUsageList;
    const newItems = [
      { id:'bbatch1', tanggal:'2026-09-20', layananNama:'Handuk', qty:1, satuan:'pcs', harga:5000, subtotal:5000 },
      { id:'bbatch2', tanggal:'2026-09-20', layananNama:'Sajadah', qty:1, satuan:'pcs', harga:10000, subtotal:10000 },
    ];
    currentUsageList = newItems;
    const txt = usageBatchNotaTextWA(newItems, bulananSub);
    if (txt.includes('TEMPO')) throw new Error('nota batch Paket Bulanan tidak boleh jatuh ke builder Tempo: ' + txt.slice(0,120));
    if (!txt.includes('Handuk')) throw new Error('REGRESI: item pertama batch (Handuk) hilang dari "Timbangan Sekarang": ' + txt);
    if (!txt.includes('Sajadah')) throw new Error('REGRESI: item kedua batch (Sajadah) hilang dari "Timbangan Sekarang" (dulu cuma item terakhir yang tampil): ' + txt);
    if (!txt.includes('Total Terpakai')) throw new Error('nota batch Bulanan harus tetap menghitung kuota kg (fitur khas Bulanan): ' + txt);

    const L = buildUsageBatchNotaPDFLines(newItems, bulananSub);
    const idx = L.findIndex(l => l.t === 'TIMBANGAN SEKARANG');
    if (idx === -1) throw new Error('TIMBANGAN SEKARANG header not found in PDF lines');
    if (!L[idx+1].t.includes('Handuk')) throw new Error('REGRESI: baris PDF pertama batch (Handuk) hilang: ' + JSON.stringify(L[idx+1]));
    if (!L[idx+2].t.includes('Sajadah')) throw new Error('REGRESI: baris PDF kedua batch (Sajadah) hilang: ' + JSON.stringify(L[idx+2]));
    currentUsageList = savedList;
  });

  // Regression: addExtraService() used to insert Paket Bulanan rows straight to the
  // DB one at a time, WITHOUT any batch_id -- so several layanan tambahan added in
  // one visit for the same customer never shared an identifier and always rendered
  // as separate Daftar Tugas cards, even though the cashier added them together as
  // "one nota". Bulanan now stages drafts exactly like Tempo, so submitExtraServiceBatch()
  // can tag them all with the same batch_id (see groupUsageRowsByBatch()).
  await step('addExtraService() for Paket Bulanan (non-Tempo) now ALSO stages a draft (NOT saved immediately) -- same behavior as Tempo, and accepts a manually-typed layanan name', async () => {
    currentSubscriptionId = 'sub-bulanan-1';
    draftExtraItems = [];
    renderExtraDraftList();
    const rowsBefore = fakeUsageRows.length;
    document.getElementById('extraTanggal').value = '2026-08-12';
    document.getElementById('extraLayanan').value = 'Layanan Manual Bulanan';
    document.getElementById('extraQty').value = '1';
    document.getElementById('extraSatuan').value = 'pcs';
    document.getElementById('extraHarga').value = '10000';
    await addExtraService();
    if (fakeUsageRows.length !== rowsBefore) throw new Error('REGRESI: Bulanan tidak boleh lagi insert langsung ke DB, harus antre draft dulu seperti Tempo, got ' + (fakeUsageRows.length - rowsBefore) + ' baris baru');
    if (draftExtraItems.length !== 1) throw new Error('expected 1 draft item for Bulanan, got ' + draftExtraItems.length);
    if (draftExtraItems[0].nama !== 'Layanan Manual Bulanan') throw new Error('draft item mismatch: ' + JSON.stringify(draftExtraItems[0]));
    if (document.getElementById('extraDraftListWrap').style.display === 'none') throw new Error('draft list wrap should become visible for Bulanan too, same as Tempo');

    // submitExtraServiceBatch() harus tetap generik -- bisa dipakai Bulanan juga, bukan cuma Tempo.
    const rowsBefore2 = fakeUsageRows.length;
    await submitExtraServiceBatch();
    if (fakeUsageRows.length !== rowsBefore2 + 1) throw new Error('submitExtraServiceBatch() harus benar-benar menyimpan draft Bulanan ke DB, got ' + (fakeUsageRows.length - rowsBefore2));
    if (draftExtraItems.length !== 0) throw new Error('draft harus kosong lagi setelah submitExtraServiceBatch()');
    closeUsageNotaOptions();
    currentSubscriptionId = 'sub-tempo-1';
  });

  // Regression, akar masalah nyata: loadAllWorkUsage() (pemuat data allWorkUsage
  // dari DB saat login/reload) TIDAK PERNAH menyertakan batch_id dalam mapping-nya,
  // padahal submitExtraServiceBatch() sudah menyimpannya dengan benar di kolom DB.
  // Akibatnya: pengelompokan 1 nota berlayanan-banyak (baik Tempo maupun Bulanan)
  // kelihatan berhasil SESAAT setelah disimpan (karena push manual ke allWorkUsage
  // di submitExtraServiceBatch() sudah menyertakan batchId), tapi begitu halaman
  // dimuat ulang (reload/login lagi), batchId-nya hilang dan kartunya pecah lagi
  // jadi terpisah satu-satu -- inilah yang membuat perbaikan grouping sebelumnya
  // (PR #23) kelihatan "belum berhasil" saat dilaporkan ulang oleh user.
  await step('loadAllWorkUsage(): batch_id dari DB HARUS ikut ter-mapping ke batchId (regresi bug nyata -- dulu hilang lagi setiap kali halaman dimuat ulang)', async () => {
    const originalFakeUsageRows = fakeUsageRows.slice();
    const originalAllWorkUsage = allWorkUsage;
    try {
      fakeUsageRows = [
        { id:'lwu-1', subscription_id:'sub-bulanan-1', tanggal:'2026-09-20', estimasi:'2026-09-23', type:'layanan_tambahan', layanan_nama:'Handuk', qty:1, satuan:'pcs', harga:5000, subtotal:5000, batch_id:'batch-reload-test' },
        { id:'lwu-2', subscription_id:'sub-bulanan-1', tanggal:'2026-09-20', estimasi:'2026-09-23', type:'layanan_tambahan', layanan_nama:'Sajadah', qty:1, satuan:'pcs', harga:10000, subtotal:10000, batch_id:'batch-reload-test' },
        { id:'lwu-3', subscription_id:'sub-bulanan-1', tanggal:'2026-09-18', type:'pemakaian', berat_kg:2, catatan:'' }, // baris lama tanpa batch_id sama sekali
      ];
      await loadAllWorkUsage();
      if (allWorkUsage.length !== 3) throw new Error('expected 3 rows loaded, got ' + allWorkUsage.length);
      const r1 = allWorkUsage.find(u=>u.id==='lwu-1'), r2 = allWorkUsage.find(u=>u.id==='lwu-2'), r3 = allWorkUsage.find(u=>u.id==='lwu-3');
      if (!r1 || r1.batchId !== 'batch-reload-test') throw new Error('REGRESI: batch_id dari DB tidak ter-mapping ke batchId untuk baris 1: ' + JSON.stringify(r1));
      if (!r2 || r2.batchId !== 'batch-reload-test') throw new Error('REGRESI: batch_id dari DB tidak ter-mapping ke batchId untuk baris 2: ' + JSON.stringify(r2));
      if (!r3 || r3.batchId !== null) throw new Error('baris lama tanpa batch_id harus tetap batchId:null (bukan undefined), got: ' + JSON.stringify(r3));

      // Buktikan dampaknya nyata: groupUsageRowsByBatch() harus menggabungkan r1+r2 jadi 1 grup.
      const groups = groupUsageRowsByBatch(allWorkUsage.filter(u=>u.type==='layanan_tambahan'));
      if (groups.length !== 1 || groups[0].length !== 2) throw new Error('setelah loadAllWorkUsage(), groupUsageRowsByBatch() harus tetap menyatukan 2 baris batch itu jadi 1 grup: ' + JSON.stringify(groups));
    } finally {
      fakeUsageRows = originalFakeUsageRows;
      allWorkUsage = originalAllWorkUsage;
    }
  });

  await step('REGRESI (audit): loadTransactionsFromDB() HARUS mengambil SEMUA baris lewat fetchAllRows()/.range() berulang, bukan cuma 1000 baris pertama (toko dengan riwayat banyak dulu kepotong diam-diam setiap buka app)', async () => {
    const originalFrom = sb.from;
    const savedTransactions = transactions;
    const savedWindowStart = transactionsWindowStart;
    const savedFullyLoaded = transactionsFullyLoaded;
    const totalRows = 1500; // > SUPABASE_PAGE_SIZE (1000), memaksa 2 halaman
    const allFakeRows = Array.from({ length: totalRows }, (_, i) => ({
      id: 'ltx-' + i, kode: 'LTX-' + i, nama: 'Pelanggan ' + i, hp: '', tanggal: '2026-01-01',
      estimasi: null, items: [], diskon: 0, total: 1000, dp: 0, status: 'belum', lunas_at: null, catatan: '', work_status: 'belum', outlet_id: null
    }));
    try {
      sb.from = (table) => {
        if (table !== 'transactions') return originalFrom(table);
        const q = { select: () => q, eq: () => q, order: () => q, gte: () => q,
          range: (from, to) => Promise.resolve({ data: allFakeRows.slice(from, to + 1), error: null }) };
        return q;
      };
      await loadTransactionsFromDB();
      if (transactions.length !== totalRows) throw new Error(`REGRESI: expected all ${totalRows} transactions loaded across pages, got ${transactions.length} -- kepotong berarti fetchAllRows()/.range() tidak lagi terpakai`);
      if (transactions[0].id !== 'ltx-0' || transactions[totalRows-1].id !== `ltx-${totalRows-1}`) throw new Error('rows out of order/incomplete across pages');
    } finally {
      sb.from = originalFrom;
      transactions = savedTransactions;
      transactionsWindowStart = savedWindowStart;
      transactionsFullyLoaded = savedFullyLoaded;
    }
  });

  await step('loadTransactionsFromDB(): hanya memuat window TRANSACTIONS_LOAD_MONTHS bulan terakhir (filter .gte(tanggal,...)), set transactionsWindowStart ke tanggal cutoff yang sama & transactionsFullyLoaded=false (riwayat lama BELUM ikut termuat)', async () => {
    const originalFrom = sb.from;
    const savedTransactions = transactions;
    const savedWindowStart = transactionsWindowStart;
    const savedFullyLoaded = transactionsFullyLoaded;
    const recentRow = { id: 'win-recent', kode: 'WIN-R', nama: 'Recent', hp: '', tanggal: todayISO(),
      estimasi: null, items: [], diskon: 0, total: 1000, dp: 0, status: 'belum', lunas_at: null, catatan: '', work_status: 'belum', outlet_id: null };
    let capturedGte = null;
    try {
      sb.from = (table) => {
        if (table !== 'transactions') return originalFrom(table);
        const q = { select: () => q, eq: () => q, order: () => q,
          gte: (col, val) => { capturedGte = val; return q; },
          range: (from) => Promise.resolve({ data: from === 0 ? [recentRow] : [], error: null }) };
        return q;
      };
      await loadTransactionsFromDB();
      const expectedCutoff = transactionsWindowStartDate();
      if (capturedGte !== expectedCutoff) throw new Error(`REGRESI: loadTransactionsFromDB() harus filter .gte('tanggal', ${expectedCutoff}), dapat ${capturedGte} -- window default hilang, kembali memuat seluruh riwayat`);
      if (transactionsWindowStart !== expectedCutoff) throw new Error(`transactionsWindowStart harus disetel ke cutoff ${expectedCutoff} yang sama dipakai query, dapat ${transactionsWindowStart}`);
      if (transactionsFullyLoaded !== false) throw new Error('transactionsFullyLoaded harus false setelah load window default (riwayat sebelum window belum di memori)');
      if (transactions.length !== 1 || transactions[0].id !== 'win-recent') throw new Error('transaksi dalam window tidak termuat dengan benar: ' + JSON.stringify(transactions));
    } finally {
      sb.from = originalFrom;
      transactions = savedTransactions;
      transactionsWindowStart = savedWindowStart;
      transactionsFullyLoaded = savedFullyLoaded;
    }
  });

  await step('ensureAllTransactionsLoaded(): backfill riwayat SEBELUM window digabung di DEPAN transaksi yang sudah di memori (urutan tanggal tetap benar), lalu set transactionsFullyLoaded=true & transactionsWindowStart=null; panggilan ulang jadi no-op (tidak fetch lagi)', async () => {
    const originalFrom = sb.from;
    const savedTransactions = transactions;
    const savedWindowStart = transactionsWindowStart;
    const savedFullyLoaded = transactionsFullyLoaded;
    const oldRow = { id: 'old-1', kode: 'OLD-1', nama: 'Lama', hp: '', tanggal: '2020-01-01',
      estimasi: null, items: [], diskon: 0, total: 5000, dp: 0, status: 'lunas', lunas_at: '2020-01-01', catatan: '', work_status: 'selesai', outlet_id: null };
    let fetchCount = 0;
    let capturedLt = null;
    try {
      // Simulasikan state SETELAH loadTransactionsFromDB(): 1 transaksi baru sudah di
      // memori (dalam window), riwayat sebelum cutoff belum termuat.
      transactions = [{ id: 'recent-1', kode: 'REC-1', nama: 'Baru', hp: '', tanggal: todayISO(), items: [], diskon: 0, total: 1000, dp: 0, status: 'belum', catatan: '', outletId: null, workStatus: 'belum' }];
      transactionsWindowStart = '2026-01-01';
      transactionsFullyLoaded = false;
      sb.from = (table) => {
        if (table !== 'transactions') return originalFrom(table);
        fetchCount++;
        const q = { select: () => q, eq: () => q, order: () => q,
          lt: (col, val) => { capturedLt = val; return q; },
          range: (from) => Promise.resolve({ data: from === 0 ? [oldRow] : [], error: null }) };
        return q;
      };
      await ensureAllTransactionsLoaded();
      if (capturedLt !== '2026-01-01') throw new Error(`REGRESI: ensureAllTransactionsLoaded() harus filter .lt('tanggal', transactionsWindowStart), dapat ${capturedLt}`);
      if (transactions.length !== 2) throw new Error('hasil backfill harus gabung baris lama + yang sudah di window, dapat ' + transactions.length);
      if (transactions[0].id !== 'old-1' || transactions[1].id !== 'recent-1') throw new Error('REGRESI URUTAN: baris lama harus digabung SEBELUM baris yang sudah di window: ' + JSON.stringify(transactions.map(x=>x.id)));
      if (transactionsFullyLoaded !== true) throw new Error('transactionsFullyLoaded harus true setelah backfill selesai');
      if (transactionsWindowStart !== null) throw new Error('transactionsWindowStart harus null setelah fully loaded (seluruh riwayat sudah di memori)');

      const fetchCountAfterFirst = fetchCount;
      await ensureAllTransactionsLoaded();
      if (fetchCount !== fetchCountAfterFirst) throw new Error('ensureAllTransactionsLoaded() harus no-op (tidak fetch ulang) kalau transactionsFullyLoaded sudah true, tapi fetch lagi');
    } finally {
      sb.from = originalFrom;
      transactions = savedTransactions;
      transactionsWindowStart = savedWindowStart;
      transactionsFullyLoaded = savedFullyLoaded;
    }
  });

  await step('ensureAllTransactionsLoaded(): panggilan BERSAMAAN (race -- mis. ketikan cepat di kotak cari Rekap Pelanggan) berbagi SATU fetch yang sama lewat guard _transactionsLoadingPromise, tidak duplikat baris', async () => {
    const originalFrom = sb.from;
    const savedTransactions = transactions;
    const savedWindowStart = transactionsWindowStart;
    const savedFullyLoaded = transactionsFullyLoaded;
    const oldRow = { id: 'race-old-1', kode: 'RACE-1', nama: 'Race', hp: '', tanggal: '2020-01-01',
      estimasi: null, items: [], diskon: 0, total: 5000, dp: 0, status: 'lunas', lunas_at: '2020-01-01', catatan: '', work_status: 'selesai', outlet_id: null };
    let fetchCount = 0;
    try {
      transactions = [];
      transactionsWindowStart = '2026-01-01';
      transactionsFullyLoaded = false;
      sb.from = (table) => {
        if (table !== 'transactions') return originalFrom(table);
        fetchCount++;
        const q = { select: () => q, eq: () => q, order: () => q, lt: () => q,
          range: (from) => from === 0
            ? new Promise(resolve => setTimeout(() => resolve({ data: [oldRow], error: null }), 10))
            : Promise.resolve({ data: [], error: null }) };
        return q;
      };
      await Promise.all([ensureAllTransactionsLoaded(), ensureAllTransactionsLoaded(), ensureAllTransactionsLoaded()]);
      if (fetchCount !== 1) throw new Error(`REGRESI RACE CONDITION: 3 panggilan bersamaan harus berbagi 1 fetch lewat guard, dapat ${fetchCount} fetch terpisah`);
      if (transactions.length !== 1) throw new Error(`REGRESI RACE CONDITION: baris lama terduplikat akibat concat berulang, dapat ${transactions.length} baris (harus 1)`);
    } finally {
      sb.from = originalFrom;
      transactions = savedTransactions;
      transactionsWindowStart = savedWindowStart;
      transactionsFullyLoaded = savedFullyLoaded;
    }
  });

  // Tiap fitur "dalam (deep)" di bawah ini HARUS memicu backfill otomatis (lihat
  // README) begitu diakses selagi belum transactionsFullyLoaded -- beda dengan
  // renderReport()/renderHistory() yang cuma backfill kalau filter/bulan yang
  // dipilih user memang mundur ke sebelum window (diuji terpisah di bawah).
  await step('Fitur yang butuh SELURUH riwayat (Laporan Per Pelanggan, Laba Rugi, Peringkat Pelanggan, cari Rekap Pelanggan, unduh JPG Papan Laundry) masing-masing memicu ensureAllTransactionsLoaded() otomatis begitu belum transactionsFullyLoaded', async () => {
    const savedWindowStart = transactionsWindowStart;
    const savedFullyLoaded = transactionsFullyLoaded;
    const originalFrom = sb.from;
    const savedTransactions = transactions;
    const originalHtml2canvas = window.html2canvas;
    const savedOutlets = outlets, savedCurrentOutletId = currentOutletId, savedReportOutletFilter = reportOutletFilter;
    const savedSubscriptions = subscriptions, savedAllWorkUsage = allWorkUsage;
    const oldRow = { id: 'deep-old-1', kode: 'DEEP-1', nama: 'Abid', hp: '', tanggal: '2020-01-01',
      estimasi: null, items: [], diskon: 0, total: 81000, dp: 30000, status: 'belum', lunas_at: null, catatan: '', work_status: 'belum', outlet_id: null };
    function mockBackfill() {
      transactionsWindowStart = '2026-01-01';
      transactionsFullyLoaded = false;
      sb.from = (table) => {
        if (table !== 'transactions') return originalFrom(table);
        const q = { select: () => q, eq: () => q, order: () => q, lt: () => q,
          range: (from) => Promise.resolve({ data: from === 0 ? [oldRow] : [], error: null }) };
        return q;
      };
    }
    try {
      outlets = []; currentOutletId = null; reportOutletFilter = '';
      subscriptions = []; allWorkUsage = [];
      transactions = [{ id: 'win-1', kode: 'WIN-1', nama: 'Abid', hp: '', tanggal: '2026-09-11', estimasi: null, items: [], diskon: 0, total: 50000, dp: 50000, status: 'lunas', catatan: '', outletId: null }];

      mockBackfill();
      populatePerNamaSelect();
      document.getElementById('perNama').value = 'Abid';
      document.getElementById('perPeriodeType').value = 'custom';
      togglePerPeriodeFields();
      document.getElementById('perDari').value = '2019-01-01';
      document.getElementById('perSampai').value = '2026-12-31';
      await renderPerPelangganReport();
      if (transactionsFullyLoaded !== true) throw new Error('REGRESI: renderPerPelangganReport() tidak memicu ensureAllTransactionsLoaded()');
      if (!transactions.some(x => x.id === 'deep-old-1')) throw new Error('REGRESI: renderPerPelangganReport() tidak menunggu backfill selesai sebelum merender');

      mockBackfill();
      document.getElementById('lrPeriodeType').value = 'bulanan';
      document.getElementById('lrBulan').value = '2026-09';
      await renderLabaRugi();
      if (transactionsFullyLoaded !== true) throw new Error('REGRESI: renderLabaRugi() tidak memicu ensureAllTransactionsLoaded()');

      mockBackfill();
      document.getElementById('rankPeriodeType').value = 'bulanan';
      document.getElementById('rankBulan').value = '2026-09';
      await renderPeringkatPelanggan();
      if (transactionsFullyLoaded !== true) throw new Error('REGRESI: renderPeringkatPelanggan() tidak memicu ensureAllTransactionsLoaded()');

      mockBackfill();
      document.getElementById('rekapNamaInput').value = 'abid';
      await showRekapNamaSuggest();
      if (transactionsFullyLoaded !== true) throw new Error('REGRESI: showRekapNamaSuggest() tidak memicu ensureAllTransactionsLoaded()');

      mockBackfill();
      document.getElementById('rekapNamaInput').value = 'Abid';
      await searchRekapPelanggan();
      if (transactionsFullyLoaded !== true) throw new Error('REGRESI: searchRekapPelanggan() tidak memicu ensureAllTransactionsLoaded()');

      mockBackfill();
      window.html2canvas = async () => ({ width: 10, height: 10, toBlob: (cb) => cb(new Blob()) });
      document.getElementById('papanUnduhDari').value = '2019-01-01';
      document.getElementById('papanUnduhSampai').value = '2026-12-31';
      await downloadWorkBoardImage();
      if (transactionsFullyLoaded !== true) throw new Error('REGRESI: downloadWorkBoardImage() tidak memicu ensureAllTransactionsLoaded() untuk ekspor JPG rentang custom');
    } finally {
      sb.from = originalFrom;
      transactions = savedTransactions;
      transactionsWindowStart = savedWindowStart;
      transactionsFullyLoaded = savedFullyLoaded;
      window.html2canvas = originalHtml2canvas;
      outlets = savedOutlets; currentOutletId = savedCurrentOutletId; reportOutletFilter = savedReportOutletFilter;
      subscriptions = savedSubscriptions; allWorkUsage = savedAllWorkUsage;
    }
  });

  await step('renderReport()/renderHistory(): HANYA memicu backfill kalau bulan/filter tanggal yang dipilih mundur ke SEBELUM window (bukan tiap render) -- hemat fetch untuk pemakaian normal dalam window', async () => {
    const savedWindowStart = transactionsWindowStart;
    const savedFullyLoaded = transactionsFullyLoaded;
    const originalFrom = sb.from;
    const savedTransactions = transactions;
    const savedOutlets = outlets, savedCurrentOutletId = currentOutletId, savedReportOutletFilter = reportOutletFilter;
    const savedSubscriptions = subscriptions, savedAllWorkUsage = allWorkUsage;
    let fetchCount = 0;
    const oldRow = { id: 'window-old-1', kode: 'WOLD-1', nama: 'Lama', hp: '', tanggal: '2025-01-15',
      estimasi: null, items: [], diskon: 0, total: 1000, dp: 1000, status: 'lunas', lunas_at: '2025-01-15', catatan: '', work_status: 'selesai', outlet_id: null };
    try {
      outlets = []; currentOutletId = null; reportOutletFilter = '';
      subscriptions = []; allWorkUsage = [];
      transactions = [{ id: 'cur-1', kode: 'CUR-1', nama: 'Baru', hp: '', tanggal: '2026-09-05', items: [], diskon: 0, total: 1000, dp: 1000, status: 'lunas', catatan: '', outletId: null }];
      transactionsWindowStart = '2026-01-01';
      transactionsFullyLoaded = false;
      sb.from = (table) => {
        if (table !== 'transactions') return originalFrom(table);
        fetchCount++;
        const q = { select: () => q, eq: () => q, order: () => q, lt: () => q,
          range: (from) => Promise.resolve({ data: from === 0 ? [oldRow] : [], error: null }) };
        return q;
      };

      // Bulan di DALAM window -> tidak boleh fetch.
      document.getElementById('reportMonth').value = '2026-09';
      await renderReport();
      if (fetchCount !== 0) throw new Error('REGRESI: renderReport() memicu backfill untuk bulan yang masih di dalam window (pemborosan egress)');
      if (transactionsFullyLoaded !== false) throw new Error('transactionsFullyLoaded tidak boleh berubah untuk bulan dalam window');

      // Tanggal "Dari" Riwayat masih DI DALAM window -> tidak boleh fetch.
      document.getElementById('historyDariFilter').value = '2026-02-01';
      await renderHistory();
      if (fetchCount !== 0) throw new Error('REGRESI: renderHistory() memicu backfill untuk filter tanggal yang masih di dalam window');

      // Tanggal "Dari" Riwayat mundur ke SEBELUM window -> harus memicu backfill.
      document.getElementById('historyDariFilter').value = '2025-01-01';
      await renderHistory();
      if (fetchCount !== 1) throw new Error('REGRESI: renderHistory() tidak memicu backfill untuk filter tanggal sebelum window, got fetchCount=' + fetchCount);
      if (transactionsFullyLoaded !== true) throw new Error('transactionsFullyLoaded harus true setelah renderHistory() backfill');
      if (!transactions.some(x => x.id === 'window-old-1')) throw new Error('riwayat lama tidak ikut termuat setelah backfill lewat renderHistory()');
    } finally {
      document.getElementById('historyDariFilter').value = '';
      sb.from = originalFrom;
      transactions = savedTransactions;
      transactionsWindowStart = savedWindowStart;
      transactionsFullyLoaded = savedFullyLoaded;
      outlets = savedOutlets; currentOutletId = savedCurrentOutletId; reportOutletFilter = savedReportOutletFilter;
      subscriptions = savedSubscriptions; allWorkUsage = savedAllWorkUsage;
    }
  });

  await step('usageNotaTextWA() for bulanan customer stays on original kg-based branch', () => {
    const kgUsage = { id:'u3', tanggal:'2026-08-05', berat:5, catatan:'', type:'pemakaian', layananNama:'', qty:0, satuan:'', harga:0, subtotal:0 };
    const savedList = currentUsageList;
    currentUsageList = [kgUsage];
    const txt = usageNotaTextWA(kgUsage, bulananSub);
    currentUsageList = savedList;
    if (!txt.includes('CATATAN TRANSAKSI') || txt.includes('TEMPO')) throw new Error('bulanan nota text regressed: ' + txt.slice(0,80));
  });

  // --- Bug nyata dilaporkan user: Paket Bulanan punya 2 macam layanan (kg bulanan
  // + layanan tambahan). Cetak nota dari salah satu jenis harus tetap merangkum
  // riwayat jenis lainnya (sampai tanggal nota), bukan cuma jenisnya sendiri, dan
  // TIDAK boleh jatuh ke builder khusus Tempo (yang sama sekali tidak menyebut kg). ---
  await step('usageNotaTextWA()/buildUsageNotaPDFLines() untuk baris layanan_tambahan Paket Bulanan tetap merangkum riwayat kg (bug lintas-jenis)', () => {
    const savedList = currentUsageList;
    const kgUsage = { id:'kgu1', tanggal:'2026-09-03', berat:8, catatan:'', type:'pemakaian', layananNama:'', qty:0, satuan:'', harga:0, subtotal:0 };
    const extraUsage = { id:'exu1', tanggal:'2026-09-05', berat:0, catatan:'', type:'layanan_tambahan', layananNama:'Cuci Sepatu', qty:1, satuan:'pasang', harga:25000, subtotal:25000 };
    currentUsageList = [kgUsage, extraUsage];

    // Nota dicetak dari baris layanan tambahan (5 Sept) -- harus tetap kelihatan
    // timbangan kg bulanan (3 Sept) yang lebih tua, bukan hanya layanan tambahan itu sendiri.
    const txt = usageNotaTextWA(extraUsage, bulananSub);
    if (txt.includes('TEMPO')) throw new Error('nota Paket Bulanan tidak boleh jatuh ke builder Tempo: ' + txt.slice(0,120));
    if (!txt.includes('Cuci Sepatu')) throw new Error('baris "Timbangan Sekarang" (layanan tambahan) hilang: ' + txt);
    if (!txt.includes('8 kg')) throw new Error('riwayat kg bulanan (3 Sept) yang lebih tua tidak ikut masuk nota layanan tambahan: ' + txt);

    const L = buildUsageNotaPDFLines(extraUsage, bulananSub);
    const idx = L.findIndex(l => l.t === 'TIMBANGAN SEKARANG');
    if (idx === -1) throw new Error('header TIMBANGAN SEKARANG hilang di versi PDF');
    if (!L[idx+1].t.includes('Cuci Sepatu')) throw new Error('baris detail layanan tambahan hilang di versi PDF: ' + L[idx+1].t);
    if (!L.some(l => l.t.includes('8 kg'))) throw new Error('riwayat kg bulanan tidak ikut masuk versi PDF');

    // Sebaliknya: nota dari baris kg (3 Sept) TIDAK ikut layanan tambahan yang lebih baru (5 Sept) --
    // ini bukan bug, memang disengaja (cetak ulang nota lama tidak boleh ikut transaksi sesudahnya).
    const txtOld = usageNotaTextWA(kgUsage, bulananSub);
    if (txtOld.includes('Cuci Sepatu')) throw new Error('nota tanggal lama seharusnya TIDAK ikut layanan tambahan yang lebih baru');

    currentUsageList = savedList;
  });

  // --- Overpayment ("kelebihan bayar") scenario: DP 100rb, tagihan berjalan 33rb ---
  await step('refreshSubsDetail() computes lebihBayar=67rb when DP > total (100rb vs 33rb bill)', async () => {
    tempoSub.dp = 100000;
    currentSubscriptionId = 'sub-tempo-1';
    fakeUsageRows = [
      { id:'v1', tanggal:'2026-08-20', berat:0, catatan:'', type:'layanan_tambahan', layananNama:'Cuci Reguler', qty:1, satuan:'kg', harga:33000, subtotal:33000 },
    ].map(toDbRow);
    await openSubsDetail('sub-tempo-1');
    if (tempoSub._calc.lebihBayar !== 67000) throw new Error('expected lebihBayar 67000, got ' + tempoSub._calc.lebihBayar);
    if (tempoSub._calc.sisaBayar !== 0) throw new Error('expected sisaBayar 0, got ' + tempoSub._calc.sisaBayar);
    if (document.getElementById('sumLebihBayarRow').style.display !== 'flex') throw new Error('sumLebihBayarRow should be visible');
    const shown = document.getElementById('sumLebihBayar').textContent;
    if (!shown.includes('67.000') && !shown.includes('67,000')) throw new Error('sumLebihBayar wrong text: ' + shown);
    closeSubsDetail();
  });

  await step('subsInvoiceTextWA()/PDF show "Kelebihan Bayar" line with correct wording (not kembalian)', () => {
    const txt = subsInvoiceTextWA(tempoSub);
    if (!/Kelebihan Bayar : Rp67[.,]000 \(saldo untuk laundry berikutnya, bukan kembalian\)/.test(txt)) {
      throw new Error('missing/incorrect Kelebihan Bayar line in WA text: ' + txt);
    }
    const L = buildSubsInvoicePDFLines(tempoSub);
    const found = L.find(l => l.t && l.t.startsWith('Kelebihan Bayar'));
    if (!found) throw new Error('missing Kelebihan Bayar line in PDF lines');
    if (!found.t.includes('67.000') && !found.t.includes('67,000')) throw new Error('PDF Kelebihan Bayar wrong amount: ' + found.t);
  });

  await step('tempoUsageNotaTextWA()/PDF show "Kelebihan Bayar" line for a visit', () => {
    const usage = currentUsageList[0];
    const txt = usageNotaTextWA(usage, tempoSub);
    if (!txt.includes('Kelebihan Bayar : Rp67.000') && !txt.includes('Kelebihan Bayar : Rp67,000')) {
      throw new Error('missing Kelebihan Bayar in per-visit WA nota: ' + txt);
    }
    const L = buildUsageNotaPDFLines(usage, tempoSub);
    const found = L.find(l => l.t && l.t.includes('Kelebihan Bayar'));
    if (!found) throw new Error('missing Kelebihan Bayar in per-visit PDF nota');
  });

  await step('markSubsLunas() carries the 67rb overpayment forward as next-cycle DP', async () => {
    const originalConfirm = window.confirm;
    window.confirm = () => true;
    currentSubscriptionId = 'sub-tempo-1';
    await openSubsDetail('sub-tempo-1');
    await markSubsLunas();
    window.confirm = originalConfirm;
    if (tempoSub.dp !== 67000) throw new Error('expected carried-over dp 67000, got ' + tempoSub.dp);
    if (currentUsageList.length !== 0) throw new Error('expected usage list cleared after settlement');
    const lastTx = transactions[transactions.length - 1];
    if (!lastTx || lastTx.total !== 33000 || lastTx.dp !== 33000) {
      throw new Error('expected settlement transaction of exactly the 33000 bill, got ' + JSON.stringify(lastTx));
    }
    if (lastTx.lunasAt !== lastTx.tanggal) throw new Error('REGRESI (audit 9-10 Okt 2026, Opsi A): transaksi settlement markSubsLunas() harus set lunasAt = tanggal settlement-nya (hari ini), got lunasAt=' + lastTx.lunasAt + ' tanggal=' + lastTx.tanggal);
    closeSubsDetail();
  });

  await step('Grid Pelanggan Paket & Tempo: kotak per pelanggan, baterai kuota berisi persen, nominal tagihan, biru langit = lunas / biru cerah = belum lunas', async () => {
    const savedSubs = subscriptions, savedUsage = allWorkUsage, savedTempoTotal = tempoSub.tempoTotal, savedDp = tempoSub.dp;
    const savedFilter = document.getElementById('subsFilterStatus').value;
    try {
      document.getElementById('subsFilterStatus').value = 'semua';
      document.getElementById('subsSearchInput').value = '';
      document.getElementById('subsFilterTipe').value = 'semua';
      tempoSub.tempoTotal = 100000; tempoSub.dp = 100000;
      const base = { hp:'', status:'aktif', tanggalMulai:'2026-12-01', tanggalSelesai:'2099-12-31', transactionId:null, lunasAt:null, saldoSebelumnya:0, hargaLebihKg:8000 };
      subscriptions = [
        { ...base, id:'g1', nama:'Gridbelum', paketNama:'Paket 30kg', hargaPaket:450000, kuotaKg:30, terpakai:15, statusBayar:'belum', dp:100000 },
        { ...base, id:'g2', nama:'Gridlunas', paketNama:'Paket 50kg', hargaPaket:150000, kuotaKg:50, terpakai:25, statusBayar:'lunas', dp:150000 },
        tempoSub
      ];
      allWorkUsage = [];
      renderSubscriptions();
      const tiles = [...document.querySelectorAll('#subscriptionList .subs-tile')];
      if (tiles.length !== 3) throw new Error('harus ada 3 kotak grid, got ' + tiles.length);
      const urutan = tiles.map(x => x.querySelector('.subs-tile-name').textContent);
      if (urutan.join('|') !== 'Budi Tempo|Gridbelum|Gridlunas') throw new Error('grid harus urut abjad menurut nama, got: ' + urutan.join('|'));
      if (getComputedStyle(document.getElementById('subscriptionList')).display !== 'grid') throw new Error('daftar paket harus display:grid');
      const kolom = getComputedStyle(document.getElementById('subscriptionList')).gridTemplateColumns.split(' ').length;
      if (kolom !== 3) throw new Error('grid harus 3 kolom mendatar, got ' + kolom);
      const byName = n => tiles.find(x => x.textContent.includes(n));
      const belum = byName('Gridbelum'), lunas = byName('Gridlunas'), tempo = byName('Budi Tempo');
      if (!belum.classList.contains('belum') || !lunas.classList.contains('lunas')) throw new Error('kelas warna belum/lunas salah');
      if (!tempo.classList.contains('lunas')) throw new Error('tempo yang tagihannya sudah tertutup DP harus biru langit (lunas)');
      if (belum.querySelector('.subs-battery-pct').textContent !== '50%') throw new Error('baterai harus menulis 50%, got ' + belum.querySelector('.subs-battery-pct').textContent);
      if (belum.querySelector('.subs-battery-fill').style.width !== '50%') throw new Error('lebar isi baterai harus 50%');
      if (!belum.querySelector('.subs-tile-money').textContent.replace(/\s/g,'').includes('450.000')) throw new Error('nominal tagihan harus tampil: ' + belum.querySelector('.subs-tile-money').textContent);
      if (!belum.querySelector('.subs-tile-sisa').textContent.replace(/\s/g,'').includes('350.000')) throw new Error('sisa bayar harus 350.000');
      if (!tempo.querySelector('.subs-battery.none')) throw new Error('Tempo tidak punya kuota -> tidak boleh ada baterai');
      const sejak = tempo.querySelector('.subs-battery.none').textContent;
      if (!sejak.startsWith('Sejak ') || !sejak.includes('2026')) throw new Error('Tempo harus menampilkan "Sejak <tanggal mulai>" sebagai ganti baterai, got: ' + sejak);
      if (tempo.textContent.includes('Tanpa kuota')) throw new Error('tulisan Tanpa kuota harus sudah diganti');
      const bgBelum = getComputedStyle(belum).backgroundColor, bgLunas = getComputedStyle(lunas).backgroundColor;
      if (bgBelum === bgLunas) throw new Error('warna belum lunas dan lunas harus beda');
      if (typeof tempoSejakTanggal !== 'function' || tempoSejakTanggal({ lunasAt:'2026-12-10', tanggalMulai:'2026-01-05' }) !== '2026-12-10' || tempoSejakTanggal({ lunasAt:null, tanggalMulai:'2026-01-05' }) !== '2026-01-05') throw new Error('tempoSejakTanggal harus pakai tanggal penutupan siklus (lunasAt), fallback tanggal daftar');
      const savedLunasAt = tempoSub.lunasAt; tempoSub.lunasAt = '2026-12-10'; renderSubscriptions();
      const sejak2 = [...document.querySelectorAll('#subscriptionList .subs-tile')].find(x => x.textContent.includes('Budi Tempo')).querySelector('.subs-battery.none').textContent;
      tempoSub.lunasAt = savedLunasAt;
      if (!sejak2.includes('10') || !/des|dec/i.test(sejak2)) throw new Error('Sejak harus mengikuti tanggal siklus baru (10 Des), got: ' + sejak2);
      belum.click();
      await new Promise(r => setTimeout(r, 50));
      if (currentSubscriptionId !== 'g1') throw new Error('klik kotak harus membuka detail pelanggan, got ' + currentSubscriptionId);
      closeSubsDetail();
    } finally {
      subscriptions = savedSubs; allWorkUsage = savedUsage; tempoSub.tempoTotal = savedTempoTotal; tempoSub.dp = savedDp;
      document.getElementById('subsFilterStatus').value = savedFilter;
      renderSubscriptions();
    }
  });

  await step('Tombol tutup detail paket melayang di dasar (sticky) & tanggal mengikuti bahasa (EN: Dec, ID: Des)', () => {
    const modal = document.querySelector('#subsDetailModal .modal');
    const btn = modal.querySelector('.modal-close-float');
    if (!btn) throw new Error('tombol tutup melayang tidak ada');
    if (btn !== modal.lastElementChild) throw new Error('tombol tutup harus elemen terakhir di .modal supaya sticky di dasar');
    if (getComputedStyle(btn).position !== 'sticky') throw new Error('tombol tutup harus position:sticky, got ' + getComputedStyle(btn).position);
    if (modal.querySelectorAll('.modal-close').length !== 1) throw new Error('hanya boleh satu tombol tutup di modal detail paket');
    if (typeof dateLocale !== 'function') throw new Error('dateLocale() tidak ada');
    const saved = currentLang;
    try {
      currentLang = 'en';
      if (!/Dec/.test(fmtDate('2026-12-14')) || /Des/.test(fmtDate('2026-12-14'))) throw new Error('EN harus Dec, got ' + fmtDate('2026-12-14'));
      currentLang = 'id';
      if (!/Des/.test(fmtDate('2026-12-14'))) throw new Error('ID harus Des, got ' + fmtDate('2026-12-14'));
    } finally { currentLang = saved; }
  });

  await step('Tombol + melayang di Detail Paket: sticky di atas tombol ✕, tidak tumpang tindih, dan lompat+fokus ke kolom Tanggal dan kalender langsung terbuka (Bulanan & Tempo)', () => {
    const modalBg = document.getElementById('subsDetailModal');
    const modal = modalBg.querySelector('.modal');
    const add = document.getElementById('subsFabAdd');
    const close = modal.querySelector('.modal-close-float');
    if (!add) throw new Error('tombol + melayang tidak ada');
    if (getComputedStyle(add).position !== 'sticky') throw new Error('tombol + harus position:sticky, got ' + getComputedStyle(add).position);
    if (add.nextElementSibling !== close || close !== modal.lastElementChild) throw new Error('urutan harus: tombol + lalu tombol ✕ sebagai elemen terakhir');
    if (modal.querySelectorAll('.modal-close').length !== 1) throw new Error('tombol + tidak boleh memakai class modal-close');
    const kg = document.getElementById('subsUsageKgSection');
    const savedDisplay = kg.style.display;
    modalBg.classList.add('show');
    try {
      const a = add.getBoundingClientRect(), c = close.getBoundingClientRect();
      if (a.width < 40 || a.bottom > c.top) throw new Error('tombol + harus di atas ✕ tanpa tumpang tindih, + bottom=' + a.bottom + ' ✕ top=' + c.top);
      if (a.bottom > window.innerHeight || a.top < 0) throw new Error('tombol + harus terlihat di dalam layar');
      const tgB = document.getElementById('usageTanggal'), tgT = document.getElementById('extraTanggal');
      let picks = [];
      tgB.showPicker = () => { picks.push('B'); };
      tgT.showPicker = () => { picks.push('T'); };
      try {
        kg.style.display = 'block';
        scrollToUsageEntry();
        if (document.activeElement.id !== 'usageTanggal') throw new Error('Paket Bulanan harus fokus ke kolom Tanggal, got ' + document.activeElement.id);
        kg.style.display = 'none';
        scrollToUsageEntry();
        if (document.activeElement.id !== 'extraTanggal') throw new Error('Tempo harus fokus ke kolom Tanggal, got ' + document.activeElement.id);
        if (picks.join('') !== 'BT') throw new Error('kalender harus dibuka tepat 1x per tombol (Bulanan lalu Tempo), got ' + picks.join(','));
      } finally { delete tgB.showPicker; delete tgT.showPicker; }
      document.activeElement.blur();
    } finally {
      kg.style.display = savedDisplay;
      modalBg.classList.remove('show');
    }
  });

  await step('Kunci AI Agent: kotak ada (owner-only), daftar kunci aktif di-escape, buat kunci menampilkan kunci sekali, cabut memanggil RPC', async () => {
    const tile = [...document.querySelectorAll('.settings-tile')].find(b => /Kunci AI Agent/.test(b.textContent));
    if (!tile || !tile.classList.contains('owner-only')) throw new Error('tile Kunci AI Agent harus ada dan owner-only');
    const origRpc = sb.rpc, origFrom = sb.from, savedOwner = shopOwnerId, origConfirm = window.confirm;
    const rpcCalls = [];
    const future = new Date(Date.now() + 86400000 * 30).toISOString();
    const past = new Date(Date.now() - 86400000).toISOString();
    const rows = [
      { id: 'k1', nama: '<img src=x onerror=window.__xss=1>', scope: 'read', key_prefix: 'dla_ab12', expires_at: future, revoked_at: null, last_used_at: null },
      { id: 'k2', nama: 'kedaluwarsa', scope: 'read', key_prefix: 'dla_zz99', expires_at: past, revoked_at: null, last_used_at: null },
      { id: 'k3', nama: 'dicabut', scope: 'read', key_prefix: 'dla_cc33', expires_at: future, revoked_at: past, last_used_at: null }
    ];
    try {
      shopOwnerId = 'owner-dummy';
      const q = { select(){ return q; }, eq(){ return q; }, order(){ return q; }, limit(){ return Promise.resolve({ data: rows, error: null }); } };
      sb.from = (tbl) => tbl === 'agent_keys' ? q : origFrom.call(sb, tbl);
      sb.rpc = async (fn, args) => { rpcCalls.push([fn, args]); return fn === 'agent_create_key' ? { data: [{ id: 'k9', key: 'dla_' + 'f0'.repeat(24), expires_at: future }], error: null } : { data: null, error: null }; };
      window.confirm = () => true;
      await loadAgentKeys();
      const list = document.getElementById('agentKeyList');
      if (list.querySelectorAll('[data-agent-key-id]').length !== 1) throw new Error('hanya kunci aktif (tidak dicabut/kedaluwarsa) yang tampil');
      if (list.querySelector('img') || window.__xss) throw new Error('nama kunci harus di-escape (XSS)');
      document.getElementById('agentKeyNama').value = 'Claude laptop';
      await createAgentKey();
      const c = rpcCalls.find(x => x[0] === 'agent_create_key');
      if (!c || c[1].p_scope !== 'read' || c[1].p_nama !== 'Claude laptop') throw new Error('agent_create_key harus dipanggil dengan scope read');
      if (!/^dla_[0-9a-f]{48}$/.test(document.getElementById('agentKeyNewValue').textContent)) throw new Error('kunci baru harus tampil');
      await revokeAgentKey('k1');
      if (!rpcCalls.some(x => x[0] === 'agent_revoke_key' && x[1].p_id === 'k1')) throw new Error('agent_revoke_key harus dipanggil');
      if (document.getElementById('agentKeyNewValue').textContent !== '') throw new Error('kunci baru harus disembunyikan setelah cabut');
      document.getElementById('agentKeyNama').value = '   ';
      const before = rpcCalls.length; await createAgentKey();
      if (rpcCalls.length !== before) throw new Error('nama kosong tidak boleh memanggil RPC');
    } finally { sb.rpc = origRpc; sb.from = origFrom; shopOwnerId = savedOwner; window.confirm = origConfirm; delete window.__xss; }
  });

  await step('Halaman landing publik: harga di halaman, JSON-LD, llms.txt, dan index.html SAMA dengan SUBSCRIPTION_PLANS (tidak boleh beda)', async () => {
    const [landing, llms, indexHtml] = await Promise.all(['aplikasi-kasir-laundry.html', 'llms.txt', 'index.html'].map(f => fetch(f).then(r => r.text())));
    for (const [key, p] of Object.entries(SUBSCRIPTION_PLANS)) {
      const idr = 'Rp ' + p.harga.toLocaleString('id-ID');
      if (!landing.includes(idr)) throw new Error('landing page harus memuat ' + idr + ' (' + key + ')');
      if (!llms.includes(idr)) throw new Error('llms.txt harus memuat ' + idr + ' (' + key + ')');
      if (!landing.includes('"price": "' + p.harga + '"') && !landing.includes('"price":"' + p.harga + '"')) throw new Error('JSON-LD landing harus memuat price ' + p.harga);
      if (!indexHtml.includes('"price":"' + p.harga + '"')) throw new Error('JSON-LD index.html harus memuat price ' + p.harga);
    }
    const lds = [...landing.matchAll(/ld\+json">(.*?)<\/script>/gs)].map(m => JSON.parse(m[1]));
    if (lds.length !== 2) throw new Error('landing harus punya 2 blok JSON-LD (SoftwareApplication + FAQPage)');
    if (!/30 hari/.test(landing)) throw new Error('landing harus menyebut trial 30 hari');
  });

  await step('focusFieldAndOpen(): kolom tanggal -> fokus + showPicker 1x; kolom teks/angka -> fokus saja; null -> false', () => {
    const mk = (type) => { const el = document.createElement('input'); el.type = type; document.body.appendChild(el); return el; };
    const made = [];
    try {
      let n = 0;
      const d = mk('date'); made.push(d); d.showPicker = () => { n++; };
      if (focusFieldAndOpen(d) !== true || document.activeElement !== d || n !== 1) throw new Error('date: harus fokus & showPicker 1x, n=' + n);
      for (const ty of ['text', 'number']) {
        const el = mk(ty); made.push(el); let c = 0; el.showPicker = () => { c++; };
        if (focusFieldAndOpen(el) !== true || document.activeElement !== el || c !== 0) throw new Error(ty + ': harus fokus tanpa showPicker');
      }
      if (focusFieldAndOpen(null) !== false) throw new Error('null harus false');
    } finally { made.forEach(e => e.remove()); }
  });

  await step('Tombol + melayang Transaksi Baru: tampil hanya di tab Transaksi & Riwayat, fixed di atas tabbar, dan fabNewTransaction() membuka formulir kosong', () => {
    const fab = document.getElementById('fabNewTrx');
    if (!fab) throw new Error('tombol + melayang tab Transaksi tidak ada');
    const savedTab = currentTabName, savedEditing = editingTransactionId;
    try {
      switchTab('baru');
      if (!fab.classList.contains('show') || !document.body.classList.contains('fab-on')) throw new Error('harus tampil di tab Transaksi');
      if (getComputedStyle(fab).position !== 'fixed') throw new Error('harus position:fixed, got ' + getComputedStyle(fab).position);
      const f = fab.getBoundingClientRect(), tb = document.querySelector('.tabbar').getBoundingClientRect();
      if (f.bottom > tb.top) throw new Error('tombol + tidak boleh menutupi tabbar, fab bottom=' + f.bottom + ' tabbar top=' + tb.top);
      if (f.right > window.innerWidth || f.left < 0) throw new Error('tombol + harus di dalam lebar layar');
      switchTab('riwayat');
      if (!fab.classList.contains('show')) throw new Error('harus tampil di tab Riwayat');
      for (const tab of ['laporan', 'paket', 'papan']) {
        switchTab(tab);
        if (fab.classList.contains('show') || document.body.classList.contains('fab-on')) throw new Error('harus tersembunyi di tab ' + tab);
        if (getComputedStyle(fab).display !== 'none') throw new Error('display harus none di tab ' + tab);
      }
      switchTab('pengeluaran');
      if (fab.classList.contains('show') || getComputedStyle(fab).display !== 'none') throw new Error('tombol hijau Transaksi harus tersembunyi di tab Pengeluaran');
      switchTab('riwayat');
      editingTransactionId = 'trx-edit-dummy';
      fabNewTransaction();
      if (currentTabName !== 'baru') throw new Error('harus pindah ke tab Transaksi, got ' + currentTabName);
      if (editingTransactionId !== null) throw new Error('mode edit harus dibatalkan');
      if (document.getElementById('inNama').value !== '') throw new Error('formulir harus kosong setelah keluar dari mode edit');
      if (document.activeElement.id !== 'inNama') throw new Error('harus fokus ke kolom Nama Pelanggan, got ' + document.activeElement.id);
    } finally {
      editingTransactionId = savedEditing;
      switchTab(savedTab);
    }
  });

  await step('Pengeluaran: bilah tab horizontal (bukan rel fixed) selebar penuh, tombol Kelola Kategori beda dari tab Per Kategori, kartu Periode otomatis memperbarui tanpa tombol Tampilkan', () => {
    const view = document.getElementById('view-pengeluaran');
    const rail = view.querySelector('.exp-rail');
    if (getComputedStyle(rail).position === 'fixed') throw new Error('bilah tab tidak boleh lagi position:fixed (menyempitkan form)');
    const btns = [...rail.querySelectorAll('.exp-rail-btn')];
    if (btns.length !== 5) throw new Error('harus 5 tombol tab, got ' + btns.length);
    const labels = btns.map(b => b.textContent.replace(/\s+/g, ' ').trim());
    if (!labels.some(l => l.includes('Per Kategori')) || !labels.some(l => l.includes('Per Bulan')) || !labels.some(l => l.includes('Per Toko'))) throw new Error('label tab harus Per Kategori/Per Bulan/Per Toko: ' + labels.join(' | '));
    const top = btns.map(b => Math.round(b.getBoundingClientRect().top));
    if (new Set(top).size !== 1) throw new Error('kelima tab harus satu baris sejajar: ' + top.join(','));
    const saved = expenses;
    try {
      showExpenseTab('catat');
      const card = view.querySelector('.exp-panel[data-sub="catat"] .card').getBoundingClientRect();
      const railR = rail.getBoundingClientRect();
      if (card.left > railR.left + 2) throw new Error('kartu form harus selebar bilah tab (tidak digeser ke kanan oleh rel), card.left=' + card.left + ' rail.left=' + railR.left);
      const acts = [...view.querySelectorAll('.exp-form-actions button')].map(b => b.textContent.trim());
      if (acts.length !== 2 || !acts[0].includes('Kelola Kategori') || !acts[1].includes('Katalog Barang')) throw new Error('tombol di atas form harus Kelola Kategori & Katalog Barang: ' + acts.join(' | '));
      const jum = view.querySelector('.exp-jumlah');
      if (!jum || !jum.textContent.includes('Qty')) throw new Error('kotak Jumlah harus menjelaskan Qty x Harga');
      if (view.innerHTML.includes('>Tampilkan</button>')) throw new Error('tombol Tampilkan di kartu Periode harus dihapus (otomatis memperbarui)');
      // ganti periode -> daftar langsung ikut berubah tanpa menekan tombol apa pun
      expenses = [
        { id:'p1', tanggal:'2026-08-05', nama:'Gas A', qty:1, satuan:'pcs', harga:20000, jumlah:20000, kategori:'Gas', catatan:'', toko:'', outletId:null },
        { id:'p2', tanggal:'2026-09-05', nama:'Gas B', qty:1, satuan:'pcs', harga:30000, jumlah:30000, kategori:'Gas', catatan:'', toko:'', outletId:null },
      ];
      showExpenseTab('riwayat');
      document.getElementById('expPeriodeType').value = 'bulanan';
      toggleExpPeriodeFields();
      const bln = document.getElementById('expBulan');
      bln.value = '2026-08'; bln.dispatchEvent(new Event('change', { bubbles:true }));
      if (document.getElementById('expStCount').textContent !== '1' || !document.getElementById('expenseList').textContent.includes('Gas A')) throw new Error('mengganti bulan harus langsung menampilkan Agustus saja');
      bln.value = '2026-09'; bln.dispatchEvent(new Event('change', { bubbles:true }));
      if (!document.getElementById('expenseList').textContent.includes('Gas B') || document.getElementById('expenseList').textContent.includes('Gas A')) throw new Error('mengganti bulan harus langsung menampilkan September saja');
      document.getElementById('expTahun').value = '2026';
      const typ = document.getElementById('expPeriodeType');
      typ.value = 'tahunan'; typ.dispatchEvent(new Event('change', { bubbles:true }));
      if (document.getElementById('expStCount').textContent !== '2') throw new Error('ganti ke Per Tahun harus langsung menghitung 2 catatan, got ' + document.getElementById('expStCount').textContent);
      if (!document.getElementById('expPeriodCard').textContent.includes('Pilih Tahun')) throw new Error('kolom tahun harus tampil');
    } finally {
      expenses = saved;
      document.getElementById('expPeriodeType').value = 'bulanan'; toggleExpPeriodeFields();
      showExpenseTab('catat');
    }
  });

  await step('Tombol + biru muda di tab Pengeluaran: tampil hanya di tab Pengeluaran, warna beda dari hijau Transaksi, fixed di atas tabbar, dan fabNewExpense() membuka Catat dengan formulir kosong', () => {
    const fab = document.getElementById('fabNewExp'), fabTrx = document.getElementById('fabNewTrx');
    if (!fab) throw new Error('tombol + Pengeluaran tidak ada');
    const savedTab = currentTabName, savedEditing = editingExpenseId, saved = expenses;
    try {
      switchTab('pengeluaran');
      if (!fab.classList.contains('show') || !document.body.classList.contains('fab-on')) throw new Error('harus tampil di tab Pengeluaran');
      if (fabTrx.classList.contains('show')) throw new Error('tombol hijau Transaksi harus tersembunyi di tab Pengeluaran');
      if (getComputedStyle(fab).position !== 'fixed') throw new Error('harus position:fixed');
      const cFab = getComputedStyle(fab).backgroundColor;
      fabTrx.classList.add('show'); const cTrx = getComputedStyle(fabTrx).backgroundColor; fabTrx.classList.remove('show');
      if (cFab === cTrx) throw new Error('warna tombol Pengeluaran harus beda dari tombol Transaksi, sama-sama ' + cFab);
      const m = cFab.match(/\d+/g).map(Number);
      if (!(m[2] > m[0] && m[2] >= 200 && m[1] >= 140)) throw new Error('warna harus biru muda (B tinggi, G sedang-tinggi), got ' + cFab);
      const f = fab.getBoundingClientRect(), tb = document.querySelector('.tabbar').getBoundingClientRect();
      if (f.bottom > tb.top) throw new Error('tombol + tidak boleh menutupi tabbar');
      for (const tab of ['baru', 'riwayat', 'laporan', 'paket', 'papan']) {
        switchTab(tab);
        if (fab.classList.contains('show') || getComputedStyle(fab).display !== 'none') throw new Error('tombol Pengeluaran harus tersembunyi di tab ' + tab);
      }
      switchTab('pengeluaran');
      expenses = [{ id:'fe1', tanggal:'2026-08-01', nama:'Gas', qty:1, satuan:'pcs', harga:20000, jumlah:20000, kategori:'Gas', catatan:'', toko:'', outletId:null }];
      showExpenseTab('riwayat');
      editExpense('fe1');
      if (editingExpenseId !== 'fe1') throw new Error('prasyarat: harus dalam mode edit');
      showExpenseTab('riwayat');
      const tglEl = document.getElementById('expTanggal');
      let pickerCalls = 0;
      tglEl.showPicker = () => { pickerCalls++; };
      try { fabNewExpense(); } finally { delete tglEl.showPicker; }
      if (pickerCalls !== 1) throw new Error('kalender tanggal harus langsung dibuka lewat showPicker() tepat 1x, got ' + pickerCalls);
      if (editingExpenseId !== null) throw new Error('mode edit harus dibatalkan');
      if (document.getElementById('expNama').value !== '') throw new Error('formulir harus kosong setelah keluar dari mode edit');
      const panel = document.querySelector('#view-pengeluaran .exp-panel[data-sub="catat"]');
      if (!panel.classList.contains('active')) throw new Error('harus membuka halaman Catat');
      if (document.activeElement.id !== 'expTanggal') throw new Error('harus fokus ke kolom Tanggal, got ' + document.activeElement.id);
    } finally {
      cancelExpenseEdit(); editingExpenseId = savedEditing; expenses = saved;
      showExpenseTab('catat'); switchTab(savedTab);
    }
  });

  await step('subsSisaHariInfo(): sisa hari masa aktif Paket Bulanan (hari terakhir = 0, lewat = negatif, <=3 hari = urgent) dan tampil di kotak grid', () => {
    const c = (sel, now) => subsSisaHariInfo(sel, now);
    const a = c('2026-12-31', '2026-12-17');
    if (a.n !== 14 || a.text !== 'Sisa 14 hari' || a.urgent) throw new Error('14 hari salah: ' + JSON.stringify(a));
    const b = c('2026-12-18', '2026-12-17');
    if (b.n !== 1 || b.text !== 'Sisa 1 hari' || !b.urgent) throw new Error('1 hari salah: ' + JSON.stringify(b));
    const d = c('2026-12-17', '2026-12-17');
    if (d.n !== 0 || d.text !== 'Hari terakhir' || !d.urgent) throw new Error('hari terakhir salah: ' + JSON.stringify(d));
    const e = c('2026-12-14', '2026-12-17');
    if (e.n !== -3 || e.text !== 'Lewat 3 hari' || !e.urgent) throw new Error('lewat salah: ' + JSON.stringify(e));
    const f = c('2027-03-01', '2027-02-27');
    if (f.n !== 2) throw new Error('lintas akhir Februari (2027 bukan kabisat) harus 2 hari, got ' + f.n);
    const savedSubs = subscriptions, savedUsage = allWorkUsage;
    const savedFilter = document.getElementById('subsFilterStatus').value;
    try {
      document.getElementById('subsFilterStatus').value = 'semua';
      document.getElementById('subsSearchInput').value = '';
      document.getElementById('subsFilterTipe').value = 'semua';
      const besok = new Date(Date.now() + 2 * 86400000).toISOString().slice(0, 10);
      subscriptions = [{ id:'h1', nama:'Hariuji', hp:'', paketNama:'Paket 30kg', hargaPaket:100000, hargaLebihKg:0, kuotaKg:30, terpakai:5, tanggalMulai:'2026-12-01', tanggalSelesai:besok, status:'aktif', statusBayar:'belum', dp:0, transactionId:null, lunasAt:null, saldoSebelumnya:0 }];
      allWorkUsage = [];
      renderSubscriptions();
      const el = document.querySelector('#subscriptionList .subs-tile-days');
      if (!el || !/^Sisa [123] hari$|^Hari terakhir$/.test(el.textContent)) throw new Error('kotak Bulanan harus menampilkan sisa hari, got: ' + (el && el.textContent));
      if (!el.classList.contains('urgent')) throw new Error('<=3 hari harus ditandai urgent');
      subscriptions = [tempoSub];
      renderSubscriptions();
      if (document.querySelector('#subscriptionList .subs-tile-days')) throw new Error('Tempo tidak punya masa aktif -> tidak boleh ada sisa hari');
    } finally {
      subscriptions = savedSubs; allWorkUsage = savedUsage;
      document.getElementById('subsFilterStatus').value = savedFilter;
      renderSubscriptions();
    }
  });

  await step('tambahSubsDP(): pembayaran dicicil dijumlahkan otomatis (bukan menimpa); input kosong/0 ditolak; saveSubsDP() tetap menimpa sebagai koreksi', async () => {
    const savedDp = tempoSub.dp, savedRows = fakeUsageRows, savedList = currentUsageList.slice();
    try {
      currentSubscriptionId = 'sub-tempo-1';
      fakeUsageRows = [];
      tempoSub.dp = 286000;
      const inp = document.getElementById('subsTambahDPInput');
      inp.value = '2000000';
      await tambahSubsDP();
      if (tempoSub.dp !== 2286000) throw new Error('DP harus 286000 + 2000000 = 2286000, got ' + tempoSub.dp);
      if (inp.value !== '') throw new Error('kolom tambah DP harus dikosongkan setelah berhasil');
      if (document.getElementById('subsDPInput').value !== '2286000') throw new Error('kolom koreksi total harus ikut menampilkan total terbaru');
      inp.value = '0'; await tambahSubsDP();
      inp.value = ''; await tambahSubsDP();
      inp.value = '-500'; await tambahSubsDP();
      if (tempoSub.dp !== 2286000) throw new Error('input 0/kosong/negatif tidak boleh mengubah DP, got ' + tempoSub.dp);
      inp.value = '50000'; await tambahSubsDP();
      if (tempoSub.dp !== 2336000) throw new Error('cicilan ketiga harus menjumlah jadi 2336000, got ' + tempoSub.dp);
      document.getElementById('subsDPInput').value = '100000';
      await saveSubsDP();
      if (tempoSub.dp !== 100000) throw new Error('saveSubsDP() harus menimpa total (koreksi), got ' + tempoSub.dp);
      inp.value = '99999999999'; await tambahSubsDP();
      if (tempoSub.dp !== 100000) throw new Error('total DP melebihi batas atas harus ditolak, got ' + tempoSub.dp);
    } finally {
      tempoSub.dp = savedDp; fakeUsageRows = savedRows; currentUsageList = savedList;
    }
  });

  await step('Tutup Paket (Paket Bulanan): tombol hanya tampil saat LUNAS, menutup -> hilang dari daftar Aktif, bisa Buka Kembali; Tempo tidak punya tombol', async () => {
    const originalConfirm = window.confirm, originalFrom = sb.from;
    const savedSub = { sb: bulananSub.statusBayar, st: bulananSub.status }, savedSubs = subscriptions.slice(), savedId = currentSubscriptionId;
    const savedRows = fakeUsageRows, savedList = currentUsageList.slice();
    window.confirm = () => true;
    let updates = [];
    try {
      sb.from = (table) => {
        if (table === 'subscriptions') {
          const q = { update: (row) => { updates.push(row); return q; }, eq: () => q, select: () => q, then: (resolve) => resolve({ data: null, error: null }) };
          return q;
        }
        return originalFrom(table);
      };
      fakeUsageRows = [];
      const vis = () => { const el = document.getElementById('subsFilterStatus'); el.value = 'semua'; const c = (id) => document.getElementById(id).style.display; return { tutup: c('btnTutupPaket'), buka: c('btnBukaPaket') }; };
      bulananSub.status = 'aktif'; bulananSub.statusBayar = 'belum';
      await openSubsDetail('sub-bulanan-1');
      if (vis().tutup !== 'none') throw new Error('Tutup Paket tidak boleh tampil sebelum lunas');
      bulananSub.statusBayar = 'lunas';
      await refreshSubsDetail();
      if (vis().tutup === 'none') throw new Error('Tutup Paket harus tampil saat paket lunas');
      await tutupPaketBulanan();
      if (bulananSub.status !== 'selesai' || !updates.some(u => u.status === 'selesai')) throw new Error('status harus jadi selesai & tersimpan');
      if (vis().buka === 'none' || vis().tutup !== 'none') throw new Error('setelah ditutup: Buka Kembali tampil, Tutup Paket sembunyi');
      // daftar Aktif: pakai tanggal hari ini yang masuk periode paket supaya hanya status yang membedakan
      const savedStart = bulananSub.tanggalMulai, savedEnd = bulananSub.tanggalSelesai;
      bulananSub.tanggalMulai = '2000-01-01'; bulananSub.tanggalSelesai = '2999-12-31';
      document.getElementById('subsFilterStatus').value = 'aktif'; document.getElementById('subsFilterTipe').value = 'semua'; document.getElementById('subsSearchInput').value = '';
      renderSubscriptions();
      if (document.getElementById('subscriptionList').textContent.includes('Sari Bulanan')) throw new Error('paket ditutup tidak boleh muncul di daftar Aktif');
      await bukaKembaliPaketBulanan();
      if (bulananSub.status !== 'aktif') throw new Error('Buka Kembali harus mengembalikan status aktif');
      renderSubscriptions();
      if (!document.getElementById('subscriptionList').textContent.includes('Sari Bulanan')) throw new Error('paket dibuka kembali harus muncul lagi di Aktif');
      bulananSub.tanggalMulai = savedStart; bulananSub.tanggalSelesai = savedEnd;
      currentSubscriptionId = 'sub-tempo-1';
      await refreshSubsDetail();
      if (vis().tutup !== 'none') throw new Error('Tempo tidak boleh punya tombol Tutup Paket');
    } finally {
      window.confirm = originalConfirm; sb.from = originalFrom;
      bulananSub.statusBayar = savedSub.sb; bulananSub.status = savedSub.st; subscriptions = savedSubs; currentSubscriptionId = savedId;
      fakeUsageRows = savedRows; currentUsageList = savedList;
      document.getElementById('subsFilterStatus').value = 'aktif'; renderSubscriptions();
    }
  });

  await step('tutupTempoPindahSisa(): sisa belum lunas dipindah ke Tempo baru -- transaksi lama sebesar kas masuk saja, sisa jadi tagihan awal siklus baru dan baru masuk omset saat dilunasi (tidak dobel)', async () => {
    const originalConfirm = window.confirm;
    const savedSub = { dp:tempoSub.dp, saldo:tempoSub.saldoSebelumnya, sb:tempoSub.statusBayar, la:tempoSub.lunasAt, ti:tempoSub.transactionId, tt:tempoSub.tempoTotal, tc:tempoSub.tempoCount };
    const savedFull = transactionsFullyLoaded, savedTx = transactions.slice(), savedRows = fakeUsageRows, savedList = currentUsageList.slice(), savedWork = allWorkUsage.slice();
    window.confirm = () => true;
    try {
      currentSubscriptionId = 'sub-tempo-1';
      const mk = (id, sub) => toDbRow({ id, tanggal:'2026-12-01', berat:0, catatan:'', type:'layanan_tambahan', layananNama:'Cuci Setrika', qty:1, satuan:'kg', harga:sub, subtotal:sub });
      fakeUsageRows = [mk('pk-1', 60000), mk('pk-2', 40000)];
      tempoSub.dp = 70000; tempoSub.saldoSebelumnya = 0; tempoSub.statusBayar = 'belum';
      await openSubsDetail('sub-tempo-1');
      if (document.getElementById('btnTutupPindahSisa').style.display === 'none') throw new Error('tombol Tutup & Pindahkan Sisa harus tampil saat ada DP tapi masih ada sisa');
      await tutupTempoPindahSisa();
      const tx = transactions[transactions.length - 1];
      if (!tx || tx.total !== 70000 || tx.dp !== 70000 || tx.status !== 'lunas') throw new Error('transaksi penutup harus sebesar kas masuk 70000 lunas, got ' + JSON.stringify(tx));
      const sumItems = tx.items.reduce((a, it) => a + it.subtotal, 0);
      if (sumItems !== tx.total) throw new Error('jumlah item harus sama dengan total, got ' + sumItems + ' vs ' + tx.total);
      if (!tx.items.some(it => it.subtotal === -30000)) throw new Error('harus ada baris minus sisa yang dipindahkan: ' + JSON.stringify(tx.items));
      if (tempoSub.saldoSebelumnya !== 30000 || tempoSub.dp !== 0) throw new Error('saldo harus 30000 & dp 0, got saldo=' + tempoSub.saldoSebelumnya + ' dp=' + tempoSub.dp);
      if (currentUsageList.length !== 0) throw new Error('catatan kunjungan siklus lama harus direset');
      if (subscriptionOutstanding(tempoSub) !== 30000) throw new Error('Belum Dibayar (Laporan) harus 30000 untuk siklus baru, got ' + subscriptionOutstanding(tempoSub));
      if (trxCashReceived(tx) !== 70000) throw new Error('kas masuk transaksi lama harus 70000');
      // Siklus baru: laundry baru 50000 + saldo 30000 = tagihan 80000
      fakeUsageRows = [mk('pk-3', 50000)];
      await refreshSubsDetail();
      if (tempoSub._calc.totalTagihan !== 80000 || tempoSub._calc.sisaBayar !== 80000) throw new Error('tagihan siklus baru harus 80000, got ' + JSON.stringify(tempoSub._calc));
      if (document.getElementById('sumSaldoRow').style.display === 'none') throw new Error('baris Sisa Tagihan Periode Lalu harus tampil');
      if (!subsInvoiceTextWA(tempoSub).includes('Sisa Tagihan Periode Lalu')) throw new Error('nota tagihan WA harus memuat Sisa Tagihan Periode Lalu');
      // Dilunasi di siklus baru: omset baru mencakup saldo (bukan dobel), saldo direset
      tempoSub.dp = 80000;
      await refreshSubsDetail();
      await markSubsLunas();
      const tx2 = transactions[transactions.length - 1];
      if (tx2.total !== 80000 || !tx2.items.some(it => it.nama === 'Sisa Tagihan Periode Sebelumnya' && it.subtotal === 30000)) throw new Error('transaksi pelunasan harus memuat baris saldo 30000, got ' + JSON.stringify(tx2));
      if (tempoSub.saldoSebelumnya !== 0) throw new Error('saldo harus direset setelah dilunasi');
      // Daftar "Siklus Sebelumnya": dua transaksi penutup tadi harus muncul, terbaru dulu, dengan tombol Nota
      transactionsFullyLoaded = true;
      renderTempoCycleHistory(tempoSub);
      if (document.getElementById('tempoCycleSection').style.display === 'none') throw new Error('bagian Siklus Sebelumnya harus tampil');
      const kartu = document.querySelectorAll('#tempoCycleList .trx-card');
      if (kartu.length < 2) throw new Error('harus ada >=2 siklus tercatat, got ' + kartu.length);
      if (!document.getElementById('tempoCycleList').textContent.includes('dipindahkan ke Tempo baru')) throw new Error('siklus pertama harus menyebut sisa yang dipindahkan');
      if (!document.querySelector('#tempoCycleList button').getAttribute('onclick').includes('openReceipt')) throw new Error('tombol Nota harus membuka openReceipt');
      // Pelanggan Bulanan tidak boleh menampilkan bagian ini
      renderTempoCycleHistory(bulananSub);
      if (document.getElementById('tempoCycleSection').style.display !== 'none') throw new Error('Paket Bulanan tidak boleh menampilkan Siklus Sebelumnya');
      closeSubsDetail();
    } finally {
      window.confirm = originalConfirm;
      transactions = savedTx; fakeUsageRows = savedRows; currentUsageList = savedList; allWorkUsage = savedWork; transactionsFullyLoaded = savedFull;
      tempoSub.dp = savedSub.dp; tempoSub.saldoSebelumnya = savedSub.saldo; tempoSub.statusBayar = savedSub.sb;
      tempoSub.lunasAt = savedSub.la; tempoSub.transactionId = savedSub.ti; tempoSub.tempoTotal = savedSub.tt; tempoSub.tempoCount = savedSub.tc;
    }
  });

  await step('REGRESI (audit 9 Okt 2026): markSubsLunas() (Tempo) tidak boleh mengubah state lokal kalau subscription_usage.delete() gagal -- dulu delete() ini TIDAK diperiksa error sama sekali', async () => {
    const originalConfirm = window.confirm;
    const originalFrom = sb.from;
    const savedDp = tempoSub.dp, savedLunasAt = tempoSub.lunasAt, savedUsageList = currentUsageList.slice();
    window.confirm = () => true;
    currentSubscriptionId = 'sub-tempo-1';
    tempoSub._calc = { excessKg:0, excessCost:0, excessRate:0, extraTotal:40000, totalTagihan:40000, sisaBayar:40000, lebihBayar:0, lunasNow:false };
    tempoSub.dp = 999; tempoSub.lunasAt = null;
    currentUsageList = [{ id:'u-fail-1', tanggal:'2026-08-20', berat:0, catatan:'', type:'layanan_tambahan', layananNama:'Cuci', qty:1, satuan:'kg', harga:40000, subtotal:40000 }];
    try {
      sb.from = (table) => {
        if (table === 'subscription_usage') {
          const q = { select: () => q, eq: () => q, in: () => q, order: () => q, delete: () => q,
            then: (resolve) => resolve({ data: null, error: { message: 'boom' } }) };
          return q;
        }
        return originalFrom(table);
      };
      await markSubsLunas();
      if (tempoSub.dp !== 999) throw new Error('REGRESI: dp tidak boleh berubah jadi carryOver kalau subscription_usage.delete() gagal, got: ' + tempoSub.dp);
      if (tempoSub.lunasAt !== null) throw new Error('REGRESI: lunasAt tidak boleh diisi kalau subscription_usage.delete() gagal');
    } finally {
      sb.from = originalFrom;
      window.confirm = originalConfirm;
      tempoSub.dp = savedDp; tempoSub.lunasAt = savedLunasAt; currentUsageList = savedUsageList;
    }
  });

  await step('REGRESI (audit 9 Okt 2026): markSubsLunas() (Tempo) tidak boleh mengubah state lokal kalau update() subscriptions gagal setelah subscription_usage berhasil dihapus', async () => {
    const originalConfirm = window.confirm;
    const originalFrom = sb.from;
    const savedDp = tempoSub.dp, savedLunasAt = tempoSub.lunasAt, savedUsageList = currentUsageList.slice();
    window.confirm = () => true;
    currentSubscriptionId = 'sub-tempo-1';
    tempoSub._calc = { excessKg:0, excessCost:0, excessRate:0, extraTotal:40000, totalTagihan:40000, sisaBayar:40000, lebihBayar:0, lunasNow:false };
    tempoSub.dp = 888; tempoSub.lunasAt = null;
    currentUsageList = [{ id:'u-fail-2', tanggal:'2026-08-20', berat:0, catatan:'', type:'layanan_tambahan', layananNama:'Cuci', qty:1, satuan:'kg', harga:40000, subtotal:40000 }];
    try {
      sb.from = (table) => {
        if (table === 'subscriptions') {
          const q = { select: () => q, eq: () => q, in: () => q, order: () => q, update: () => q,
            then: (resolve) => resolve({ data: null, error: { message: 'boom' } }) };
          return q;
        }
        return originalFrom(table);
      };
      await markSubsLunas();
      if (tempoSub.dp !== 888) throw new Error('REGRESI: dp tidak boleh berubah jadi carryOver kalau update() subscriptions gagal, got: ' + tempoSub.dp);
      if (tempoSub.lunasAt !== null) throw new Error('REGRESI: lunasAt tidak boleh diisi kalau update() subscriptions gagal');
    } finally {
      sb.from = originalFrom;
      window.confirm = originalConfirm;
      tempoSub.dp = savedDp; tempoSub.lunasAt = savedLunasAt; currentUsageList = savedUsageList;
    }
  });

  await step('REGRESI (audit 9 Okt 2026): markSubsLunas() (Paket Bulanan non-Tempo) tidak boleh mengubah statusBayar/dp lokal kalau update() subscriptions gagal', async () => {
    const originalConfirm = window.confirm;
    const originalFrom = sb.from;
    const savedStatusBayar = bulananSub.statusBayar, savedDp = bulananSub.dp, savedLunasAt = bulananSub.lunasAt;
    window.confirm = () => true;
    currentSubscriptionId = 'sub-bulanan-1';
    bulananSub._calc = { excessKg:0, excessCost:0, excessRate:0, totalTagihan: bulananSub.hargaPaket, sisaBayar: bulananSub.hargaPaket, lebihBayar:0, lunasNow:false };
    bulananSub.statusBayar = 'belum'; bulananSub.dp = 777; bulananSub.lunasAt = null;
    try {
      sb.from = (table) => {
        if (table === 'subscriptions') {
          const q = { select: () => q, eq: () => q, in: () => q, order: () => q, update: () => q,
            then: (resolve) => resolve({ data: null, error: { message: 'boom' } }) };
          return q;
        }
        return originalFrom(table);
      };
      await markSubsLunas();
      if (bulananSub.statusBayar !== 'belum') throw new Error('REGRESI: statusBayar tidak boleh berubah jadi lunas kalau update() subscriptions gagal, got: ' + bulananSub.statusBayar);
      if (bulananSub.dp !== 777) throw new Error('REGRESI: dp tidak boleh berubah kalau update() gagal, got: ' + bulananSub.dp);
      if (bulananSub.lunasAt !== null) throw new Error('REGRESI: lunasAt tidak boleh diisi kalau update() gagal');
    } finally {
      sb.from = originalFrom;
      window.confirm = originalConfirm;
      bulananSub.statusBayar = savedStatusBayar; bulananSub.dp = savedDp; bulananSub.lunasAt = savedLunasAt;
    }
  });

  await step('REGRESI (audit 9 Okt 2026): deleteSubscription() HARUS tercatat di edit_log DAN punya Undo (dulu TIDAK ADA keduanya sama sekali -- penghapusan permanen senyap paling parah di app, bisa sembunyikan pendapatan paket lunas dari Laporan tanpa jejak)', async () => {
    const originalFrom = sb.from;
    const originalConfirm = window.confirm;
    const savedSubscriptions = subscriptions.slice();
    const savedCurrentUsageList = currentUsageList.slice();
    const savedCurrentSubscriptionId = currentSubscriptionId;
    window.confirm = () => true;
    const delSub = { id:'sub-del-1', nama:'Pelanggan Hapus', hp:'0811', paketNama:'Paket 50kg', hargaPaket:150000, hargaLebihKg:8000, kuotaKg:50, tanggalMulai:'2026-08-01', tanggalSelesai:'2026-09-01', status:'aktif', statusBayar:'lunas', dp:150000, lunasAt:'2026-08-05', transactionId:'tx-old', terpakai:0, outletId:null };
    subscriptions.push(delSub);
    currentSubscriptionId = 'sub-del-1';
    currentUsageList = [{ id:'u-del-1', tanggal:'2026-08-10', berat:0, catatan:'', type:'layanan_tambahan', layananNama:'Setrika', qty:1, satuan:'pcs', harga:5000, subtotal:5000 }];
    let subCounter = 0, usageCounter = 0;
    try {
      sb.from = (table) => {
        if (table === 'subscriptions') {
          let mode = 'delete', insertRow = null;
          const q = {
            select: () => q, eq: () => q, in: () => q, order: () => q, update: () => q,
            insert: (row) => { mode = 'insert'; insertRow = row; return q; },
            delete: () => { mode = 'delete'; return q; },
            single: () => mode === 'insert' && insertRow
              ? Promise.resolve({ data: { id: 'fake-sub-restored-' + (++subCounter), ...insertRow }, error: null })
              : Promise.resolve({ data: null, error: null }),
            then: (resolve) => resolve({ data: null, error: null }),
          };
          return q;
        }
        if (table === 'subscription_usage') {
          let mode = 'delete', insertRow = null;
          const q = {
            select: () => q, eq: () => q, in: () => q, order: () => q, update: () => q,
            insert: (row) => { mode = 'insert'; insertRow = row; return q; },
            delete: () => { mode = 'delete'; return q; },
            single: () => mode === 'insert' && insertRow
              ? Promise.resolve({ data: { id: 'fake-usage-restored-' + (++usageCounter), ...insertRow }, error: null })
              : Promise.resolve({ data: null, error: null }),
            then: (resolve) => resolve({ data: null, error: null }),
          };
          return q;
        }
        return originalFrom(table);
      };

      const before = fakeEditLogRows.length;
      await deleteSubscription();

      if (subscriptions.some(s => s.id === 'sub-del-1')) throw new Error('subscription should be removed after confirmed delete');
      const deleteLog = fakeEditLogRows.slice(before).find(r => r.entity_type === 'subscription' && r.entity_id === 'sub-del-1');
      if (!deleteLog) throw new Error('REGRESI: deleteSubscription() harus memanggil logEditHistory sebelum hapus, tidak ada baris edit_log untuk sub-del-1');
      if (!deleteLog.changes[0].from.includes('Pelanggan Hapus')) throw new Error('log penghapusan harus menyertakan snapshot nama pelanggan: ' + JSON.stringify(deleteLog));

      const toast = document.getElementById('toast');
      const btn = toast.querySelector('.toast-action');
      if (!btn || btn.textContent !== 'Urungkan') throw new Error('REGRESI: deleteSubscription() dulu TIDAK PUNYA tombol Urungkan sama sekali -- harus ada sekarang');
      btn.onclick();
      await new Promise(r => setTimeout(r, 200));

      const restored = subscriptions.find(s => s.nama === 'Pelanggan Hapus');
      if (!restored) throw new Error('Urungkan harus mengembalikan pelanggan paket ke subscriptions[]: ' + JSON.stringify(subscriptions));
      if (restored.hargaPaket !== 150000 || restored.paketNama !== 'Paket 50kg') throw new Error('data pelanggan yang dikembalikan harus sama persis: ' + JSON.stringify(restored));
      const restoreLog = fakeEditLogRows.find(r => r.entity_type === 'subscription' && r.entity_id === restored.id && r.changes[0].field === '_restored');
      if (!restoreLog) throw new Error('REGRESI: Urungkan juga harus tercatat di edit_log');
    } finally {
      sb.from = originalFrom;
      window.confirm = originalConfirm;
      subscriptions = savedSubscriptions;
      currentUsageList = savedCurrentUsageList;
      currentSubscriptionId = savedCurrentSubscriptionId;
    }
  });

  // --- Regression: regular (non-Tempo) walk-in transaction, DP > total while status=Lunas ---
  // Reproduces the reported bug: DP Rp100.000 typed in, bill only Rp13.000, status set to
  // Lunas -> the app used to silently overwrite dp with `total`, discarding the 100.000.
  await step('submitTransaction() preserves DP > total for a regular Lunas transaction', async () => {
    editingTransactionId = null;
    draftItems = [{ nama:'cuci lipat super ekspress', qty:1, satuan:'kg', harga:13000, subtotal:13000 }];
    document.getElementById('inNama').value = 'Pak Manto';
    document.getElementById('inHP').value = '';
    document.getElementById('inTanggal').value = '2026-08-27';
    document.getElementById('inEstimasi').value = '';
    document.getElementById('inDiskon').value = '0';
    document.getElementById('inDP').value = '100000';
    document.getElementById('inStatus').value = 'lunas';
    document.getElementById('inCatatan').value = '';
    await submitTransaction();
    const trx = transactions[transactions.length - 1];
    if (!trx || trx.nama !== 'Pak Manto') throw new Error('expected the new transaction to be pushed, got ' + JSON.stringify(trx));
    if (trx.total !== 13000) throw new Error('expected total 13000, got ' + trx.total);
    if (trx.dp !== 100000) throw new Error('BUG REPRODUCED: expected dp preserved at 100000, got ' + trx.dp);
    if (trx.status !== 'lunas') throw new Error('expected status lunas, got ' + trx.status);
    if (trx.workStatus !== 'belum') throw new Error('expected new transaction to default workStatus to "belum" for Papan Kerja, got ' + trx.workStatus);

    const kelebihan = 'Rp87.000';
    const html = buildReceiptHTML(trx);
    if (!html.includes('Kelebihan Bayar') || !html.includes(kelebihan)) throw new Error('receipt HTML missing Kelebihan Bayar 87000: ' + html);
    const wa = receiptTextForWA(trx);
    if (!wa.includes('Kelebihan Bayar') || !wa.includes(kelebihan)) throw new Error('receipt WA text missing Kelebihan Bayar 87000: ' + wa);
    const pdf = buildReceiptPDFLines(trx);
    const pdfLine = pdf.find(l => l.t && l.t.includes('Kelebihan Bayar'));
    if (!pdfLine || !pdfLine.t.includes(kelebihan)) throw new Error('receipt PDF lines missing Kelebihan Bayar 87000: ' + JSON.stringify(pdf));
  });

  // --- Regression: reported live -- opening Edit on an ordinary Lunas transaction (paid in full
  // in cash, cashier never typed a DP) showed the DP field pre-filled with the full total, because
  // submitTransaction() used to force dp=Math.max(dp,total) into the STORED row whenever status was
  // Lunas. DP must only ever hold a genuine advance payment; the cash-basis math for Lunas totals
  // is now computed on read (trxCashReceived()), not baked into the stored dp. ---
  await step('submitTransaction() does NOT force dp to equal total for a plain Lunas transaction -- dp stays 0 unless the cashier actually typed one', async () => {
    const savedEditingId = editingTransactionId;
    try {
      editingTransactionId = null;
      draftItems = [{ nama:'cuci kilat', qty:1, satuan:'kg', harga:19740, subtotal:19740 }];
      document.getElementById('inNama').value = 'Udin';
      document.getElementById('inHP').value = '';
      document.getElementById('inTanggal').value = '2026-09-21';
      document.getElementById('inEstimasi').value = '';
      document.getElementById('inDiskon').value = '0';
      document.getElementById('inDP').value = '0'; // kasir tidak pernah isi DP, pelanggan cuma bayar tunai penuh
      document.getElementById('inStatus').value = 'lunas';
      document.getElementById('inCatatan').value = '';
      await submitTransaction();
      const trx = transactions[transactions.length - 1];
      if (!trx || trx.nama !== 'Udin') throw new Error('expected the new transaction to be pushed, got ' + JSON.stringify(trx));
      if (trx.dp !== 0) throw new Error('BUG: dp should stay 0 (no forced Math.max(dp,total)) for a plain Lunas transaction, got dp=' + trx.dp);
      if (trxCashReceived(trx) !== 19740) throw new Error('trxCashReceived() should still count the full total as cash received for Lunas even with dp=0, got ' + trxCashReceived(trx));

      // Buka Edit lagi -- field DP harus menunjukkan nilai asli tersimpan (0), bukan total.
      // (editTransaction() sendiri mengubah editingTransactionId -- makanya dibungkus try/finally
      // di sini, supaya test-test sesudahnya yang bikin transaksi baru tidak keliru masuk ke jalur
      // edit gara-gara editingTransactionId keburu ke-set ke id transaksi tes ini.)
      editTransaction(trx.id);
      if (document.getElementById('inDP').value != 0) throw new Error('BUG: form Edit seharusnya menampilkan dp=0 (nilai asli tersimpan), got ' + document.getElementById('inDP').value);
    } finally {
      editingTransactionId = savedEditingId;
    }
  });

  await step('REGRESI (audit 9 Okt 2026): submitTransaction() HARUS mengirim created_by (id user login) dan created_by_nama (Pemilik/nama kasir) saat insert transaksi baru -- dulu baris transaksi ASLI tidak pernah menyimpan siapa yang membuatnya sama sekali', async () => {
    const originalFrom = sb.from;
    const savedEditingId = editingTransactionId;
    const savedRole = currentRole, savedEmployeeName = employeeName, savedUser = currentUser;
    let capturedInsert = null;
    try {
      editingTransactionId = null;
      currentRole = 'kasir';
      employeeName = 'Dedi';
      currentUser = { id: 'user-dedi-1', email: 'dedi@test.com' };
      draftItems = [{ nama:'cuci setrika', qty:1, satuan:'kg', harga:10000, subtotal:10000 }];
      document.getElementById('inNama').value = 'Pelanggan CreatedBy';
      document.getElementById('inHP').value = '';
      document.getElementById('inTanggal').value = '2026-09-22';
      document.getElementById('inEstimasi').value = '';
      document.getElementById('inDiskon').value = '0';
      document.getElementById('inDP').value = '0';
      document.getElementById('inStatus').value = 'belum';
      document.getElementById('inCatatan').value = '';
      sb.from = (table) => {
        if (table !== 'transactions') return originalFrom(table);
        const q = { select: () => q, eq: () => q, in: () => q, order: () => q, update: () => q, delete: () => q,
          insert: (row) => { capturedInsert = row; q._inserted = { id: 'fake-tx-createdby', kode: 'TX-CB-1', ...row }; return q; },
          single: () => Promise.resolve({ data: q._inserted, error: null }),
          then: (resolve) => resolve({ data: q._inserted ? [q._inserted] : [], error: null }) };
        return q;
      };
      await submitTransaction();
      if (!capturedInsert) throw new Error('expected an insert() call to transactions');
      if (capturedInsert.created_by !== 'user-dedi-1') throw new Error('REGRESI: created_by harus diisi dari currentUser.id, got: ' + capturedInsert.created_by);
      if (capturedInsert.created_by_nama !== 'Dedi') throw new Error('REGRESI: created_by_nama harus diisi dari employeeName kasir, got: ' + capturedInsert.created_by_nama);
    } finally {
      sb.from = originalFrom;
      editingTransactionId = savedEditingId;
      currentRole = savedRole; employeeName = savedEmployeeName; currentUser = savedUser;
      transactions = transactions.filter(t => t.id !== 'fake-tx-createdby');
    }
  });

  await step('REGRESI (audit 9-10 Okt 2026, Opsi A): submitTransaction() nota BARU mengisi lunas_at = tanggal nota kalau langsung dibuat status lunas, atau null kalau belum lunas (lihat README, Laporan "Kas Masuk Bulan Ini")', async () => {
    const originalFrom = sb.from;
    const savedEditingId = editingTransactionId;
    let capturedInsert = null;
    try {
      editingTransactionId = null;
      draftItems = [{ nama:'cuci express', qty:1, satuan:'kg', harga:15000, subtotal:15000 }];
      document.getElementById('inNama').value = 'Gita';
      document.getElementById('inHP').value = '';
      document.getElementById('inTanggal').value = '2026-09-25';
      document.getElementById('inEstimasi').value = '';
      document.getElementById('inDiskon').value = '0';
      document.getElementById('inDP').value = '15000';
      document.getElementById('inStatus').value = 'lunas';
      document.getElementById('inCatatan').value = '';
      sb.from = (table) => {
        if (table !== 'transactions') return originalFrom(table);
        const q = { select: () => q, eq: () => q, in: () => q, order: () => q, update: () => q, delete: () => q,
          insert: (row) => { capturedInsert = row; q._inserted = { id: 'fake-tx-lunasat-1', kode: 'TX-LA-1', ...row }; return q; },
          single: () => Promise.resolve({ data: q._inserted, error: null }),
          then: (resolve) => resolve({ data: q._inserted ? [q._inserted] : [], error: null }) };
        return q;
      };
      await submitTransaction();
      if (!capturedInsert) throw new Error('expected an insert() call to transactions');
      if (capturedInsert.lunas_at !== '2026-09-25') throw new Error('REGRESI: nota baru status lunas harus set lunas_at = tanggal nota, got: ' + capturedInsert.lunas_at);

      capturedInsert = null;
      editingTransactionId = null;
      draftItems = [{ nama:'cuci express', qty:1, satuan:'kg', harga:15000, subtotal:15000 }];
      document.getElementById('inNama').value = 'Gita'; // resetTransactionForm() dari panggilan pertama mengosongkan ini
      document.getElementById('inTanggal').value = '2026-09-25';
      document.getElementById('inDP').value = '0';
      document.getElementById('inStatus').value = 'belum';
      await submitTransaction();
      if (!capturedInsert) throw new Error('expected a second insert() call');
      if (capturedInsert.lunas_at !== null) throw new Error('REGRESI: nota baru status belum harus lunas_at = null, got: ' + capturedInsert.lunas_at);
    } finally {
      sb.from = originalFrom;
      editingTransactionId = savedEditingId;
      document.getElementById('inNama').value = '';
      document.getElementById('inHP').value = '';
      document.getElementById('inDP').value = '0';
      document.getElementById('inStatus').value = 'belum';
    }
  });

  await step('REGRESI (audit 9-10 Okt 2026, Opsi A): submitTransaction() mode Edit -- transisi belum->lunas isi lunas_at=HARI INI, lunas->lunas (status tetap) PERTAHANKAN lunas_at lama, lunas->belum KOSONGKAN lunas_at', async () => {
    const originalFrom = sb.from;
    const savedTransactions = transactions;
    const savedEditingId = editingTransactionId;
    transactions = transactions.slice();
    try {
      const trx = { id:'edit-la-1', kode:'EL-1', nama:'Hadi', hp:'', tanggal:'2026-09-01', estimasi:null, items:[{nama:'Cuci',qty:1,satuan:'kg',harga:10000,subtotal:10000}], diskon:0, total:10000, dp:0, status:'belum', lunasAt:null, catatan:'' };
      transactions.push(trx);

      function stubUpdate(){
        sb.from = (table) => {
          if (table !== 'transactions') return originalFrom(table);
          const q = { select: () => q, eq: () => q, in: () => q, order: () => q, insert: () => q, delete: () => q,
            update: (row) => { q._updated = { ...trx, ...row }; return q; },
            single: () => Promise.resolve({ data: q._updated, error: null }) };
          return q;
        };
      }

      // Transisi 1: belum -> lunas, lewat Edit.
      editTransaction(trx.id);
      document.getElementById('inStatus').value = 'lunas';
      stubUpdate();
      await submitTransaction();
      let edited = transactions.find(x=>x.id===trx.id);
      if (edited.lunasAt !== todayISO()) throw new Error('REGRESI: transisi belum->lunas lewat Edit harus isi lunas_at = hari ini, got: ' + edited.lunasAt);

      // Transisi 2: lunas -> lunas (status TIDAK berubah) -- lunas_at lama harus DIPERTAHANKAN.
      const lunasAtAfterFirstEdit = edited.lunasAt;
      editTransaction(trx.id);
      document.getElementById('inCatatan').value = 'catatan diubah tapi status tetap lunas';
      stubUpdate();
      await submitTransaction();
      edited = transactions.find(x=>x.id===trx.id);
      if (edited.lunasAt !== lunasAtAfterFirstEdit) throw new Error('REGRESI: edit yang TIDAK mengubah status lunas tidak boleh menimpa lunas_at lama, got: ' + edited.lunasAt + ' expected: ' + lunasAtAfterFirstEdit);

      // Transisi 3: lunas -> belum, lewat Edit -- lunas_at harus dikosongkan lagi.
      editTransaction(trx.id);
      document.getElementById('inStatus').value = 'belum';
      document.getElementById('inDP').value = '0';
      stubUpdate();
      await submitTransaction();
      edited = transactions.find(x=>x.id===trx.id);
      if (edited.lunasAt !== null) throw new Error('REGRESI: transisi lunas->belum lewat Edit harus mengosongkan lunas_at, got: ' + edited.lunasAt);
    } finally {
      sb.from = originalFrom;
      transactions = savedTransactions;
      editingTransactionId = savedEditingId;
      document.getElementById('inCatatan').value = '';
    }
  });

  await step('toggleLunas() (tombol "Lunasi" di Riwayat) mengubah status ke Lunas TANPA memaksa dp jadi sama dengan total', async () => {
    const savedTransactions = transactions;
    transactions = transactions.slice();
    try {
      const trx = { id:'tl1', kode:'LND-TL1', nama:'Slamet', hp:'', tanggal:'2026-09-20', estimasi:null,
        items:[{ nama:'Cuci', qty:1, satuan:'kg', harga:12000, subtotal:12000 }], diskon:0, total:12000, dp:0, status:'belum', catatan:'' };
      transactions.push(trx);
      const originalFrom = sb.from;
      sb.from = (table) => {
        if (table !== 'transactions') return originalFrom(table);
        const q = { select: () => q, update: () => q, eq: () => Promise.resolve({ error: null }) };
        return q;
      };
      try {
        await toggleLunas(trx.id);
      } finally {
        sb.from = originalFrom;
      }
      if (trx.status !== 'lunas') throw new Error('expected status lunas after toggleLunas(), got ' + trx.status);
      if (trx.dp !== 0) throw new Error('BUG: toggleLunas() should not force dp to equal total, got dp=' + trx.dp);
      if (trxCashReceived(trx) !== 12000) throw new Error('trxCashReceived() should still count the full total as cash received for Lunas, got ' + trxCashReceived(trx));
      if (trx.lunasAt !== todayISO()) throw new Error('REGRESI (audit 9-10 Okt 2026, Opsi A): toggleLunas() harus mengisi lunasAt = hari ini (lihat README, Laporan "Kas Masuk Bulan Ini"), got: ' + trx.lunasAt);
    } finally {
      transactions = savedTransactions;
    }
  });

  // --- Regression: reported live on the deploy preview -- an OLD transaction saved before this
  // fix (dp was force-written = total in the database back then, e.g. real nota "udin"/LND-0134)
  // still shows that stale dp when opened in Edit, looking exactly like the bug that was supposedly
  // fixed. editTransaction() must blank it back to 0 for display (a genuine dp>total overpayment
  // must still show through, though) -- and since submitTransaction() no longer force-writes dp,
  // simply re-saving that Edit (even for an unrelated field) now heals the old record for good. ---
  await step('editTransaction(): transaksi Lunas LAMA yang dp-nya masih tersimpan = total (dari sebelum perbaikan ini) ditampilkan sebagai DP=0 di form Edit, tapi kelebihan bayar sungguhan (dp>total) tetap ditampilkan apa adanya', () => {
    const savedEditingId = editingTransactionId;
    const savedDraftItems = draftItems;
    try {
      const legacyLunas = { id:'legacy-1', kode:'LND-0134', nama:'udin', hp:'', tanggal:'2026-09-21', estimasi:null,
        items:[{ nama:'cuci lipat reguler', qty:2.82, satuan:'kg', harga:7000, subtotal:19740 }], diskon:0, total:19740, dp:19740, status:'lunas', catatan:'' };
      transactions.push(legacyLunas);
      editTransaction(legacyLunas.id);
      if (document.getElementById('inDP').value != 0) throw new Error('BUG: transaksi Lunas lama dengan dp lama = total seharusnya ditampilkan sebagai DP=0 di Edit, got ' + document.getElementById('inDP').value);
      transactions.pop();

      const legacyOverpaid = { id:'legacy-2', kode:'LND-0200', nama:'Overpaid', hp:'', tanggal:'2026-09-21', estimasi:null,
        items:[{ nama:'Cuci', qty:1, satuan:'kg', harga:10000, subtotal:10000 }], diskon:0, total:10000, dp:15000, status:'lunas', catatan:'' };
      transactions.push(legacyOverpaid);
      editTransaction(legacyOverpaid.id);
      if (document.getElementById('inDP').value != 15000) throw new Error('kelebihan bayar sungguhan (dp 15000 > total 10000) tidak boleh ikut dinolkan di Edit, got ' + document.getElementById('inDP').value);
      transactions.pop();
    } finally {
      editingTransactionId = savedEditingId;
      draftItems = savedDraftItems;
    }
  });

  // --- Regression: DP fully covers the total but status dropdown was left on "Belum Lunas" ---
  // Reproduces the confusing case reported live: kasir types a DP equal to (or more than) the
  // bill but forgets to switch the status dropdown to Lunas -- Rekap/Laporan (cash-basis, using
  // dp) then look "fully paid" while the per-transaction badge still says "Belum Lunas",
  // which read as a bug even though both numbers were individually correct. Fix: auto-promote
  // status to lunas whenever the typed DP already covers the total.
  await step('submitTransaction() auto-promotes status to Lunas when a "Belum Lunas" DP already covers the total', async () => {
    const savedTransactions = transactions;
    const savedDraftItems = draftItems;
    const savedEditingId = editingTransactionId;
    transactions = transactions.slice(); // isolate pushes from the rest of the suite
    try {
      editingTransactionId = null;
      draftItems = [{ nama:'cuci setrika hemat', qty:11.06, satuan:'kg', harga:8000, subtotal:88480 }];
      document.getElementById('inNama').value = 'Abid';
      document.getElementById('inHP').value = ''; // kosong -> hindari jalur saveContactIfNew().upsert() yang tidak didukung mock generik, tidak relevan buat test ini
      document.getElementById('inTanggal').value = '2026-09-17';
      document.getElementById('inEstimasi').value = '';
      document.getElementById('inDiskon').value = '0';
      document.getElementById('inDP').value = '88480'; // pas dengan total, status masih dipilih "belum"
      document.getElementById('inStatus').value = 'belum';
      document.getElementById('inCatatan').value = '';
      await submitTransaction();
      const trx = transactions[transactions.length - 1];
      if (!trx || trx.nama !== 'Abid') throw new Error('expected the new transaction to be pushed, got ' + JSON.stringify(trx));
      if (trx.status !== 'lunas') throw new Error('BUG: DP (88480) already covers total (88480) with status left on "belum" -- should auto-promote to lunas, got status=' + trx.status);
      if (trx.dp !== 88480) throw new Error('expected dp preserved at 88480, got ' + trx.dp);

      // Editing an EXISTING "belum" transaction whose dp already covers the total (without
      // touching the status dropdown) must also auto-promote -- this is how a shop owner fixes
      // old records affected by the bug above, just by opening Edit and saving again.
      // (fakeTransactionsQuery()'s generic .update() doesn't echo a row back, unlike .insert(),
      // so this update path needs its own small stub -- same pattern as other tests that
      // exercise submitTransaction()'s edit branch against a real Supabase response shape.)
      trx.status = 'belum'; // simulate an old record still stuck on "belum" despite full dp
      editTransaction(trx.id);
      if (document.getElementById('inStatus').value !== 'belum') throw new Error('sanity check failed: editTransaction() should reload the stale "belum" status for this test to be meaningful');
      const originalFrom = sb.from;
      sb.from = (table) => {
        if (table !== 'transactions') return originalFrom(table);
        const q = {
          select: () => q, eq: () => q, in: () => q, order: () => q, insert: () => q, delete: () => q,
          update: (row) => { q._updated = { ...trx, ...row }; return q; },
          single: () => Promise.resolve({ data: q._updated, error: null }),
        };
        return q;
      };
      try {
        await submitTransaction();
      } finally {
        sb.from = originalFrom;
      }
      const edited = transactions.find(x => x.id === trx.id);
      if (edited.status !== 'lunas') throw new Error('BUG: re-saving an existing transaction whose dp already covers the total should auto-promote to lunas too, got status=' + edited.status);

      // Sanity check the negative case: a genuine partial DP must NOT be auto-promoted.
      editingTransactionId = null;
      draftItems = [{ nama:'cuci reguler', qty:1, satuan:'kg', harga:20000, subtotal:20000 }];
      document.getElementById('inNama').value = 'Abid';
      document.getElementById('inHP').value = '';
      document.getElementById('inTanggal').value = '2026-09-19';
      document.getElementById('inDiskon').value = '0';
      document.getElementById('inDP').value = '5000'; // jauh dari total 20000
      document.getElementById('inStatus').value = 'belum';
      document.getElementById('inCatatan').value = '';
      await submitTransaction();
      const partial = transactions[transactions.length - 1];
      if (partial.status !== 'belum') throw new Error('a genuine partial DP (5000 of 20000) must stay "belum", got status=' + partial.status);
      if (partial.dp !== 5000) throw new Error('expected dp preserved at 5000, got ' + partial.dp);
    } finally {
      transactions = savedTransactions;
      draftItems = savedDraftItems;
      editingTransactionId = savedEditingId;
    }
  });

  // --- Sequential numbering (01, 02, ...) oldest -> newest, separate for timbangan vs layanan tambahan ---
  await step('padNo() zero-pads to at least 2 digits', () => {
    if (padNo(1) !== '01') throw new Error('padNo(1) expected 01, got ' + padNo(1));
    if (padNo(11) !== '11') throw new Error('padNo(11) expected 11, got ' + padNo(11));
  });

  await step('renderUsageList() splits Paket Bulanan into two separate blocks (Timbangan Paket, then a thick divider, then Layanan Tambahan), each numbered independently oldest-first', async () => {
    currentSubscriptionId = 'sub-bulanan-1';
    // Deliberately out of chronological order and interleaved, like a real DB fetch.
    fakeUsageRows = [
      { id:'b-p2', tanggal:'2026-08-05', berat:5, catatan:'', type:'pemakaian', layananNama:'', qty:0, satuan:'', harga:0, subtotal:0 },
      { id:'b-e2', tanggal:'2026-08-06', berat:0, catatan:'', type:'layanan_tambahan', layananNama:'Sprei', qty:1, satuan:'set', harga:15000, subtotal:15000 },
      { id:'b-p1', tanggal:'2026-08-02', berat:3, catatan:'', type:'pemakaian', layananNama:'', qty:0, satuan:'', harga:0, subtotal:0 },
      { id:'b-e1', tanggal:'2026-08-03', berat:0, catatan:'', type:'layanan_tambahan', layananNama:'Handuk', qty:2, satuan:'pcs', harga:5000, subtotal:10000 },
    ].map(toDbRow);
    await openSubsDetail('sub-bulanan-1');
    const el = document.getElementById('usageList');
    const html = el.innerHTML;
    // The number ("01.") now lives in its own flex child (for a proper hanging indent
    // when the rest of the line wraps), so it's no longer contiguous with the date in
    // raw innerHTML — compare against normalized textContent instead.
    const text = el.textContent.replace(/\s+/g,' ').trim();
    const posLabelPaket = text.indexOf('Timbangan Paket');
    const posP1 = text.indexOf('01. 02 Agu 2026 — Laundry masuk'); // oldest pemakaian
    const posP2 = text.indexOf('02. 05 Agu 2026 — Laundry masuk'); // newest pemakaian
    const posLabelExtra = text.indexOf('Layanan Tambahan');
    const posE1 = text.indexOf('01. 03 Agu 2026 — Handuk'); // oldest extra
    const posE2 = text.indexOf('02. 06 Agu 2026 — Sprei'); // newest extra
    const positions = { posLabelPaket, posP1, posP2, posLabelExtra, posE1, posE2 };
    if (Object.values(positions).some(p => p === -1)) {
      throw new Error('expected sections/rows not found: ' + JSON.stringify(positions) + '\ntext: ' + text + '\nhtml: ' + html);
    }
    // Hanging-indent structure: number and rest-of-line must be separate flex children.
    if (!/<span style="flex:none;">01\.<\/span>/.test(html)) {
      throw new Error('number not rendered in its own fixed-width span for hanging indent: ' + html);
    }
    // Divider (in raw html, since it's an empty div with no text) must sit between the
    // two section labels (also checked in raw html space, since these ARE contiguous text).
    const posDivider = html.indexOf('border-top:3px solid #000');
    const posLabelPaketHtml = html.indexOf('Timbangan Paket');
    const posLabelExtraHtml = html.indexOf('Layanan Tambahan');
    if (posDivider === -1 || !(posLabelPaketHtml < posDivider && posDivider < posLabelExtraHtml)) {
      throw new Error('divider not positioned between the two section labels: ' + html);
    }
    // Both pemakaian rows (block 1) must come before the divider, which must come before
    // both layanan tambahan rows (block 2) — i.e. no interleaving between the two blocks.
    if (!(posLabelPaket < posP1 && posP1 < posP2 && posP2 < posLabelExtra && posLabelExtra < posE1 && posE1 < posE2)) {
      throw new Error('sections are interleaved instead of separated into two blocks: ' + html);
    }
    closeSubsDetail();
  });

  await step('Bulanan per-visit nota numbers "Riwayat Timbangan" and "Layanan Tambahan" separately', () => {
    currentSubscriptionId = 'sub-bulanan-1';
    currentUsageList = fakeUsageRows.map(r => ({
      id:r.id, tanggal:r.tanggal, berat:Number(r.berat_kg)||0, catatan:r.catatan||'',
      type:r.type||'pemakaian', layananNama:r.layanan_nama||'', qty:Number(r.qty)||0,
      satuan:r.satuan||'', harga:Number(r.harga)||0, subtotal:Number(r.subtotal)||0
    }));
    const latestUsage = currentUsageList.find(u => u.id === 'b-p2'); // 2026-08-05, latest pemakaian
    const txt = usageNotaTextWA(latestUsage, bulananSub);
    if (!/01\. 02 Agu 2026 — 3 kg[\s\S]*02\. 05 Agu 2026 — 5 kg/.test(txt)) {
      throw new Error('Riwayat Timbangan not numbered oldest->newest: ' + txt);
    }
    if (!/01\. 03 Agu 2026 — Handuk/.test(txt)) throw new Error('Layanan Tambahan missing numbered Handuk line: ' + txt);
    const pdf = buildUsageNotaPDFLines(latestUsage, bulananSub);
    const timbanganIdx = pdf.findIndex(l => l.t === 'RIWAYAT TIMBANGAN PAKET INI');
    if (timbanganIdx === -1 || !pdf[timbanganIdx+1].t.startsWith('01. 02 Agu 2026')) {
      throw new Error('PDF Riwayat Timbangan first line not numbered 01: ' + JSON.stringify(pdf));
    }
    // indent:4 = length of "01. " prefix -> wrapCanvasLines hangs continuation lines
    // under the text, not flush left under the number, when a numbered line wraps.
    if (pdf[timbanganIdx+1].indent !== 4) {
      throw new Error('PDF Riwayat Timbangan line missing indent:4 for hanging indent: ' + JSON.stringify(pdf[timbanganIdx+1]));
    }
    const layananIdx = pdf.findIndex(l => l.t === 'LAYANAN TAMBAHAN (di luar paket)');
    if (layananIdx === -1 || pdf[layananIdx+1].indent !== 4) {
      throw new Error('PDF Layanan Tambahan line missing indent:4 for hanging indent: ' + JSON.stringify(pdf[layananIdx+1]));
    }
  });

  await step('Tempo rekap nota (per-visit & tagihan) numbers entries oldest -> newest', () => {
    currentSubscriptionId = 'sub-tempo-1';
    tempoSub.dp = 0;
    currentUsageList = [
      { id:'t1', tanggal:'2026-08-20', berat:0, catatan:'', type:'layanan_tambahan', layananNama:'Cuci Reguler', qty:1, satuan:'kg', harga:33000, subtotal:33000 },
      { id:'t2', tanggal:'2026-08-15', berat:0, catatan:'', type:'layanan_tambahan', layananNama:'Cuci Reguler', qty:1, satuan:'kg', harga:20000, subtotal:20000 },
    ];
    const latestUsage = currentUsageList[0]; // 08-20, chronologically the latest
    const txt = tempoUsageNotaTextWA(latestUsage, tempoSub);
    if (!/01\. 15 Agu 2026[\s\S]*02\. 20 Agu 2026/.test(txt)) {
      throw new Error('Tempo per-visit rekap not numbered 15th=01 then 20th=02: ' + txt);
    }
    tempoSub._calc = { excessKg:0, excessCost:0, excessRate:0, extraTotal:53000, totalTagihan:53000, sisaBayar:53000, lebihBayar:0, lunasNow:false };
    const invoiceTxt = subsInvoiceTextWA(tempoSub);
    if (!/01\. 15 Agu 2026[\s\S]*02\. 20 Agu 2026/.test(invoiceTxt)) {
      throw new Error('Tempo Nota Tagihan rekap not numbered oldest->newest: ' + invoiceTxt);
    }
    // PDF/JPG versions must carry indent:4 on numbered rekap lines too, so a wrapped
    // continuation line hangs under the text instead of flush left under the number.
    const perVisitPdf = buildUsageNotaPDFLines(latestUsage, tempoSub);
    const rekapIdx = perVisitPdf.findIndex(l => l.t === 'REKAP RIWAYAT TRANSAKSI (BELUM DITAGIH)');
    if (rekapIdx === -1 || perVisitPdf[rekapIdx+1].indent !== 4) {
      throw new Error('Tempo per-visit PDF rekap line missing indent:4: ' + JSON.stringify(perVisitPdf[rekapIdx+1]));
    }
    const invoicePdf = buildSubsInvoicePDFLines(tempoSub);
    const invoiceRekapIdx = invoicePdf.findIndex(l => l.t === 'REKAP RIWAYAT TRANSAKSI (BELUM DITAGIH)');
    if (invoiceRekapIdx === -1 || invoicePdf[invoiceRekapIdx+1].indent !== 4) {
      throw new Error('Tempo Nota Tagihan PDF rekap line missing indent:4: ' + JSON.stringify(invoicePdf[invoiceRekapIdx+1]));
    }
  });

  await step('groupExtrasIntoTransactions()/renderUsageList() merge items saved in the same batch (batch_id) into ONE numbered transaction with bullet details, but keep legacy rows without batch_id separate', async () => {
    currentSubscriptionId = 'sub-tempo-1';
    const batchItems = [
      { id:'g1', tanggal:'2026-08-24', berat:0, catatan:'', type:'layanan_tambahan', layananNama:'Cuci setrika super ekspress', qty:5.54, satuan:'kg', harga:15000, subtotal:83100, batchId:'batch-xyz' },
      { id:'g2', tanggal:'2026-08-24', berat:0, catatan:'', type:'layanan_tambahan', layananNama:'handuk', qty:1, satuan:'pcs', harga:5000, subtotal:5000, batchId:'batch-xyz' },
    ];
    const groups = groupExtrasIntoTransactions(batchItems);
    if (groups.length !== 1) throw new Error('expected 1 merged group for 2 items sharing the same batch_id, got ' + groups.length);
    if (groups[0].items.length !== 2) throw new Error('merged group should contain both items: ' + JSON.stringify(groups));
    if (groups[0].total !== 88100) throw new Error('merged group total should be 88100, got ' + groups[0].total);

    currentUsageList = batchItems;
    document.getElementById('subsDetailModal').classList.add('show');
    renderUsageList();
    const html = document.getElementById('usageList').innerHTML;
    document.getElementById('subsDetailModal').classList.remove('show');
    const numberMatches = html.match(/>0\d\./g) || [];
    if (numberMatches.length !== 1) throw new Error('expected exactly ONE numbered row (01.) for the merged transaction, found ' + numberMatches.length + ':\n' + html);
    if ((html.match(/•/g)||[]).length !== 2) throw new Error('expected 2 bullet sub-lines (one per service) inside the merged transaction:\n' + html);
    if (!html.includes('88.100')) throw new Error('merged transaction total (88.100) not shown:\n' + html);
    if (!/🧾\s*Nota/.test(html)) throw new Error('tombol kirim nota harus menampilkan tulisan "Nota" di samping ikon 🧾 (supaya jelas fungsinya), got:\n' + html);

    // Legacy rows saved before batch_id existed must NOT be merged with each other.
    const legacyGroups = groupExtrasIntoTransactions([
      { id:'legacy1', tanggal:'2026-08-10', layananNama:'Cuci Reguler', qty:1, satuan:'kg', harga:10000, subtotal:10000, batchId:null },
      { id:'legacy2', tanggal:'2026-08-11', layananNama:'Cuci Reguler', qty:1, satuan:'kg', harga:12000, subtotal:12000, batchId:null },
    ]);
    if (legacyGroups.length !== 2) throw new Error('legacy rows without batch_id must stay as separate transactions, got ' + legacyGroups.length + ' groups');

    // Same grouping must carry through to the WA-text/PDF rekap builders used by the notas.
    const waLines = extraGroupLinesWA(batchItems);
    if (waLines.length !== 3) throw new Error('expected 1 header line + 2 bullet lines, got ' + waLines.length + ': ' + JSON.stringify(waLines));
    if (!/^01\. .*Transaksi \(2 layanan\)/.test(waLines[0])) throw new Error('header line malformed: ' + waLines[0]);
    if (!waLines[1].includes('•') || !waLines[2].includes('•')) throw new Error('bullet lines missing bullet marker: ' + JSON.stringify(waLines));
    const pdfLines = extraGroupLinesPDF(batchItems);
    if (pdfLines.length !== 3 || !/Transaksi \(2 layanan\)/.test(pdfLines[0].t)) throw new Error('PDF rekap lines malformed: ' + JSON.stringify(pdfLines));

    // submitExtraServiceBatch() must actually tag every row it inserts with the SAME batch_id.
    currentSubscriptionId = 'sub-tempo-1';
    draftExtraItems = [
      { tanggal:'2026-08-26', nama:'Cuci Kilat 2', qty:1, satuan:'kg', harga:9000, subtotal:9000 },
      { tanggal:'2026-08-26', nama:'Setrika 2', qty:1, satuan:'pcs', harga:3000, subtotal:3000 },
    ];
    renderExtraDraftList();
    const rowsBefore = fakeUsageRows.length;
    await submitExtraServiceBatch();
    const inserted = fakeUsageRows.slice(rowsBefore);
    if (inserted.length !== 2) throw new Error('expected 2 newly inserted rows, got ' + inserted.length);
    if (!inserted[0].batch_id || inserted[0].batch_id !== inserted[1].batch_id) {
      throw new Error('submitExtraServiceBatch() must save the same batch_id on every row of one submission: ' + JSON.stringify(inserted));
    }
    closeUsageNotaOptions();
  });

  // --- Undo/confirm delete: deleteUsage() (Paket Bulanan/Tempo "Riwayat Periode Ini" rows) ---
  await step('deleteUsage() asks for confirmation and does NOT delete when cancelled', async () => {
    currentSubscriptionId = 'sub-bulanan-1';
    fakeUsageRows = [
      { id:'dp1', tanggal:'2026-08-05', berat:5, catatan:'', type:'pemakaian', layananNama:'', qty:0, satuan:'', harga:0, subtotal:0 },
    ].map(toDbRow);
    await openSubsDetail('sub-bulanan-1');
    const originalConfirm = window.confirm;
    window.confirm = () => false; // user clicks "Batal"
    await deleteUsage('dp1');
    window.confirm = originalConfirm;
    if (fakeUsageRows.length !== 1) throw new Error('row should NOT have been deleted when confirm() is cancelled');
    closeSubsDetail();
  });

  await step('deleteUsage() deletes after confirmation, then "Urungkan" in the toast restores it', async () => {
    currentSubscriptionId = 'sub-bulanan-1';
    fakeUsageRows = [
      { id:'dp2', tanggal:'2026-08-06', berat:0, catatan:'', type:'layanan_tambahan', layananNama:'Handuk', qty:1, satuan:'pcs', harga:5000, subtotal:5000 },
    ].map(toDbRow);
    await openSubsDetail('sub-bulanan-1');
    const originalConfirm = window.confirm;
    window.confirm = () => true; // user confirms delete
    await deleteUsage('dp2');
    window.confirm = originalConfirm;
    if (fakeUsageRows.length !== 0) throw new Error('row should have been deleted after confirming');
    const toast = document.getElementById('toast');
    if (!toast.classList.contains('has-action')) throw new Error('toast should show an Urungkan (undo) action after delete');
    const btn = toast.querySelector('.toast-action');
    if (!btn || btn.textContent !== 'Urungkan') throw new Error('toast action button missing or mislabeled: ' + (btn && btn.textContent));
    btn.onclick(); // fire the undo handler (async — awaited via the settle delay below)
    await new Promise(r => setTimeout(r, 150));
    if (fakeUsageRows.length !== 1) throw new Error('undo should have re-inserted the deleted row, fakeUsageRows: ' + JSON.stringify(fakeUsageRows));
    const restored = fakeUsageRows[0];
    if (restored.layanan_nama !== 'Handuk' || Number(restored.subtotal) !== 5000) {
      throw new Error('restored row has wrong data: ' + JSON.stringify(restored));
    }
    closeSubsDetail();
  });

  // --- Undo delete: deleteTransaction() (Riwayat Transaksi regular transactions) ---
  await step('deleteTransaction() deletes after confirmation, then "Urungkan" restores it into transactions[]', async () => {
    transactions.push({ id:'del-tx-1', kode:'DEL-1', nama:'Budi Uji', hp:'', tanggal:'2026-08-27', estimasi:null, items:[{nama:'Cuci',qty:1,satuan:'kg',harga:9000,subtotal:9000}], diskon:0, total:9000, dp:9000, status:'lunas', catatan:'' });
    const originalConfirm = window.confirm;
    window.confirm = () => true;
    await deleteTransaction('del-tx-1');
    window.confirm = originalConfirm;
    if (transactions.some(t => t.id === 'del-tx-1')) throw new Error('transaction should be removed after confirmed delete');
    const toast = document.getElementById('toast');
    const btn = toast.querySelector('.toast-action');
    if (!btn || btn.textContent !== 'Urungkan') throw new Error('deleteTransaction toast missing Urungkan action');
    btn.onclick();
    await new Promise(r => setTimeout(r, 150));
    const restored = transactions.find(t => t.kode === 'DEL-1');
    if (!restored || restored.nama !== 'Budi Uji' || restored.total !== 9000) {
      throw new Error('undo should have restored the deleted transaction: ' + JSON.stringify(restored));
    }
  });

  await step('REGRESI (audit 9 Okt 2026): deleteTransaction() HARUS tercatat di edit_log (dulu penghapusan transaksi tidak meninggalkan jejak sama sekali), termasuk saat "Urungkan" dipakai', async () => {
    const before = fakeEditLogRows.length;
    transactions.push({ id:'del-tx-log', kode:'DEL-LOG-1', nama:'Rina Log', hp:'', tanggal:'2026-08-27', estimasi:null, items:[{nama:'Cuci',qty:1,satuan:'kg',harga:15000,subtotal:15000}], diskon:0, total:15000, dp:15000, status:'lunas', catatan:'' });
    const originalConfirm = window.confirm;
    window.confirm = () => true;
    try {
      await deleteTransaction('del-tx-log');
      const deleteLog = fakeEditLogRows.slice(before).find(r => r.entity_type === 'transaction' && r.entity_id === 'del-tx-log');
      if (!deleteLog) throw new Error('REGRESI: deleteTransaction() harus memanggil logEditHistory(\'transaction\', id, ...) sebelum hapus, tidak ada baris edit_log untuk del-tx-log');
      if (!deleteLog.changes[0].from.includes('Rina Log')) throw new Error('log penghapusan harus menyertakan snapshot nama/total yang dihapus: ' + JSON.stringify(deleteLog));

      const toast = document.getElementById('toast');
      const btn = toast.querySelector('.toast-action');
      btn.onclick();
      await new Promise(r => setTimeout(r, 150));
      const restoredId = transactions.find(t => t.kode === 'DEL-LOG-1').id;
      const restoreLog = fakeEditLogRows.find(r => r.entity_type === 'transaction' && r.entity_id === restoredId && r.changes[0].field === '_restored');
      if (!restoreLog) throw new Error('REGRESI: "Urungkan" transaksi juga harus tercatat di edit_log, supaya undo tidak jadi cara diam-diam menghapus jejak hapus di atas');
    } finally {
      window.confirm = originalConfirm;
      transactions = transactions.filter(t => t.kode !== 'DEL-LOG-1');
    }
  });

  // --- Custom shop logo (in-app only, distinct from the fixed auth-screen logo) ---
  await step('shopLogoSrc() falls back to the default SHOP_LOGO_B64 until a custom logo is set', () => {
    settings.logoUrl = null;
    if (shopLogoSrc() !== SHOP_LOGO_B64) throw new Error('expected default logo when logoUrl is null');
    settings.logoUrl = 'data:image/jpeg;base64,CUSTOMLOGO';
    if (shopLogoSrc() !== 'data:image/jpeg;base64,CUSTOMLOGO') throw new Error('expected custom logo once logoUrl is set');
    settings.logoUrl = null;
  });

  await step('BUG NYATA: toko baru (belum pernah isi Profil Toko) TIDAK BOLEH menampilkan nama/logo toko lain sebagai default -- loadSettingsFromDB()/applySettingsToUI() harus jatuh ke placeholder generik, bukan identitas toko tertentu', async () => {
    const savedSettings = settings;
    const savedShopOwnerId = shopOwnerId;
    lastSettingsUpsert = null;
    try {
      // 1. Default global settings (state SEBELUM loadSettingsFromDB() pernah jalan,
      //    persis kondisi user baru daftar) tidak boleh menyebut nama/logo toko manapun.
      if (settings.shopName === 'Laundry Batapas.id') throw new Error('BUG: default shopName global masih hardcode nama toko tertentu (Laundry Batapas.id) -- akan tampil ke SEMUA toko baru yang belum isi Profil Toko');
      if (SHOP_LOGO_B64.startsWith('data:')) throw new Error('BUG: SHOP_LOGO_B64 masih berupa foto asli (data URI) -- harus ikon generik (path file), bukan foto toko tertentu');

      // 2. Baris settings tersimpan TAPI kosong (shop_name/logo_url null, mis. toko baru
      //    yang baru sekali buka Pengaturan tanpa isi apa-apa) -- juga tidak boleh jatuh
      //    ke nama/logo toko tertentu, harus placeholder generik.
      shopOwnerId = 'owner-toko-baru-kosong';
      lastSettingsUpsert = { user_id: shopOwnerId, shop_name: null, logo_url: null };
      await loadSettingsFromDB();
      if (settings.shopName === 'Laundry Batapas.id') throw new Error('BUG: loadSettingsFromDB() dengan shop_name kosong jatuh ke "Laundry Batapas.id" -- toko baru akan salah menampilkan nama toko lain');
      if (settings.logoUrl !== null) throw new Error('logoUrl seharusnya tetap null kalau logo_url di DB kosong');
      if (shopLogoSrc() !== SHOP_LOGO_B64 || SHOP_LOGO_B64.startsWith('data:')) throw new Error('BUG: shopLogoSrc() toko baru menampilkan foto asli, bukan ikon generik: ' + shopLogoSrc());

      // 3. applySettingsToUI() harus merender placeholder generik itu ke DOM appbar,
      //    tidak diam-diam menyisakan teks/gambar toko lama.
      applySettingsToUI();
      const label = document.getElementById('shopNameLabel').textContent;
      if (label === 'Laundry Batapas.id') throw new Error('BUG: appbar shopNameLabel toko baru menampilkan "Laundry Batapas.id": ' + label);
      const appbarLogo = document.getElementById('appbarLogo');
      if (!appbarLogo.src.endsWith(SHOP_LOGO_B64)) throw new Error('appbar logo toko baru seharusnya ikon generik: ' + appbarLogo.src);
    } finally {
      settings = savedSettings;
      shopOwnerId = savedShopOwnerId;
      lastSettingsUpsert = null;
      applySettingsToUI();
    }
  });

  await step('saveShopLogo() persists via a settings upsert and updates the appbar logo', async () => {
    lastSettingsUpsert = null;
    settings.shopName = 'Laundry Uji'; settings.address = ''; settings.phone = ''; settings.note = '';
    await saveShopLogo('data:image/jpeg;base64,NEWLOGO123');
    if (settings.logoUrl !== 'data:image/jpeg;base64,NEWLOGO123') throw new Error('settings.logoUrl not updated');
    if (!lastSettingsUpsert || lastSettingsUpsert.logo_url !== 'data:image/jpeg;base64,NEWLOGO123') {
      throw new Error('logo_url not sent in the settings upsert payload: ' + JSON.stringify(lastSettingsUpsert));
    }
    const appbarLogo = document.getElementById('appbarLogo');
    if (appbarLogo.src !== 'data:image/jpeg;base64,NEWLOGO123') throw new Error('appbar logo <img> src not updated: ' + appbarLogo.src);
  });

  await step('resetShopLogo() clears the custom logo back to the default', async () => {
    const originalConfirm = window.confirm;
    window.confirm = () => true;
    await resetShopLogo();
    window.confirm = originalConfirm;
    if (settings.logoUrl !== null) throw new Error('settings.logoUrl should be null after reset, got ' + settings.logoUrl);
    if (lastSettingsUpsert.logo_url !== null) throw new Error('reset should upsert logo_url:null, got ' + lastSettingsUpsert.logo_url);
    const appbarLogo = document.getElementById('appbarLogo');
    if (!appbarLogo.src.endsWith(SHOP_LOGO_B64)) throw new Error('appbar logo should revert to default SHOP_LOGO_B64 (' + SHOP_LOGO_B64 + '): ' + appbarLogo.src);
  });

  await step('handleLogoFileChange()/insertNoteImage(): menolak file gambar >15MB SEBELUM dibaca ke memori lewat FileReader -- tanpa ini, berkas besar didekode penuh dulu sebelum di-resize, bisa bikin tab browser hang', () => {
    const bigFakeFile = { type: 'image/jpeg', size: 16 * 1024 * 1024 };
    const toastCalls = [];
    const originalShowToast = window.showToast;
    window.showToast = (msg) => toastCalls.push(msg);
    try {
      const fakeInput1 = { value: 'x', files: [bigFakeFile] };
      handleLogoFileChange({ target: fakeInput1 });
      if (!toastCalls.some(m => /besar/i.test(m))) throw new Error('handleLogoFileChange() harus menolak file >15MB dengan toast yang jelas, got: ' + JSON.stringify(toastCalls));
      if (fakeInput1.value !== '') throw new Error('input file harus dikosongkan lagi setelah file besar ditolak');

      toastCalls.length = 0;
      const fakeInput2 = { value: 'x', files: [bigFakeFile] };
      insertNoteImage({ target: fakeInput2 });
      if (!toastCalls.some(m => /besar/i.test(m))) throw new Error('insertNoteImage() harus menolak file >15MB dengan toast yang jelas, got: ' + JSON.stringify(toastCalls));
    } finally {
      window.showToast = originalShowToast;
    }
  });

  await step('The auth-screen (login) logo is a separate hardcoded <img>, unaffected by shopLogoSrc()', () => {
    const authLogoImgs = document.querySelectorAll('#authScreen img');
    if (authLogoImgs.length === 0) throw new Error('expected at least one <img> inside #authScreen');
    const stillDefault = Array.from(authLogoImgs).every(img => img.src.endsWith('/icons/logo-auth.png'));
    if (!stillDefault) throw new Error('auth screen logo should stay the fixed default (icons/logo-auth.png), not follow shopLogoSrc(): ' + Array.from(authLogoImgs).map(i=>i.src).join(', '));
  });

  await step('Layar Daftar: checkbox setuju Syarat & Ketentuan wajib dicentang sebelum handleAuthSubmit() lanjut ke signUp(), dan tersembunyi lagi di mode Masuk', async () => {
    setAuthMode('masuk');
    if (getComputedStyle(document.getElementById('authTosField')).display !== 'none') throw new Error('checkbox S&K seharusnya tersembunyi di mode Masuk');
    if (!document.querySelector('.auth-footer-links').textContent.includes('Syarat & Ketentuan')) throw new Error('footer link S&K/Privasi/Refund harus tetap tampil di layar login (mode Masuk)');

    setAuthMode('daftar');
    if (getComputedStyle(document.getElementById('authTosField')).display === 'none') throw new Error('checkbox S&K seharusnya tampil di mode Daftar');
    if (document.getElementById('authTosCheck').checked) throw new Error('checkbox S&K seharusnya belum tercentang saat baru pindah ke mode Daftar');

    document.getElementById('authEmail').value = 'calon-pelanggan@example.com';
    document.getElementById('authPassword').value = 'password123';
    await handleAuthSubmit();
    if (!document.getElementById('authMsg').textContent.includes('Syarat & Ketentuan')) throw new Error('submit tanpa centang harus diblok dengan pesan wajib setuju S&K, got: ' + document.getElementById('authMsg').textContent);

    document.getElementById('authTosCheck').checked = true;
    await handleAuthSubmit();
    if (document.getElementById('authMsg').textContent.includes('Syarat & Ketentuan')) throw new Error('setelah dicentang, validasi S&K seharusnya tidak lagi menghalangi submit');

    setAuthMode('masuk');
    if (getComputedStyle(document.getElementById('authTosField')).display !== 'none' || document.getElementById('authTosCheck').checked) throw new Error('balik ke mode Masuk harus menyembunyikan & mereset checkbox S&K');
  });

  await step('setAuthMode(): info "pakai email aktif" di field Email cuma tampil di mode Daftar (bukan Masuk) -- mengingatkan user supaya bisa terima & klik link konfirmasi, tanpa bikin layar Masuk jadi berantakan', () => {
    setAuthMode('masuk');
    if (getComputedStyle(document.getElementById('authEmailHint')).display !== 'none') throw new Error('info email aktif seharusnya tersembunyi di mode Masuk (tidak relevan, user ini sudah terkonfirmasi)');
    setAuthMode('daftar');
    if (getComputedStyle(document.getElementById('authEmailHint')).display === 'none') throw new Error('info email aktif harus tampil di mode Daftar');
    setAuthMode('masuk');
  });

  await step('submitNewPassword(): field konfirmasi wajib cocok dengan password baru sebelum updateUser() dipanggil -- mencegah salah ketik password tanpa sadar karena tidak ada tombol lihat password', async () => {
    const originalAuth = { updateUser: sb.auth.updateUser };
    let updateUserCalled = false;
    sb.auth.updateUser = async (args) => { updateUserCalled = true; return { error: null }; };
    try {
      document.getElementById('newPasswordInput').value = 'rahasia123';
      document.getElementById('newPasswordConfirmInput').value = 'rahasia999';
      await submitNewPassword();
      if (updateUserCalled) throw new Error('updateUser() TIDAK boleh dipanggil kalau konfirmasi password tidak cocok');
      if (!document.getElementById('newPasswordMsg').textContent.includes('tidak cocok')) throw new Error('harus ada pesan error konfirmasi tidak cocok, got: ' + document.getElementById('newPasswordMsg').textContent);

      document.getElementById('newPasswordConfirmInput').value = 'rahasia123';
      await submitNewPassword();
      if (!updateUserCalled) throw new Error('updateUser() harus dipanggil begitu password & konfirmasinya cocok');
    } finally {
      sb.auth.updateUser = originalAuth.updateUser;
      document.getElementById('newPasswordInput').value = '';
      document.getElementById('newPasswordConfirmInput').value = '';
    }
  });

  await step('togglePasswordVisibility(inputId, eyeId) bisa dipakai untuk field password manapun (bukan cuma authPassword/eyeIcon hardcoded) -- dipakai newPasswordInput & newPasswordConfirmInput supaya user bisa cek ketikannya sebelum simpan', () => {
    document.getElementById('newPasswordInput').value = 'cekvisibilitas';
    togglePasswordVisibility('newPasswordInput', 'eyeIconNew');
    if (document.getElementById('newPasswordInput').type !== 'text') throw new Error('toggle pertama harus mengubah type jadi text (password terlihat)');
    togglePasswordVisibility('newPasswordInput', 'eyeIconNew');
    if (document.getElementById('newPasswordInput').type !== 'password') throw new Error('toggle kedua harus mengembalikan type ke password (tersembunyi lagi)');
    document.getElementById('newPasswordInput').value = '';
  });

  await step('Event PASSWORD_RECOVERY ditangkap oleh listener di js/00-globals.js (didaftarkan paling awal), bukan cuma listener utama di <script> paling akhir -- regresi bug nyata: link reset password yang diklik di HP dengan sesi lama masih aktif cuma login diam-diam, tidak pernah menampilkan form ganti password, karena listener lama ditunda ke akhir & keburu kelewat event + hash URL-nya', () => {
    document.getElementById('newPasswordModal').classList.remove('show');
    if (!window.__authListeners || window.__authListeners.length < 2) throw new Error('harus ada minimal 2 listener onAuthStateChange terdaftar (js/00-globals.js + <script> akhir index.html), got ' + (window.__authListeners || []).length);
    window.__authListeners.forEach(cb => cb('PASSWORD_RECOVERY', { user: { id: 'recovery-test-user' } }));
    if (!document.getElementById('newPasswordModal').classList.contains('show')) throw new Error('form ganti password harus langsung tampil begitu event PASSWORD_RECOVERY diterima, modal-nya tidak dapat class "show"');
    document.getElementById('newPasswordModal').classList.remove('show');
  });

  // --- Promo footer: "Tinggiran Tech Studio" across every nota surface ---
  await step('WA-text notas (tempo, bulanan, invoice, regular receipt) carry the new promo footer', () => {
    tempoSub.dp = 0;
    currentUsageList = [
      { id:'pf1', tanggal:'2026-08-20', berat:0, catatan:'', type:'layanan_tambahan', layananNama:'Cuci Reguler', qty:1, satuan:'kg', harga:20000, subtotal:20000 },
    ];
    tempoSub._calc = { excessKg:0, excessCost:0, excessRate:0, extraTotal:20000, totalTagihan:20000, sisaBayar:20000, lebihBayar:0, lunasNow:false };
    const texts = [
      tempoUsageNotaTextWA(currentUsageList[0], tempoSub),
      subsInvoiceTextWA(tempoSub),
      receiptTextForWA({ kode:'PF-1', tanggal:'2026-08-27', nama:'Uji', estimasi:null, items:[{nama:'Cuci',qty:1,satuan:'kg',harga:9000,subtotal:9000}], diskon:0, total:9000, dp:9000, status:'lunas' }),
    ];
    texts.forEach((txt, i) => {
      if (!txt.includes('dikembangkan oleh Tinggiran Tech Studio')) throw new Error(`text #${i} missing studio name: ` + txt);
      if (!txt.includes('Bikin Apps & Website Kilat')) throw new Error(`text #${i} missing tagline: ` + txt);
      if (!txt.includes('081293228520')) throw new Error(`text #${i} missing WA number: ` + txt);
      if (!txt.includes('tinggirantech@gmail.com')) throw new Error(`text #${i} missing email: ` + txt);
    });
  });

  await step('PDF/JPG notas render the promo footer with real green-WA / gray-email icon badges', () => {
    const pdfLineSets = [
      buildTempoUsageNotaPDFLines(currentUsageList[0], tempoSub),
      buildSubsInvoicePDFLines(tempoSub),
      buildReceiptPDFLines({ kode:'PF-2', tanggal:'2026-08-27', nama:'Uji', estimasi:null, items:[{nama:'Cuci',qty:1,satuan:'kg',harga:9000,subtotal:9000}], diskon:0, total:9000, dp:9000, status:'lunas' }),
    ];
    pdfLineSets.forEach((L, i) => {
      const nameLine = L.find(l => l.t === 'dikembangkan oleh Tinggiran Tech Studio');
      if (!nameLine || !nameLine.b) throw new Error(`PDF set #${i} missing bold studio name line`);
      if (!L.some(l => l.t === 'Bikin Apps & Website Kilat')) throw new Error(`PDF set #${i} missing tagline line`);
      const waLine = L.find(l => l.icon === 'wa');
      if (!waLine || waLine.t !== '081293228520') throw new Error(`PDF set #${i} missing wa-icon line with the number: ` + JSON.stringify(waLine));
      const emailLine = L.find(l => l.icon === 'email');
      if (!emailLine || emailLine.t !== 'tinggirantech@gmail.com') throw new Error(`PDF set #${i} missing email-icon line: ` + JSON.stringify(emailLine));
    });
  });

  await step('buildNotaCanvas() draws icon-badge lines without throwing (green WA circle + gray email circle)', async () => {
    const L = buildReceiptPDFLines({ kode:'PF-3', tanggal:'2026-08-27', nama:'Uji Canvas', estimasi:null, items:[{nama:'Cuci',qty:1,satuan:'kg',harga:9000,subtotal:9000}], diskon:0, total:9000, dp:9000, status:'lunas' });
    const canvas = await buildNotaCanvas(L, 80);
    if (!canvas || !canvas.width || !canvas.height) throw new Error('buildNotaCanvas did not return a valid canvas');
    const ctx = canvas.getContext('2d');
    // Scan the rendered pixels for the WhatsApp green (#25D366) — confirms the badge was
    // actually painted, not just that the code ran without throwing.
    const imgData = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
    let foundGreen = false;
    for (let p = 0; p < imgData.length; p += 4*23) { // sample, not every pixel (perf)
      if (imgData[p] > 20 && imgData[p] < 55 && imgData[p+1] > 190 && imgData[p+1] < 230 && imgData[p+2] > 90 && imgData[p+2] < 130) {
        foundGreen = true; break;
      }
    }
    if (!foundGreen) throw new Error('expected to find WhatsApp-green (#25D366) pixels in the rendered canvas');
  });

  await step('buildNotaCanvas(): sisi terpanjang gambar dibatasi (~4000px) supaya WhatsApp tidak menolak opsi "Kualitas HD" untuk nota yang isinya panjang (REGRESI: Tempo dengan banyak kunjungan belum ditagih bisa jadi sangat tinggi secara piksel)', async () => {
    const MAX_LONG_EDGE_PX = 4000;
    const shortLines = [{ t: 'Nota pendek', c: true, s: 9 }];
    const shortCanvas = await buildNotaCanvas(shortLines, 80);
    if (Math.max(shortCanvas.width, shortCanvas.height) > MAX_LONG_EDGE_PX) throw new Error('nota pendek seharusnya tidak pernah kena cap resolusi sama sekali, got ' + shortCanvas.width + 'x' + shortCanvas.height);

    const longLines = [];
    for (let i = 0; i < 400; i++) longLines.push({ t: `${i+1}. Baris transaksi panjang nomor ${i+1} -- kunjungan belum ditagih`, s: 8 });
    const longCanvas = await buildNotaCanvas(longLines, 80);
    const longEdge = Math.max(longCanvas.width, longCanvas.height);
    if (longEdge > MAX_LONG_EDGE_PX) throw new Error('nota panjang (400 baris, mis. rekap Tempo) harus di-downscale supaya sisi terpanjang <=' + MAX_LONG_EDGE_PX + 'px (ambang opsi HD WhatsApp), got ' + longEdge);
    if (longCanvas.height <= shortCanvas.height) throw new Error('downscale tidak boleh membuat nota yang isinya lebih panjang malah tampil lebih pendek dari nota singkat -- proporsinya harus tetap terjaga, cuma resolusinya diturunkan');
  });

  await step('REGRESI (ditemukan user 21 Okt 2026): buildNotaCanvas() untuk nota PENDEK (nota transaksi biasa, sedikit baris) harus menghasilkan resolusi yang CUKUP BESAR (>=1.2 megapiksel) -- bukan cuma nota panjang yang perlu resolusi besar untuk ditawari "Kualitas HD" WhatsApp, nota pendek yang terlalu kecil malah TIDAK DITAWARI pilihan itu sama sekali dan langsung kena kompresi standar WA yang merusak teks jadi pecah/tidak terbaca', async () => {
    const realisticShortNotaLines = [
      { t: 'Laundry Bersih Cepat', c:true, b:true, s:12 },
      { t: 'Jl. Melati No. 12, Jakarta', c:true, s:8 },
      { t: '081234567890', c:true, s:8 },
      { t: '--------------------------------', s:9 },
      { t: 'No. Nota      : LND-0187', s:9, indent:14 },
      { t: 'Tanggal       : 07 Okt 2026', s:9, indent:14 },
      { t: 'Pelanggan     : Lia', s:9, indent:14 },
      { t: 'Estimasi      : 10 Okt 2026', s:9, indent:14 },
      { t: '--------------------------------', s:9 },
      { t: 'Cuci Lipat Hemat', s:9 },
      { t: '3.3 kg x Rp8.000', s:8, indent:4 },
      { t: '--------------------------------', s:9 },
      { t: 'TOTAL : Rp26.400', b:true, s:10 },
      { t: 'Uang Muka : Rp0', s:9 },
      { t: 'Sisa Bayar : Rp26.400', s:9 },
      { t: 'Status : BELUM LUNAS', b:true, s:9 },
      { t: '--------------------------------', s:9 },
      { t: 'Terima kasih telah menggunakan jasa laundry kami', c:true, s:8 },
    ];
    const canvas = await buildNotaCanvas(realisticShortNotaLines, 80);
    const megapixels = (canvas.width * canvas.height) / 1_000_000;
    if (megapixels < 1.2) throw new Error('nota pendek yang realistis (18 baris, mirip nota transaksi biasa) menghasilkan kanvas cuma ' + canvas.width + 'x' + canvas.height + ' (' + megapixels.toFixed(2) + ' MP) -- terlalu kecil, berisiko dianggap WhatsApp sebagai gambar kecil yang tidak layak ditawari "Kualitas HD", langsung kena kompresi standar yang merusak teks');
  });

  // REGRESI (21 Okt 2026): user melaporkan tulisan nota kekecilan -- tapi dia sendiri
  // yang mengidentifikasi akar masalahnya BUKAN soal ukuran cetak (itu sudah beres
  // lewat PDF), melainkan margin kiri-kanan yang makan jatah lebar teks, DAN kalau
  // huruf diperbesar begitu saja tanpa margin dikecilkan, satu baris jadi tidak
  // muat. NOTA_FONT_SCALE/NOTA_MARGIN_X_MM (js/10-nota-cetak.js) menaikkan huruf
  // SEKALIGUS mengecilkan margin biar saling mengimbangi, dipakai bareng oleh
  // layoutNotaCanvas() (JPG) & buildNotaPDFBlob() (PDF).
  await step('REGRESI (21 Okt 2026): NOTA_FONT_SCALE memperbesar huruf (JPG lewat ptToPx, PDF lewat doc.setFontSize()) SEKALIGUS NOTA_MARGIN_X_MM mengecilkan margin kiri-kanan (< margin lama 4mm/sisi) di kedua format, supaya lebih besar tanpa jadi gampang tidak muat', async () => {
    if (!(NOTA_FONT_SCALE > 1)) throw new Error('REGRESI: NOTA_FONT_SCALE harus > 1 (huruf diperbesar dari ukuran dasar), got ' + NOTA_FONT_SCALE);
    if (!(NOTA_MARGIN_X_MM < 4)) throw new Error('REGRESI: NOTA_MARGIN_X_MM harus < 4mm (margin lama) -- lebar ekstra inilah yang mengimbangi huruf yang lebih besar, got ' + NOTA_MARGIN_X_MM);

    // JPG: margin kiri/kanan canvas (dalam mm, lepas dari scale berapa pun) harus < 4mm.
    const probe = layoutNotaCanvas([{ t:'Baris uji', s:9 }], 80, 16);
    const marginMmNow = probe.marginX / 16;
    if (marginMmNow >= 4) throw new Error('REGRESI: margin kiri/kanan canvas harus lebih kecil dari margin lama (4mm), got ' + marginMmNow + 'mm');

    // PDF: doc.setFontSize() harus menerima line.s*NOTA_FONT_SCALE, bukan line.s mentah.
    const originalJspdf = window.jspdf;
    const sizes = [];
    class FakeJsPDF {
      constructor(){}
      setFont(){} setFontSize(s){ sizes.push(s); }
      setDrawColor(){} setLineWidth(){}
      getTextWidth(str){ return String(str).length * 2; }
      addImage(){} text(){}
      output(){ return new Blob(['%PDF-fake'], { type: 'application/pdf' }); }
    }
    window.jspdf = { jsPDF: FakeJsPDF };
    try {
      await buildNotaPDFBlob([{ t: 'Baris uji', s:9 }], 80);
      const expected = 9 * NOTA_FONT_SCALE;
      if (sizes.length !== 1 || Math.abs(sizes[0] - expected) > 0.001) throw new Error('REGRESI: doc.setFontSize() harus dipanggil dengan line.s*NOTA_FONT_SCALE (' + expected + '), got ' + JSON.stringify(sizes));
    } finally {
      if (originalJspdf === undefined) delete window.jspdf; else window.jspdf = originalJspdf;
    }
  });

  // REGRESI (22 Okt 2026): user bandingkan foto nota JPG -- baris b:true tidak
  // cukup beda ketebalannya dari baris biasa, dan keduanya masih terasa tipis.
  // Diperbaiki: buildNotaCanvas() sekarang strokeText() + fillText() untuk
  // SEMUA baris (bukan cuma mengandalkan keyword CSS "bold"), dengan lineWidth
  // 2x lebih tebal khusus baris b:true supaya kontras bold vs tidak jelas.
  // buildNotaPDFBlob() analog -- renderingMode:'fillThenStroke' + setLineWidth()
  // 2x lebih tebal untuk b:true.
  await step('REGRESI (22 Okt 2026): buildNotaCanvas() menebalkan SEMUA teks via strokeText()+fillText() (bukan cuma keyword "bold"), dengan lineWidth 2x lebih tebal khusus baris b:true -- supaya ada beda jelas bold vs tidak; buildNotaPDFBlob() analog lewat renderingMode fillThenStroke', async () => {
    const originalStroke = CanvasRenderingContext2D.prototype.strokeText;
    const originalFill = CanvasRenderingContext2D.prototype.fillText;
    const calls = [];
    CanvasRenderingContext2D.prototype.strokeText = function(text, x, y){ calls.push({ fn:'stroke', text, lineWidth: this.lineWidth }); return originalStroke.call(this, text, x, y); };
    CanvasRenderingContext2D.prototype.fillText = function(text, x, y){ calls.push({ fn:'fill', text }); return originalFill.call(this, text, x, y); };
    try {
      await buildNotaCanvas([
        { t: 'Baris Tebal', b:true, s:9 },
        { t: 'Baris Biasa', s:9 },
      ], 80);
      const boldStroke = calls.find(c => c.fn==='stroke' && c.text==='Baris Tebal');
      const normalStroke = calls.find(c => c.fn==='stroke' && c.text==='Baris Biasa');
      const boldFill = calls.find(c => c.fn==='fill' && c.text==='Baris Tebal');
      const normalFill = calls.find(c => c.fn==='fill' && c.text==='Baris Biasa');
      if (!boldStroke || !normalStroke) throw new Error('REGRESI: strokeText() harus dipanggil untuk SEMUA baris (bold maupun biasa), got ' + JSON.stringify(calls));
      if (!boldFill || !normalFill) throw new Error('fillText() harus tetap dipanggil untuk SEMUA baris, got ' + JSON.stringify(calls));
      if (!(boldStroke.lineWidth > normalStroke.lineWidth)) throw new Error('REGRESI: lineWidth strokeText() baris bold harus LEBIH TEBAL dari baris biasa (supaya ada kontras), got bold=' + boldStroke.lineWidth + ' normal=' + normalStroke.lineWidth);
      if (Math.abs(boldStroke.lineWidth / normalStroke.lineWidth - 2) > 0.01) throw new Error('REGRESI: lineWidth baris bold harus tepat 2x baris biasa, got rasio ' + (boldStroke.lineWidth / normalStroke.lineWidth));
    } finally {
      CanvasRenderingContext2D.prototype.strokeText = originalStroke;
      CanvasRenderingContext2D.prototype.fillText = originalFill;
    }

    // PDF: setLineWidth() 2x lebih tebal untuk bold, dan text() dipanggil dengan renderingMode fillThenStroke.
    const originalJspdf2 = window.jspdf;
    const pdfCalls = { lineWidths: [], textOpts: [] };
    class FakeJsPDFBold {
      constructor(){}
      setFont(){} setFontSize(){}
      setDrawColor(){}
      setLineWidth(w){ pdfCalls.lineWidths.push(w); }
      getTextWidth(str){ return String(str).length * 2; }
      addImage(){}
      text(str, x, y, opts){ pdfCalls.textOpts.push({ str, renderingMode: opts && opts.renderingMode }); }
      output(){ return new Blob(['%PDF-fake'], { type: 'application/pdf' }); }
    }
    window.jspdf = { jsPDF: FakeJsPDFBold };
    try {
      await buildNotaPDFBlob([
        { t: 'Baris Tebal', b:true, s:9 },
        { t: 'Baris Biasa', s:9 },
      ], 80);
      if (pdfCalls.lineWidths.length !== 2) throw new Error('REGRESI: setLineWidth() harus dipanggil per baris, got ' + JSON.stringify(pdfCalls.lineWidths));
      if (Math.abs(pdfCalls.lineWidths[0] / pdfCalls.lineWidths[1] - 2) > 0.01) throw new Error('REGRESI: setLineWidth() baris bold harus 2x baris biasa, got ' + JSON.stringify(pdfCalls.lineWidths));
      if (!pdfCalls.textOpts.every(o => o.renderingMode === 'fillThenStroke')) throw new Error('REGRESI: doc.text() harus selalu dipanggil dengan renderingMode "fillThenStroke" (isi + garis tepi) supaya lebih tebal, got ' + JSON.stringify(pdfCalls.textOpts));
    } finally {
      if (originalJspdf2 === undefined) delete window.jspdf; else window.jspdf = originalJspdf2;
    }
  });

  // --- Regression: on desktop, "Unduh Gambar" opened the OS-level Share sheet (Windows/Mac),
  // which only lists other apps to share to and has NO plain "save file" option -- so a desktop
  // user could never actually open the receipt image except by sending it through one of those
  // apps. navigator.canShare({files}) reports true on desktop Chromium/Edge too, so the bug was
  // using that alone to decide; the fix also requires a mobile user agent. ---
  await step('shareOrDownloadNotaImage(): Web Share API (dialog Share OS) hanya dipakai di HP -- desktop selalu langsung unduh biasa meski browser lapor canShare mendukung', async () => {
    const originalCanShare = navigator.canShare;
    const originalShare = navigator.share;
    const originalCreateElement = document.createElement.bind(document);
    let shareCalls = 0;
    let clickedDownloads = [];
    navigator.canShare = () => true;
    navigator.share = async () => { shareCalls++; };
    document.createElement = (tag) => {
      const el = originalCreateElement(tag);
      if (tag === 'a') {
        const originalClick = el.click.bind(el);
        el.click = () => { clickedDownloads.push(el.download); originalClick(); };
      }
      return el;
    };
    const setUA = (ua) => Object.defineProperty(navigator, 'userAgent', { value: ua, configurable: true });
    try {
      const lines = [{ t: 'Test', s: 9 }];

      setUA('Mozilla/5.0 (Linux; Android 13; SM-A125F) AppleWebKit/537.36 Chrome/120.0 Mobile Safari/537.36');
      shareCalls = 0; clickedDownloads = [];
      await shareOrDownloadNotaImage(lines, 'Test-Mobile', 80, 'Test');
      if (shareCalls !== 1) throw new Error('HP (Android UA) seharusnya memakai navigator.share(), got shareCalls=' + shareCalls);
      if (clickedDownloads.length !== 0) throw new Error('HP seharusnya TIDAK ikut memicu <a download>.click() kalau navigator.share() jalan');

      setUA('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36');
      shareCalls = 0; clickedDownloads = [];
      await shareOrDownloadNotaImage(lines, 'Test-Desktop', 80, 'Test');
      if (shareCalls !== 0) throw new Error('BUG: desktop (Windows UA) tidak boleh membuka dialog Share OS (tidak ada opsi simpan biasa di sana) meski canShare melaporkan dukung, got shareCalls=' + shareCalls);
      if (clickedDownloads.length !== 1 || !clickedDownloads[0].startsWith('Test-Desktop')) throw new Error('desktop seharusnya langsung memicu <a download>.click() biasa, got ' + JSON.stringify(clickedDownloads));
    } finally {
      navigator.canShare = originalCanShare;
      navigator.share = originalShare;
      document.createElement = originalCreateElement;
      delete navigator.userAgent;
    }
  });

  // Regression: nota yang di-download JPG-nya tajam, tapi begitu dibagikan lewat WA
  // hasilnya buram -- WhatsApp SELALU mengompres ulang file yang dikirim sebagai foto
  // (JPG/PNG), berapa pun tinggi resolusi sumbernya, tapi TIDAK PERNAH mengompres file
  // PDF (dikirim sebagai dokumen apa adanya). buildNotaPDFBlob()/shareOrDownloadNotaPDF()
  // (js/10-nota-cetak.js) adalah opsi baru supaya user bisa memilih kirim PDF kalau mau
  // hasil yang pasti tajam. window.jspdf sungguhan tidak bisa dimuat di sandbox test ini
  // (CDN di-stub kosong oleh page.route() di atas -- lihat komentar di awal file ini),
  // jadi di sini window.jspdf DIPALSUKAN supaya logic pembungkusan baris & pemanggilan
  // API jsPDF-nya tetap bisa diverifikasi tanpa jaringan sungguhan.
  await step('buildNotaPDFBlob(): membungkus lines yang sama dengan versi JPG, pakai font courier monospace, dan rata tengah/indent sesuai flag c/indent tiap baris', async () => {
    const originalJspdf = window.jspdf;
    const calls = { texts: [], fonts: [], sizes: [], formats: [], images: [] };
    class FakeJsPDF {
      constructor(opts){ calls.formats.push(opts.format); }
      setFont(family, style){ calls.fonts.push(`${family}:${style}`); }
      setFontSize(s){ calls.sizes.push(s); }
      setDrawColor(){} setLineWidth(){}
      getTextWidth(str){ return String(str).length * 2; }
      addImage(data, format, x, y, w, h){ calls.images.push({ data, format, x, y, w, h }); }
      text(str, x, y, opts){ calls.texts.push({ str, x, y, align: opts && opts.align }); }
      output(type){ return new Blob(['%PDF-fake'], { type: 'application/pdf' }); }
    }
    window.jspdf = { jsPDF: FakeJsPDF };
    try {
      const lines = [
        { t: 'Toko Laundry Saya', c:true, b:true, s:12 },
        { t: `${'Pelanggan'}  : Budi`, s:9, indent:13 },
        { t: 'Baris biasa rata kiri', s:9 },
      ];
      const blob = await buildNotaPDFBlob(lines, 80);
      if (!(blob instanceof Blob)) throw new Error('buildNotaPDFBlob() harus mengembalikan Blob');
      if (calls.formats.length !== 1) throw new Error('jsPDF harus dibuat tepat sekali');
      const [w, h] = calls.formats[0];
      if (w !== 80) throw new Error('lebar halaman PDF harus sama dengan pageWidthMm yang diminta (80), got ' + w);
      if (!(h > 0)) throw new Error('tinggi halaman PDF harus dihitung dari jumlah baris, got ' + h);
      if (!calls.fonts.every(f => f.startsWith('courier:'))) throw new Error('semua baris harus pakai font courier (monospace, sama seperti versi JPG): ' + JSON.stringify(calls.fonts));
      const centered = calls.texts.find(c => c.str === 'Toko Laundry Saya');
      if (!centered || centered.align !== 'center') throw new Error('baris berflag c:true harus dirender rata tengah: ' + JSON.stringify(centered));
      const leftAligned = calls.texts.find(c => c.str === 'Baris biasa rata kiri');
      if (!leftAligned || leftAligned.align) throw new Error('baris tanpa flag c harus rata kiri (align tidak diset): ' + JSON.stringify(leftAligned));
    } finally {
      if (originalJspdf === undefined) delete window.jspdf; else window.jspdf = originalJspdf;
    }
  });

  // Regression, 3 iterasi: (1) user melaporkan (screenshot PDF asli) versi
  // PERTAMA buildNotaPDFBlob() tidak menggambar logo toko maupun ikon WA/Email
  // sama sekali -- cuma teks polos. (2) Perbaikan pertama (label teks
  // berwarna "WA:"/"Email:") DITOLAK -- masih cuma tulisan. (3) Perbaikan
  // kedua (bentuk vektor buatan sendiri: roundedRect+circle polos) JUGA
  // DITOLAK -- user melampirkan screenshot logo WhatsApp asli dan menegaskan
  // hasilnya masih salah/tidak mirip. Perbaikan final: svgStringToPNGDataURL()
  // merasterisasi iconBadgeSVG() yang SAMA PERSIS dipakai nota versi HTML
  // (bubble hijau + gagang telepon asli, amplop + flap merah asli) jadi PNG,
  // lalu di-addImage() -- dijamin identik bentuknya, bukan reka ulang lagi.
  await step('buildNotaPDFBlob(): menggambar logo toko DAN ikon WA/Email lewat addImage() memakai SVG yang sama persis dengan iconBadgeSVG() (bukan reka ulang bentuk sendiri)', async () => {
    const originalJspdf = window.jspdf;
    const calls = { texts: [], images: [] };
    class FakeJsPDF {
      constructor(){}
      setFont(){} setFontSize(){}
      setDrawColor(){} setLineWidth(){}
      getTextWidth(str){ return String(str).length * 2; }
      addImage(data, format, x, y, w, h){ calls.images.push({ data, format, x, y, w, h }); }
      text(str, x, y, opts){ calls.texts.push({ str, x, y, align: opts && opts.align }); }
      output(){ return new Blob(['%PDF-fake'], { type: 'application/pdf' }); }
    }
    window.jspdf = { jsPDF: FakeJsPDF };
    try {
      const lines = [
        { t: '081293228520', c:true, s:6, icon:'wa' },
        { t: 'tinggirantech@gmail.com', c:true, s:6, icon:'email' },
      ];
      await buildNotaPDFBlob(lines, 80);
      // 3 gambar: logo toko + ikon WA + ikon Email, semuanya lewat addImage() PNG.
      if (calls.images.length !== 3) throw new Error('harus ada tepat 3 addImage() (logo + ikon WA + ikon Email), got ' + calls.images.length + ': ' + JSON.stringify(calls.images.map(i=>({x:i.x,y:i.y,w:i.w}))));
      if (!calls.images.every(img => img.format === 'PNG' && String(img.data).startsWith('data:image/png'))) throw new Error('semua gambar (logo & ikon) harus berupa data URL PNG: ' + JSON.stringify(calls.images));
      const logoImg = calls.images.find(img => img.w === 16 && img.h === 16);
      if (!logoImg) throw new Error('logo toko harus digambar 16x16mm (sama seperti buildNotaCanvas): ' + JSON.stringify(calls.images));
      const iconImgs = calls.images.filter(img => img !== logoImg);
      if (iconImgs.length !== 2) throw new Error('harus ada tepat 2 gambar ikon (WA & Email) selain logo: ' + JSON.stringify(calls.images));

      // Teks yang dicetak untuk baris icon harus PERSIS isi aslinya, tanpa
      // prefix "WA:"/"Email:" apa pun (itu perbaikan yang sudah ditolak user).
      if (calls.texts.some(c => c.str === 'WA: ' || c.str === 'Email: ')) throw new Error('REGRESI: masih pakai label teks "WA:"/"Email:" alih-alih ikon gambar sungguhan');
      if (!calls.texts.some(c => c.str === '081293228520')) throw new Error('nomor WA aslinya (tanpa prefix) tetap harus tercetak');
      if (!calls.texts.some(c => c.str === 'tinggirantech@gmail.com')) throw new Error('alamat email aslinya (tanpa prefix) tetap harus tercetak');
    } finally {
      if (originalJspdf === undefined) delete window.jspdf; else window.jspdf = originalJspdf;
    }
  });

  await step('shareOrDownloadNotaPDF()/downloadReceiptPDF(): menghasilkan file .pdf (bukan .jpg), dan tetap ikut pola isMobileDevice() yang sama seperti shareOrDownloadNotaImage()', async () => {
    const originalJspdf = window.jspdf;
    class FakeJsPDF {
      constructor(){}
      setFont(){} setFontSize(){}
      setDrawColor(){} setLineWidth(){}
      getTextWidth(str){ return String(str).length * 2; }
      addImage(){}
      text(){}
      output(){ return new Blob(['%PDF-fake'], { type: 'application/pdf' }); }
    }
    window.jspdf = { jsPDF: FakeJsPDF };
    const originalCanShare = navigator.canShare;
    const originalShare = navigator.share;
    const originalCreateElement = document.createElement.bind(document);
    let shareCalls = [];
    let clickedDownloads = [];
    navigator.canShare = () => true;
    navigator.share = async (data) => { shareCalls.push(data); };
    document.createElement = (tag) => {
      const el = originalCreateElement(tag);
      if (tag === 'a') {
        const originalClick = el.click.bind(el);
        el.click = () => { clickedDownloads.push(el.download); originalClick(); };
      }
      return el;
    };
    const setUA = (ua) => Object.defineProperty(navigator, 'userAgent', { value: ua, configurable: true });
    const originalTransactions = transactions;
    const originalNotaShareTrxId = notaShareTrxId;
    try {
      const trx = { id:'test-pdf-trx-id', kode:'PF-PDF-1', tanggal:'2026-09-26', nama:'Uji PDF', estimasi:null, items:[{nama:'Cuci',qty:1,satuan:'kg',harga:9000,subtotal:9000}], diskon:0, total:9000, dp:9000, status:'lunas' };
      transactions = transactions.slice();
      transactions.push(trx);
      notaShareTrxId = trx.id;

      setUA('Mozilla/5.0 (Linux; Android 13; SM-A125F) AppleWebKit/537.36 Chrome/120.0 Mobile Safari/537.36');
      shareCalls = []; clickedDownloads = [];
      await downloadReceiptPDF();
      if (shareCalls.length !== 1) throw new Error('HP (Android UA) seharusnya memakai navigator.share(), got ' + shareCalls.length);
      if (shareCalls[0].files[0].type !== 'application/pdf') throw new Error('file yang dibagikan harus bertipe application/pdf, got ' + shareCalls[0].files[0].type);
      if (!shareCalls[0].files[0].name.endsWith('.pdf')) throw new Error('nama file yang dibagikan harus berakhiran .pdf, got ' + shareCalls[0].files[0].name);

      setUA('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36');
      shareCalls = []; clickedDownloads = [];
      await downloadReceiptPDF();
      if (shareCalls.length !== 0) throw new Error('desktop tidak boleh membuka dialog Share OS untuk PDF juga (sama seperti versi JPG), got ' + shareCalls.length);
      if (clickedDownloads.length !== 1 || !clickedDownloads[0].endsWith('.pdf')) throw new Error('desktop seharusnya langsung mengunduh file .pdf biasa, got ' + JSON.stringify(clickedDownloads));
    } finally {
      transactions = originalTransactions;
      notaShareTrxId = originalNotaShareTrxId;
      navigator.canShare = originalCanShare;
      navigator.share = originalShare;
      document.createElement = originalCreateElement;
      delete navigator.userAgent;
      if (originalJspdf === undefined) delete window.jspdf; else window.jspdf = originalJspdf;
    }
  });

  // Regression: user melaporkan nota JPG DULU tetap tajam saat dibagikan lewat WA
  // -- akar masalahnya adalah jalur "Foto" WA (MIME image/*) yang SELALU dikompres
  // ulang WhatsApp sendiri, sedangkan jalur "Dokumen" (MIME lain) TIDAK PERNAH
  // dikompres. Percobaan PERTAMA (membagikan file lewat navigator.share() dengan
  // MIME application/octet-stream supaya WA menganggapnya Dokumen) GAGAL di HP
  // asli: Chrome/Android sendiri menolak berbagi file dengan ekstensi .jpg tapi
  // MIME yang tidak cocok -- navigator.canShare() jatuh ke unduh biasa, dan
  // WhatsApp tetap menerimanya sebagai foto (dikompres) kalau dibagikan manual
  // dari galeri. shareNotaImageAsDocument() sekarang SENGAJA tidak pernah
  // memanggil navigator.share() sama sekali -- selalu memaksa unduh file, lalu
  // memandu user lewat alert() untuk melampirkan manual sebagai "Dokumen" di
  // dalam app WhatsApp sendiri (satu-satunya cara yang benar-benar terbukti
  // tidak dikompres).
  await step('shareNotaImageAsDocument()/downloadReceiptImageHD(): TIDAK PERNAH memanggil navigator.share() (percobaan MIME palsu sudah terbukti gagal di HP asli) -- selalu unduh file -HD.jpg lalu memandu user lewat alert() untuk lampir manual sebagai Dokumen di WhatsApp', async () => {
    const originalCanShare = navigator.canShare;
    const originalShare = navigator.share;
    const originalAlert = window.alert;
    const originalCreateElement = document.createElement.bind(document);
    let shareCalls = 0;
    let alertMessages = [];
    let clickedDownloads = [];
    navigator.canShare = () => true; // meski browser LAPOR mendukung, fungsi ini tidak boleh memakainya
    navigator.share = async () => { shareCalls++; };
    window.alert = (msg) => { alertMessages.push(msg); };
    document.createElement = (tag) => {
      const el = originalCreateElement(tag);
      if (tag === 'a') {
        const originalClick = el.click.bind(el);
        el.click = () => { clickedDownloads.push(el.download); originalClick(); };
      }
      return el;
    };
    const setUA = (ua) => Object.defineProperty(navigator, 'userAgent', { value: ua, configurable: true });
    const originalTransactions = transactions;
    const originalNotaShareTrxId = notaShareTrxId;
    try {
      const trx = { id:'test-jpghd-trx-id', kode:'PF-JPGHD-1', tanggal:'2026-09-26', nama:'Uji JPG HD', estimasi:null, items:[{nama:'Cuci',qty:1,satuan:'kg',harga:9000,subtotal:9000}], diskon:0, total:9000, dp:9000, status:'lunas' };
      transactions = transactions.slice();
      transactions.push(trx);
      notaShareTrxId = trx.id;

      // Mobile MAUPUN desktop -- hasilnya harus sama persis (skip share, unduh, alert).
      for (const ua of [
        'Mozilla/5.0 (Linux; Android 13; SM-A125F) AppleWebKit/537.36 Chrome/120.0 Mobile Safari/537.36',
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36',
      ]) {
        setUA(ua);
        shareCalls = 0; alertMessages = []; clickedDownloads = [];
        await downloadReceiptImageHD();
        if (shareCalls !== 0) throw new Error('shareNotaImageAsDocument() tidak boleh memanggil navigator.share() sama sekali (UA=' + ua + '), got ' + shareCalls);
        if (clickedDownloads.length !== 1 || !clickedDownloads[0].endsWith('-HD.jpg')) throw new Error('harus langsung mengunduh file berakhiran -HD.jpg, got ' + JSON.stringify(clickedDownloads));
        if (alertMessages.length !== 1) throw new Error('harus menampilkan alert() panduan tepat sekali, got ' + alertMessages.length);
        if (!alertMessages[0].includes('Dokumen') || !alertMessages[0].includes('WhatsApp')) throw new Error('alert() harus memandu lampir manual sebagai Dokumen di WhatsApp: ' + alertMessages[0]);
      }
    } finally {
      transactions = originalTransactions;
      notaShareTrxId = originalNotaShareTrxId;
      navigator.canShare = originalCanShare;
      navigator.share = originalShare;
      window.alert = originalAlert;
      document.createElement = originalCreateElement;
      delete navigator.userAgent;
    }
  });

  // REGRESI UX (21 Okt 2026): user melaporkan menu "Kirim Nota" lama (7 tombol --
  // WA/WA Business/JPG/JPG HD/PDF/Cetak Bluetooth/Cetak AirPrint, istilah JPG/HD/PDF
  // sekaligus) "sangat rumit dan membingungkan" buat dijelaskan ke user awam.
  // Disederhanakan jadi 3 tombol per modal nota (Kirim via WhatsApp / Cetak / Simpan
  // sebagai Gambar), dengan submenu "Cetak" generik (openPrintOptions/closePrintOptions/
  // runPrintOption) dipakai bareng oleh semua jenis nota -- tes ini pastikan submenunya
  // benar2 merutekan ke fungsi cetak yang tepat (Bluetooth/Browser/PDF) tanpa salah pilih.
  await step('openPrintOptions()/runPrintOption()/closePrintOptions(): submenu "Cetak" generik merutekan ke bluetooth/browser/pdf yang benar sesuai jenis nota, dan modal tertutup lagi setelahnya', async () => {
    const modal = document.getElementById('printOptionsModal');
    let calls = { bluetooth: 0, browser: 0, pdf: 0 };
    const target = {
      bluetooth: () => { calls.bluetooth++; },
      browser: () => { calls.browser++; },
      pdf: () => { calls.pdf++; },
    };
    try {
      if (modal.classList.contains('show')) throw new Error('printOptionsModal harus tertutup sebelum dibuka');

      openPrintOptions(target);
      if (!modal.classList.contains('show')) throw new Error('openPrintOptions() harus menampilkan printOptionsModal');

      runPrintOption('browser');
      if (modal.classList.contains('show')) throw new Error('runPrintOption() harus menutup printOptionsModal lagi');
      if (calls.browser !== 1 || calls.bluetooth !== 0 || calls.pdf !== 0) throw new Error('runPrintOption("browser") harus memanggil TEPAT target.browser(), got ' + JSON.stringify(calls));

      calls = { bluetooth: 0, browser: 0, pdf: 0 };
      openPrintOptions(target);
      runPrintOption('pdf');
      if (calls.pdf !== 1 || calls.bluetooth !== 0 || calls.browser !== 0) throw new Error('runPrintOption("pdf") (tombol "Simpan untuk Dicetak Nanti") harus memanggil TEPAT target.pdf(), got ' + JSON.stringify(calls));

      calls = { bluetooth: 0, browser: 0, pdf: 0 };
      openPrintOptions(target);
      runPrintOption('bluetooth');
      if (calls.bluetooth !== 1 || calls.browser !== 0 || calls.pdf !== 0) throw new Error('runPrintOption("bluetooth") harus memanggil TEPAT target.bluetooth(), got ' + JSON.stringify(calls));

      // closePrintOptions() manual (tombol X) tidak boleh memanggil fungsi apa pun.
      calls = { bluetooth: 0, browser: 0, pdf: 0 };
      openPrintOptions(target);
      closePrintOptions();
      if (modal.classList.contains('show')) throw new Error('closePrintOptions() harus menutup printOptionsModal');
      if (calls.bluetooth !== 0 || calls.browser !== 0 || calls.pdf !== 0) throw new Error('closePrintOptions() TIDAK BOLEH memanggil target apa pun, got ' + JSON.stringify(calls));
    } finally {
      closePrintOptions();
    }
  });

  await step('Tombol "Cetak" di modal nota (Transaksi/Timbangan/Rekap Pelanggan/Tagihan Paket) membuka printOptionsModal dengan 3 fungsi cetak (bluetooth/browser/pdf) sudah benar', () => {
    const cetakHandlers = {
      receiptShareModal: 'openPrintOptions({bluetooth:printReceiptBluetooth, browser:printReceiptViaBrowser, pdf:downloadReceiptPDF})',
      usageNotaModal: 'openPrintOptions({bluetooth:printUsageNotaBluetooth, browser:printUsageNotaViaBrowser, pdf:downloadUsageNotaPDF})',
      rekapShareModal: 'openPrintOptions({bluetooth:printRekapPelangganBluetooth, browser:printRekapPelangganViaBrowser, pdf:downloadRekapPelangganPDF})',
      subsInvoiceShareModal: 'openPrintOptions({bluetooth:printSubsInvoiceBluetooth, browser:printSubsInvoiceViaBrowser, pdf:downloadSubsInvoicePDF})',
    };
    for (const [modalId, expectedOnclick] of Object.entries(cetakHandlers)) {
      const modal = document.getElementById(modalId);
      if (!modal) throw new Error(modalId + ' tidak ditemukan di DOM');
      const btn = Array.from(modal.querySelectorAll('button')).find(b => b.getAttribute('onclick') === expectedOnclick);
      if (!btn) throw new Error(modalId + ' tidak punya tombol "Cetak" dengan onclick persis: ' + expectedOnclick);
      if (!btn.textContent.includes('Cetak')) throw new Error(modalId + ': tombol submenu Cetak harus berlabel "Cetak", got "' + btn.textContent + '"');
    }
  });

  // REGRESI BERLAPIS di tombol "Kirim via WhatsApp" (21 Okt 2026), ditemukan
  // berurutan lewat laporan nyata user:
  // 1) Desktop: dulu cuma pakai fungsi yang SAMA PERSIS dengan "Simpan sebagai
  //    Gambar" -- navigator.share() cuma dicoba kalau isMobileDevice(), jadi di
  //    desktop SELALU jatuh ke unduh biasa tanpa WA apa pun ("malah jadi
  //    download nota").
  // 2) Nomor WA pelanggan kosong: toast-nya tidak pernah menyebut WhatsApp sama
  //    sekali, user mengira tombolnya rusak padahal cuma nomornya belum diisi.
  // 3) Nomor WA terisi: chat WhatsApp Web kebuka ke kontak yang benar TAPI
  //    filenya tidak ikut terlampir ("cuma chat kosong") -- instruksi lampir
  //    manual dulu cuma showToast() yang langsung terlewat begitu fokus
  //    berpindah ke tab baru yang dibuka window.open().
  // 4) Di HP: user melaporkan "yang muncul banyak pilihan, ada wa, download,
  //    share dan lain-lain" -- ternyata tombol ini MASIH memanggil
  //    navigator.share() di mobile (warisan shareOrDownloadNotaImage()),
  //    menyerahkan pilihan ke share sheet OS generik, BUKAN langsung ke WA.
  //    Permintaan tegas user: "harusnya hanya kirim lewat wa... langsung buka
  //    wa, jika di nota ada nomornya langsung masuk ke chat, jika tidak ada
  //    nomor cukup buka sampai halaman depan wa" -- behavior-nya harus SAMA
  //    PERSIS di semua platform, tidak ada percabangan isMobileDevice() lagi.
  //
  // Diperbaiki TUNTAS lewat shareNotaViaWhatsApp() (js/10-nota-cetak.js) --
  // fungsi BARU yang TERPISAH TOTAL dari shareOrDownloadNotaImage() (bukan lagi
  // varian dengan parameter tambahan), dipakai KHUSUS tombol "Kirim via
  // WhatsApp" di ke-4 modal nota, TIDAK PERNAH memanggil navigator.share() di
  // platform apa pun: selalu unduh file -> alert() (modal, wajib di-OK, sebut
  // WhatsApp) -> openWA() langsung (ke nomor kalau ada, ke halaman depan WA
  // kalau tidak). shareOrDownloadNotaImage() sendiri DIKEMBALIKAN ke versi
  // aslinya (tanpa parameter WA apa pun) -- cuma dipakai "Simpan sebagai
  // Gambar", yang MASIH BOLEH pakai navigator.share() di mobile (itu memang
  // tombol "simpan/bagikan ke mana saja", bukan "kirim WA").
  await step('shareNotaViaWhatsApp()/sendReceiptImageWA(): TIDAK PERNAH memanggil navigator.share() (share sheet generik) di platform APA PUN -- selalu alert() panduan lampir manual SEBELUM openWA() langsung ke chat kontak (atau halaman depan WA kalau nomor kosong); downloadReceiptImage() ("Simpan sebagai Gambar") TIDAK terpengaruh sama sekali', async () => {
    const originalCanShare = navigator.canShare;
    const originalShare = navigator.share;
    const originalOpen = window.open;
    const originalAlert = window.alert;
    const originalCreateElement = document.createElement.bind(document);
    const setUA = (ua) => Object.defineProperty(navigator, 'userAgent', { value: ua, configurable: true });
    const originalTransactions = transactions;
    const originalNotaShareTrxId = notaShareTrxId;
    let shareCalls, openedUrls, clickedDownloads, alertMessages, callOrder;
    navigator.canShare = () => true;
    navigator.share = async (data) => { shareCalls.push(data); };
    window.open = (url) => { openedUrls.push(url); callOrder.push('open:' + url); return { closed: false }; };
    window.alert = (msg) => { alertMessages.push(msg); callOrder.push('alert'); };
    document.createElement = (tag) => {
      const el = originalCreateElement(tag);
      if (tag === 'a') {
        const originalClick = el.click.bind(el);
        el.click = () => { clickedDownloads.push(el.download); originalClick(); };
      }
      return el;
    };
    const UAS = {
      desktop: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36',
      mobile: 'Mozilla/5.0 (Linux; Android 13; SM-A125F) AppleWebKit/537.36 Chrome/120.0 Mobile Safari/537.36',
    };
    try {
      const trx = { id:'test-wadesktop-trx-id', kode:'PF-WADESK-1', tanggal:'2026-10-21', nama:'Uji WA', hp:'081234567890', estimasi:null, items:[{nama:'Cuci',qty:1,satuan:'kg',harga:9000,subtotal:9000}], diskon:0, total:9000, dp:9000, status:'lunas' };
      transactions = transactions.slice();
      transactions.push(trx);
      notaShareTrxId = trx.id;

      // REGRESI 1 & 4: "Kirim via WhatsApp" dengan nomor terisi -> di DESKTOP
      // MAUPUN MOBILE harus SAMA: TIDAK PERNAH navigator.share(), langsung
      // openWA() ke nomor pelanggan, alert() panduan (sebut WhatsApp) SEBELUM itu.
      for (const [platform, ua] of Object.entries(UAS)) {
        setUA(ua);
        shareCalls = []; openedUrls = []; clickedDownloads = []; alertMessages = []; callOrder = [];
        await sendReceiptImageWA();
        if (shareCalls.length !== 0) throw new Error(`REGRESI (${platform}): "Kirim via WhatsApp" TIDAK BOLEH memanggil navigator.share() (share sheet generik) sama sekali, got ` + shareCalls.length);
        if (clickedDownloads.length !== 1) throw new Error(`(${platform}) tetap harus mengunduh file gambarnya, got ` + JSON.stringify(clickedDownloads));
        if (openedUrls.length !== 1 || !openedUrls[0].startsWith('https://wa.me/' + normalizePhone(trx.hp))) throw new Error(`REGRESI (${platform}): harus langsung membuka WhatsApp ke nomor pelanggan, got ` + JSON.stringify(openedUrls));
        if (alertMessages.length !== 1 || !alertMessages[0].toLowerCase().includes('whatsapp')) throw new Error(`REGRESI (${platform}): harus ada alert() panduan yang menyebut WhatsApp SEBELUM WA dibuka, got ` + JSON.stringify(alertMessages));
        if (callOrder.join(',') !== 'alert,open:' + openedUrls[0]) throw new Error(`REGRESI (${platform}): alert() harus tampil SEBELUM openWA() -- urutan salah, got ` + JSON.stringify(callOrder));
      }

      // REGRESI 2: nomor WA pelanggan kosong -> TETAP unduh (tidak diblokir),
      // alert() tetap menyebut WhatsApp (bukan toast generik yang bikin user
      // mengira tombolnya rusak), TAPI openWA()-nya ke HALAMAN DEPAN WA
      // (wa.me/?text=, bukan ke nomor acak) -- konsisten di semua platform juga.
      trx.hp = '';
      for (const [platform, ua] of Object.entries(UAS)) {
        setUA(ua);
        shareCalls = []; openedUrls = []; clickedDownloads = []; alertMessages = []; callOrder = [];
        await sendReceiptImageWA();
        if (shareCalls.length !== 0) throw new Error(`REGRESI (${platform}, nomor kosong): TIDAK BOLEH memanggil navigator.share(), got ` + shareCalls.length);
        if (clickedDownloads.length !== 1) throw new Error(`(${platform}, nomor kosong): REGRESI -- tidak boleh memblokir unduhan gambarnya, got ` + JSON.stringify(clickedDownloads));
        if (openedUrls.length !== 1 || openedUrls[0] !== 'https://wa.me/?text=') throw new Error(`REGRESI (${platform}, nomor kosong): harus tetap buka halaman depan WhatsApp (wa.me/?text=, biar user pilih kontak sendiri), got ` + JSON.stringify(openedUrls));
        if (alertMessages.length !== 1 || !alertMessages[0].toLowerCase().includes('whatsapp')) throw new Error(`REGRESI (${platform}, nomor kosong): alert() tetap harus menyebut WhatsApp, got ` + JSON.stringify(alertMessages));
      }
      trx.hp = '081234567890';

      // "Simpan sebagai Gambar" (downloadReceiptImage) SENGAJA TIDAK diubah sama
      // sekali oleh refactor ini -- mobile MASIH pakai navigator.share() (benar,
      // itu tombol "simpan/bagikan ke mana saja"), desktop MASIH unduh polos
      // tanpa alert()/WA apa pun.
      setUA(UAS.mobile);
      shareCalls = []; openedUrls = []; clickedDownloads = []; alertMessages = [];
      await downloadReceiptImage();
      if (shareCalls.length !== 1) throw new Error('"Simpan sebagai Gambar" di mobile seharusnya TETAP memakai navigator.share(), got ' + shareCalls.length);
      if (openedUrls.length !== 0 || alertMessages.length !== 0) throw new Error('"Simpan sebagai Gambar" TIDAK BOLEH membuka WA atau menampilkan alert() apa pun, got ' + JSON.stringify({openedUrls, alertMessages}));

      setUA(UAS.desktop);
      shareCalls = []; openedUrls = []; clickedDownloads = []; alertMessages = [];
      await downloadReceiptImage();
      if (clickedDownloads.length !== 1) throw new Error('"Simpan sebagai Gambar" di desktop tetap harus mengunduh file, got ' + JSON.stringify(clickedDownloads));
      if (openedUrls.length !== 0 || alertMessages.length !== 0) throw new Error('"Simpan sebagai Gambar" di desktop TIDAK BOLEH membuka WA atau menampilkan alert() apa pun, got ' + JSON.stringify({openedUrls, alertMessages}));
    } finally {
      transactions = originalTransactions;
      notaShareTrxId = originalNotaShareTrxId;
      navigator.canShare = originalCanShare;
      navigator.share = originalShare;
      window.open = originalOpen;
      window.alert = originalAlert;
      document.createElement = originalCreateElement;
      delete navigator.userAgent;
    }
  });

  await step('Tombol "Kirim via WhatsApp" (JPG lewat send*ImageWA(), isi nomor) vs "Simpan sebagai Gambar" (JPG lewat download*Image(), TANPA nomor) di ke-4 modal nota memanggil fungsi yang BENAR -- bukan tertukar/kembali ke fungsi lama', () => {
    const waHandlers = {
      receiptShareModal: 'sendReceiptImageWA()',
      usageNotaModal: 'sendUsageNotaImageWA()',
      rekapShareModal: 'sendRekapPelangganImageWA()',
      subsInvoiceShareModal: 'sendSubsInvoiceImageWA()',
    };
    const saveHandlers = {
      receiptShareModal: 'downloadReceiptImage()',
      usageNotaModal: 'downloadUsageNotaImage()',
      rekapShareModal: 'downloadRekapPelangganImage()',
      subsInvoiceShareModal: 'downloadSubsInvoiceImage()',
    };
    for (const [modalId, expectedOnclick] of Object.entries(waHandlers)) {
      const modal = document.getElementById(modalId);
      const btn = Array.from(modal.querySelectorAll('button')).find(b => b.getAttribute('onclick') === expectedOnclick);
      if (!btn) throw new Error(modalId + ' tombol "Kirim via WhatsApp" harus onclick="' + expectedOnclick + '"');
    }
    for (const [modalId, expectedOnclick] of Object.entries(saveHandlers)) {
      const modal = document.getElementById(modalId);
      const btn = Array.from(modal.querySelectorAll('button')).find(b => b.getAttribute('onclick') === expectedOnclick);
      if (!btn) throw new Error(modalId + ' tombol "Simpan sebagai Gambar" harus onclick="' + expectedOnclick + '"');
    }
  });

  await step('buildReceiptHTML() includes clickable wa.me and mailto links with icon badges', () => {
    const html = buildReceiptHTML({ kode:'PF-4', tanggal:'2026-08-27', nama:'Uji HTML', estimasi:null, items:[{nama:'Cuci',qty:1,satuan:'kg',harga:9000,subtotal:9000}], diskon:0, total:9000, dp:9000, status:'lunas', catatan:'' });
    if (!html.includes('dikembangkan oleh Tinggiran Tech Studio')) throw new Error('HTML receipt missing studio name');
    if (!html.includes('href="https://wa.me/6281293228520"')) throw new Error('HTML receipt missing clickable WA link');
    if (!html.includes('href="mailto:tinggirantech@gmail.com"')) throw new Error('HTML receipt missing mailto link');
    if (!html.includes('#25D366')) throw new Error('HTML receipt missing green WA badge color');
  });

  await step('buildReceiptHTML()/renderDraftItems() escape item nama/satuan — a customer-typed layanan name is free text (no catalog validation) and must not be injectable as HTML', () => {
    const payload = '<img src=x onerror="window.__xssFired=true">';
    const trx = { kode:'PF-XSS', tanggal:'2026-08-27', nama:'Uji XSS', estimasi:null, items:[{nama:payload, qty:1, satuan:'<b>kg</b>', harga:9000, subtotal:9000}], diskon:0, total:9000, dp:9000, status:'lunas', catatan:'' };
    const html = buildReceiptHTML(trx);
    if (html.includes('<img src=x onerror=')) throw new Error('buildReceiptHTML() must escape item.nama, not inject it raw into innerHTML (stored XSS): ' + html);
    if (html.includes('<b>kg</b>')) throw new Error('buildReceiptHTML() must escape item.satuan too: ' + html);
    if (!html.includes('&lt;img src=x onerror=')) throw new Error('expected the payload to appear HTML-escaped, not silently dropped: ' + html);

    draftItems = [{ nama:payload, qty:1, satuan:'<b>kg</b>', harga:9000, subtotal:9000 }];
    renderDraftItems();
    const draftHtml = document.getElementById('itemsList').innerHTML;
    if (draftHtml.includes('<img src=x onerror=')) throw new Error('renderDraftItems() must escape item.nama before the item is even saved, not just at nota time: ' + draftHtml);
    if (draftHtml.includes('<b>kg</b>')) throw new Error('renderDraftItems() must escape item.satuan too: ' + draftHtml);
    draftItems = [];
    renderDraftItems();
  });

  // --- Pengeluaran (expenses): nota beritem seperti transaksi reguler ---
  await step('renderReport() Rincian Transaksi is sorted by tanggal ascending (oldest first), not insertion order', () => {
    transactions = [
      { id:'ord1', kode:'ORD-1', nama:'C', hp:'', tanggal:'2026-08-24', estimasi:null, items:[], diskon:0, total:1000, dp:1000, status:'lunas', catatan:'' },
      { id:'ord2', kode:'ORD-2', nama:'A', hp:'', tanggal:'2026-08-03', estimasi:null, items:[], diskon:0, total:1000, dp:1000, status:'lunas', catatan:'' },
      { id:'ord3', kode:'ORD-3', nama:'B', hp:'', tanggal:'2026-08-16', estimasi:null, items:[], diskon:0, total:1000, dp:1000, status:'lunas', catatan:'' },
    ];
    document.getElementById('reportMonth').value = '2026-08';
    renderReport();
    const html = document.getElementById('reportList').innerHTML;
    const posA = html.indexOf('03 Agu'), posB = html.indexOf('16 Agu'), posC = html.indexOf('24 Agu');
    if (!(posA >= 0 && posA < posB && posB < posC)) throw new Error('Rincian Transaksi not sorted oldest-first: ' + html);
  });

  // --- Papan Kerja: auto-populated board grouped by day-of-week (Senin-Ahad), gabungan transaksi reguler + kerjaan Paket Bulanan/Tempo ---
  await step('indoDayName() maps a date to the correct Indonesian weekday name', () => {
    const cases = { '2026-08-24':'Senin', '2026-08-25':'Selasa', '2026-08-26':'Rabu', '2026-08-27':'Kamis', '2026-08-28':'Jumat', '2026-08-29':'Sabtu', '2026-08-30':'Ahad' };
    Object.entries(cases).forEach(([d, expected]) => {
      if (indoDayName(d) !== expected) throw new Error(`indoDayName(${d}) expected ${expected}, got ${indoDayName(d)}`);
    });
  });

  /* Seluruh blok test Papan Laundry di bawah ini (sampai sebelum "expense
     catalog") memakai tanggal fixture tetap di sekitar Agustus-September
     2026 sebagai "tanggal baru/aktif" -- itu valid waktu test ini ditulis,
     TAPI begitu buildWorkItems() (js/17-papan-laundry.js) menambah filter
     BARU "tanggal transaksi tidak boleh lebih dari 3 hari dari HARI INI"
     (fitur baru: sembunyikan nota manual lama dari papan aktif), fixture
     setua itu otomatis ikut tersembunyi SETIAP kali test ini dijalankan di
     tanggal sungguhan yang sudah lewat jauh dari Agustus 2026 -- bukan
     salah testnya, tapi jam dinding yang terus maju. `todayISO()` di-pin
     ke PAPAN_KERJA_MULAI_TANGGAL (25 Agustus 2026) SELAMA blok ini saja
     (dikembalikan di finally) supaya filter 3-hari yang baru tidak pernah
     jadi lebih ketat dari cutoff lama yang sudah ada -- test KHUSUS untuk
     filter 3-hari itu sendiri (lihat di bawah, tanggal September) sengaja
     pakai pin tanggal lokalnya sendiri yang lebih baru, supaya filter 25
     Agustus tidak ikut menutupi filter 3-hari yang sedang diuji. */
  const __papanAktifSavedTodayISO = todayISO;
  todayISO = () => PAPAN_KERJA_MULAI_TANGGAL;
  try {

  await step('renderWorkBoard() renders a fixed 7-column Senin->Ahad grid (columns always present, even empty), regardless of insertion order, showing ONLY nama/layanan/tanggal/harga on each card (no kode, no payment badge)', () => {
    allWorkUsage = [];
    transactions = [
      { id:'wb-ahad', kode:'WB-1', nama:'Rudi', hp:'', tanggal:'2026-09-06', estimasi:null, items:[{nama:'Cuci Kilat',qty:1,satuan:'kg',harga:20000,subtotal:20000}], diskon:0, total:20000, dp:0, status:'belum', catatan:'', workStatus:'belum' },
      { id:'wb-senin', kode:'WB-2', nama:'Sari', hp:'', tanggal:'2026-08-31', estimasi:null, items:[{nama:'Cuci Lipat Reguler',qty:2,satuan:'kg',harga:7000,subtotal:14000}], diskon:0, total:14000, dp:14000, status:'lunas', catatan:'', workStatus:'belum' },
      { id:'wb-rabu', kode:'WB-3', nama:'Acha', hp:'', tanggal:'2026-09-02', estimasi:null, items:[{nama:'Karpet',qty:1,satuan:'m²',harga:35000,subtotal:35000}], diskon:0, total:35000, dp:0, status:'belum', catatan:'', workStatus:'belum' },
      { id:'wb-picked-up', kode:'WB-4', nama:'Sudah Diambil', hp:'', tanggal:'2026-08-31', estimasi:null, items:[], diskon:0, total:9000, dp:9000, status:'lunas', catatan:'', workStatus:'diambil' },
    ];
    switchTab('papan');
    const html = document.getElementById('workBoardGrid').innerHTML;
    const dayCols = document.querySelectorAll('#workBoardGrid .work-day-col');
    if (dayCols.length !== 7) throw new Error('expected exactly 7 day columns (Senin-Ahad) always rendered, got ' + dayCols.length);
    if (!html.includes('Rudi') || !html.includes('Sari') || !html.includes('Acha')) throw new Error('board missing one or more active customer cards: ' + html);
    if (html.includes('Sudah Diambil') && html.includes('Diambil Nanti')) throw new Error('a transaction with workStatus="diambil" should NOT appear on the board');
    // urutan tetap Senin -> Ahad, bukan urutan insert (Ahad dulu di array, Senin duluan di array ke-2)
    const posSenin = html.indexOf('>Senin'), posRabu = html.indexOf('>Rabu'), posAhad = html.indexOf('>Ahad');
    if (!(posSenin >= 0 && posSenin < posRabu && posRabu < posAhad)) throw new Error('day columns not in fixed Senin->Ahad left-to-right order: ' + html);
    if (!html.includes('Karpet') || !html.includes('Rp35.000')) throw new Error('card missing layanan name or harga: ' + html);
    if (html.includes('WB-3') || html.includes('WB-1')) throw new Error('card should NOT show the nota kode anymore (simplified to nama/layanan/tanggal/harga only): ' + html);
    if (html.includes('badge-lunas') || html.includes('badge-belum')) throw new Error('card should NOT show the Lunas/Belum Lunas payment badge anymore: ' + html);
    if (!html.includes('Belum ada')) throw new Error('empty day columns (e.g. Selasa, Kamis) should show a "Belum ada" placeholder: ' + html);
  });

  await step('workBoardCardHTML() shows "Lunas" instead of harga when paid, and harga when not yet lunas', () => {
    allWorkUsage = [];
    transactions = [
      { id:'wb-lunas', kode:'WB-20', nama:'Sudah Bayar', hp:'', tanggal:'2026-08-31', estimasi:null, items:[{nama:'Cuci Reguler',qty:1,satuan:'kg',harga:8000,subtotal:8000}], diskon:0, total:8000, dp:8000, status:'lunas', catatan:'', workStatus:'belum' },
      { id:'wb-belum', kode:'WB-21', nama:'Belum Bayar', hp:'', tanggal:'2026-08-31', estimasi:null, items:[{nama:'Cuci Reguler',qty:1,satuan:'kg',harga:6000,subtotal:6000}], diskon:0, total:6000, dp:0, status:'belum', catatan:'', workStatus:'belum' },
    ];
    renderWorkBoard();
    const html = document.getElementById('workBoardGrid').innerHTML;
    if (!html.includes('class="work-lunas">Lunas</div>')) throw new Error('lunas transaction should show a "Lunas" label instead of harga: ' + html);
    if (html.includes('Rp8.000')) throw new Error('lunas transaction should NOT show its harga: ' + html);
    if (!html.includes('class="work-harga">Rp6.000</div>')) throw new Error('belum-lunas transaction should still show its harga: ' + html);
  });

  await step('workBoardDate()/renderWorkBoard() group by ESTIMASI SELESAI (completion date), not tanggal masuk (intake date), when estimasi is set', () => {
    // Pak Manto: masuk Senin (31 Agu), layanan selesai 1 hari -> estimasi Selasa (1 Sep) -> harus muncul di kolom Selasa, bukan Senin.
    transactions = [
      { id:'wb-manto', kode:'WB-10', nama:'Pak Manto', hp:'', tanggal:'2026-08-31', estimasi:'2026-09-01', items:[{nama:'Cuci Setrika Ekspress',qty:1,satuan:'kg',harga:15000,subtotal:15000}], diskon:0, total:15000, dp:0, status:'belum', catatan:'', workStatus:'belum' },
    ];
    renderWorkBoard();
    const html = document.getElementById('workBoardGrid').innerHTML;
    const selasaIdx = html.indexOf('>Selasa'), rabuIdx = html.indexOf('>Rabu'), namaIdx = html.indexOf('Pak Manto');
    if (namaIdx === -1) throw new Error('Pak Manto card not rendered at all: ' + html);
    if (!(namaIdx > selasaIdx && namaIdx < rabuIdx)) throw new Error('Pak Manto should be grouped under Selasa (his estimasi selesai date 2026-09-01), not Senin (intake day): ' + html);
    if (!html.includes('Selesai 01 Sep 2026')) throw new Error('card should show "Selesai" before the estimasi selesai date: ' + html);
  });

  await step('workBoardDate() falls back to tanggal masuk (with a visible note) when estimasi was never filled in', () => {
    transactions = [
      { id:'wb-noest', kode:'WB-11', nama:'Tanpa Estimasi', hp:'', tanggal:'2026-09-02', estimasi:null, items:[], diskon:0, total:5000, dp:0, status:'belum', catatan:'', workStatus:'belum' },
    ];
    renderWorkBoard();
    const html = document.getElementById('workBoardGrid').innerHTML;
    const rabuIdx = html.indexOf('>Rabu'), namaIdx = html.indexOf('Tanpa Estimasi');
    if (rabuIdx === -1 || namaIdx < rabuIdx) throw new Error('without estimasi, should fall back to grouping by tanggal masuk (Rabu, 2026-09-02): ' + html);
    if (!html.includes('Selesai 02 Sep 2026 (belum ada estimasi)')) throw new Error('card should show "Selesai" before the fallback tanggal-masuk note when estimasi is missing: ' + html);
  });

  await step('renderWorkBoard() shows a "Hari Ini" badge on today\'s day column header', () => {
    const todayName = indoDayName(todayISO());
    transactions = [
      { id:'wb-today', kode:'WB-5', nama:'Hari Ini', hp:'', tanggal: todayISO(), estimasi:null, items:[], diskon:0, total:5000, dp:0, status:'belum', catatan:'', workStatus:'belum' },
    ];
    renderWorkBoard();
    const todayHeader = Array.from(document.querySelectorAll('#workBoardGrid .work-day-col-header')).find(h => h.textContent.startsWith(todayName));
    if (!todayHeader) throw new Error(`could not find today's (${todayName}) column header`);
    if (!todayHeader.classList.contains('is-today')) throw new Error('today\'s column header should carry the is-today class');
    if (!todayHeader.textContent.includes('Hari Ini')) throw new Error('today\'s column header should show a "Hari Ini" badge: ' + todayHeader.innerHTML);
  });

  await step('setWorkStatus()/markPickedUp() for source="trx" cycles a regular transaction through belum -> sedang -> selesai, then removes it from the board on pickup', async () => {
    transactions = [
      { id:'wb-cycle', kode:'WB-6', nama:'Budi Cycle', hp:'', tanggal:'2026-08-31', estimasi:null, items:[], diskon:0, total:1000, dp:0, status:'belum', catatan:'', workStatus:'belum' },
    ];
    renderWorkBoard();
    let html = document.getElementById('workBoardGrid').innerHTML;
    if (html.includes('Sudah Diambil')) throw new Error('should not offer "Sudah Diambil" while workStatus is "belum"');

    await setWorkStatus('wb-cycle', 'sedang', 'trx');
    if (transactions[0].workStatus !== 'sedang') throw new Error('setWorkStatus should update the in-memory transaction');

    await setWorkStatus('wb-cycle', 'selesai', 'trx');
    if (transactions[0].workStatus !== 'selesai') throw new Error('setWorkStatus should update to selesai');
    html = document.getElementById('workBoardGrid').innerHTML;
    if (!html.includes('Sudah Diambil')) throw new Error('"Sudah Diambil" button should appear once workStatus is "selesai": ' + html);

    await markPickedUp('wb-cycle', 'trx');
    if (transactions[0].workStatus !== 'diambil') throw new Error('markPickedUp should set workStatus to "diambil"');
    html = document.getElementById('workBoardGrid').innerHTML;
    if (html.includes('Budi Cycle')) throw new Error('card should disappear from the board after markPickedUp(): ' + html);
  });

  // --- Papan Kerja: kerjaan Paket Bulanan & Tempo, bukan cuma transaksi reguler ---
  await step('buildWorkItems()/renderWorkBoard() include Paket Bulanan "layanan tambahan", Tempo visits, AND plain kg timbangan ("pemakaian") — the last showing berat (kg) instead of harga', () => {
    transactions = [];
    allWorkUsage = [
      { id:'au-bulanan', subscriptionId:'sub-bulanan-1', tanggal:'2026-08-31', estimasi:'2026-09-01', type:'layanan_tambahan', layananNama:'Handuk Besar', qty:2, satuan:'pcs', harga:5000, subtotal:10000, workStatus:'belum' },
      { id:'au-tempo', subscriptionId:'sub-tempo-1', tanggal:'2026-08-31', estimasi:'2026-09-02', type:'layanan_tambahan', layananNama:'Cuci Setrika Ekspress', qty:1, satuan:'kg', harga:15000, subtotal:15000, workStatus:'belum' },
      { id:'au-kg', subscriptionId:'sub-bulanan-1', tanggal:'2026-08-31', estimasi:'2026-08-31', type:'pemakaian', berat:5, harga:0, subtotal:0, workStatus:'belum' },
    ];
    renderWorkBoard();
    const html = document.getElementById('workBoardGrid').innerHTML;
    if (!html.includes(bulananSub.nama)) throw new Error(`expected Bulanan layanan_tambahan card to show the subscription's nama (${bulananSub.nama}): ` + html);
    if (!html.includes('Handuk Besar')) throw new Error('missing Bulanan layanan_tambahan card: ' + html);
    if (!html.includes(tempoSub.nama)) throw new Error(`expected Tempo card to show the subscription's nama (${tempoSub.nama}): ` + html);
    if (!html.includes('Cuci Setrika Ekspress')) throw new Error('missing Tempo visit card: ' + html);
    if (!html.includes('Rp10.000') || !html.includes('Rp15.000')) throw new Error('missing harga on usage-sourced cards: ' + html);
    // "pemakaian" (kg timbangan polos) kini ikut ditampilkan, dengan berat (bukan harga) di kartunya
    if (!html.includes(bulananSub.paketNama)) throw new Error(`expected pemakaian card to show the subscription's paketNama (${bulananSub.paketNama}): ` + html);
    if (!html.includes('class="work-harga">5 kg</div>')) throw new Error('expected pemakaian card to show berat (5 kg) instead of harga: ' + html);
    const cardCount = (html.match(/class="work-card"/g) || []).length;
    if (cardCount !== 3) throw new Error(`expected exactly 3 cards (layanan_tambahan x2 + pemakaian), got ${cardCount}: ` + html);
  });

  await step('buildWorkItems()/renderWorkBoard() exclude transactions & usage dated before the Papan Kerja start cutoff (2026-08-25), treated as old backfilled/finished notes', () => {
    transactions = [
      { id:'wb-old', kode:'WB-22', nama:'Nota Lama', hp:'', tanggal:'2026-08-20', estimasi:null, items:[{nama:'Cuci Reguler',qty:1,satuan:'kg',harga:5000,subtotal:5000}], diskon:0, total:5000, dp:0, status:'belum', catatan:'', workStatus:'belum' },
      { id:'wb-new', kode:'WB-23', nama:'Nota Baru', hp:'', tanggal:'2026-08-25', estimasi:null, items:[{nama:'Cuci Reguler',qty:1,satuan:'kg',harga:5000,subtotal:5000}], diskon:0, total:5000, dp:0, status:'belum', catatan:'', workStatus:'belum' },
    ];
    allWorkUsage = [
      { id:'au-old', subscriptionId:'sub-bulanan-1', tanggal:'2026-08-24', estimasi:null, type:'layanan_tambahan', layananNama:'Handuk Lama', qty:1, satuan:'pcs', harga:5000, subtotal:5000, workStatus:'belum' },
    ];
    renderWorkBoard();
    const html = document.getElementById('workBoardGrid').innerHTML;
    if (html.includes('Nota Lama')) throw new Error('transaction dated before the 2026-08-25 cutoff should be excluded from Papan Kerja: ' + html);
    if (!html.includes('Nota Baru')) throw new Error('transaction dated exactly on the cutoff (2026-08-25, inclusive) should still appear: ' + html);
    if (html.includes('Handuk Lama')) throw new Error('usage item dated before the 2026-08-25 cutoff should be excluded from Papan Kerja: ' + html);
  });

  await step('REGRESI: buildWorkItems()/renderWorkBoard() menyembunyikan nota manual yang TANGGAL TRANSAKSINYA sudah lewat dari 3 hari dari HARI INI -- bukan dari cutoff papan 25 Agustus -- supaya nota kertas lama yang baru sempat diinput (workStatus lupa di-update) tidak menumpuk terus di papan aktif', () => {
    // Pin "hari ini" ke tanggal yang JAUH setelah PAPAN_KERJA_MULAI_TANGGAL
    // (25 Agustus) supaya filter 3-hari yang baru ini BENAR-BENAR diuji --
    // kalau dipin ke 25 Agustus seperti blok luar, cutoff lama (25 Agustus)
    // akan selalu lebih ketat dan menutupi filter baru ini sama sekali.
    const savedToday = todayISO;
    todayISO = () => '2026-09-10';
    try {
      transactions = [
        { id:'wb-4hari-lewat', kode:'WB-70', nama:'Nota 4 Hari Lalu', hp:'', tanggal:'2026-09-06', estimasi:null, items:[{nama:'Cuci',qty:1,satuan:'kg',harga:5000,subtotal:5000}], diskon:0, total:5000, dp:0, status:'belum', catatan:'', workStatus:'belum' },
        { id:'wb-3hari-pas', kode:'WB-71', nama:'Nota Pas 3 Hari Lalu', hp:'', tanggal:'2026-09-07', estimasi:null, items:[{nama:'Cuci',qty:1,satuan:'kg',harga:5000,subtotal:5000}], diskon:0, total:5000, dp:0, status:'belum', catatan:'', workStatus:'belum' },
        { id:'wb-hari-ini', kode:'WB-72', nama:'Nota Hari Ini', hp:'', tanggal:'2026-09-10', estimasi:null, items:[{nama:'Cuci',qty:1,satuan:'kg',harga:5000,subtotal:5000}], diskon:0, total:5000, dp:0, status:'belum', catatan:'', workStatus:'belum' },
      ];
      allWorkUsage = [];
      renderWorkBoard();
      const html = document.getElementById('workBoardGrid').innerHTML;
      if (html.includes('Nota 4 Hari Lalu')) throw new Error('REGRESI: nota bertanggal LEBIH dari 3 hari lalu (06 Sep, "hari ini" di-pin ke 10 Sep) harus disembunyikan dari papan aktif walau workStatus-nya masih "belum": ' + html);
      if (!html.includes('Nota Pas 3 Hari Lalu')) throw new Error('nota bertanggal PERSIS 3 hari lalu (batas inklusif) masih harus tampil: ' + html);
      if (!html.includes('Nota Hari Ini')) throw new Error('nota bertanggal hari ini harus tetap tampil: ' + html);
    } finally {
      todayISO = savedToday;
    }
  });

  await step('setWorkStatus()/markPickedUp() for source="usage" update subscription_usage (not transactions) and allWorkUsage in-memory', async () => {
    allWorkUsage = [
      { id:'au-status', subscriptionId:'sub-tempo-1', tanggal:'2026-08-31', estimasi:'2026-09-01', type:'layanan_tambahan', layananNama:'Cuci Kilat', qty:1, satuan:'kg', harga:9000, subtotal:9000, workStatus:'belum' },
    ];
    transactions = [];
    renderWorkBoard();
    await setWorkStatus('au-status', 'selesai', 'usage');
    if (allWorkUsage[0].workStatus !== 'selesai') throw new Error('setWorkStatus(source="usage") should update allWorkUsage, not transactions');
    let html = document.getElementById('workBoardGrid').innerHTML;
    if (!html.includes('Sudah Diambil')) throw new Error('"Sudah Diambil" should appear for a usage-sourced card once selesai: ' + html);

    await markPickedUp('au-status', 'usage');
    if (allWorkUsage[0].workStatus !== 'diambil') throw new Error('markPickedUp(source="usage") should set workStatus to diambil on allWorkUsage');
    html = document.getElementById('workBoardGrid').innerHTML;
    if (html.includes('Cuci Kilat')) throw new Error('usage-sourced card should disappear from the board after pickup: ' + html);
  });

  await step('addExtraService()+submitExtraServiceBatch() (Paket Bulanan, non-Tempo) saves estimasi and syncs the new row into allWorkUsage for the board', async () => {
    currentSubscriptionId = 'sub-bulanan-1';
    allWorkUsage = [];
    draftExtraItems = [];
    document.getElementById('extraTanggal').value = '2026-08-24';
    document.getElementById('extraEstimasi').value = '2026-08-26';
    document.getElementById('extraLayanan').value = 'Setrika Jas';
    document.getElementById('extraQty').value = '1';
    document.getElementById('extraSatuan').value = 'pcs';
    document.getElementById('extraHarga').value = '20000';
    await addExtraService();
    if (allWorkUsage.length !== 0) throw new Error('addExtraService() (Bulanan) hanya boleh mengantre draft, belum boleh mengisi allWorkUsage sebelum di-submit, got ' + allWorkUsage.length);
    await submitExtraServiceBatch();
    if (allWorkUsage.length !== 1) throw new Error('expected submitExtraServiceBatch() (Bulanan) to push a row into allWorkUsage, got ' + allWorkUsage.length);
    const row = allWorkUsage[0];
    if (row.layananNama !== 'Setrika Jas' || row.estimasi !== '2026-08-26' || row.subtotal !== 20000) throw new Error('allWorkUsage row mismatch: ' + JSON.stringify(row));
    closeUsageNotaOptions();
    currentSubscriptionId = 'sub-tempo-1';
  });

  await step('addUsage() (Paket Bulanan, plain kg intake) saves estimasi and syncs the new row into allWorkUsage for the board', async () => {
    currentSubscriptionId = 'sub-bulanan-1';
    allWorkUsage = [];
    document.getElementById('usageTanggal').value = '2026-08-27';
    document.getElementById('usageEstimasi').value = '2026-08-30';
    document.getElementById('usageBerat').value = '3.63';
    document.getElementById('usageCatatan').value = '';
    await addUsage();
    if (allWorkUsage.length !== 1) throw new Error('expected addUsage() to push a row into allWorkUsage, got ' + allWorkUsage.length);
    const row = allWorkUsage[0];
    if (row.type !== 'pemakaian' || row.estimasi !== '2026-08-30' || row.berat !== 3.63) throw new Error('allWorkUsage row mismatch: ' + JSON.stringify(row));
    renderWorkBoard();
    const html = document.getElementById('workBoardGrid').innerHTML;
    if (!html.includes(bulananSub.nama)) throw new Error('addUsage() row should appear on Papan Kerja right after saving (no reload needed): ' + html);
    if (!html.includes('class="work-harga">3.63 kg</div>')) throw new Error('addUsage() card should show berat (3.63 kg) instead of harga: ' + html);
    currentSubscriptionId = 'sub-tempo-1';
  });

  await step('submitExtraServiceBatch() (Tempo) saves estimasi per item and syncs every newly-inserted row into allWorkUsage for the board', async () => {
    currentSubscriptionId = 'sub-tempo-1';
    allWorkUsage = [];
    draftExtraItems = [
      { tanggal:'2026-08-24', estimasi:'2026-08-25', nama:'Cuci Ekspress', qty:1, satuan:'kg', harga:15000, subtotal:15000 },
      { tanggal:'2026-08-24', estimasi:'2026-08-27', nama:'Setrika Jaket', qty:1, satuan:'pcs', harga:10000, subtotal:10000 },
    ];
    renderExtraDraftList();
    await submitExtraServiceBatch();
    if (allWorkUsage.length !== 2) throw new Error('expected submitExtraServiceBatch (Tempo) to push 2 rows into allWorkUsage, got ' + allWorkUsage.length);
    if (!allWorkUsage.some(u=>u.layananNama==='Cuci Ekspress' && u.estimasi==='2026-08-25')) throw new Error('missing/mismatched Cuci Ekspress row: ' + JSON.stringify(allWorkUsage));
    if (!allWorkUsage.some(u=>u.layananNama==='Setrika Jaket' && u.estimasi==='2026-08-27')) throw new Error('missing/mismatched Setrika Jaket row: ' + JSON.stringify(allWorkUsage));
  });

  await step('editUsageGroup()/submitExtraServiceBatch(): fitur edit transaksi per nota Tempo yang sudah tersimpan -- mengganti isi batch lama (bukan menambah baris baru terpisah)', async () => {
    currentSubscriptionId = 'sub-tempo-1';
    fakeUsageRows = [
      { id:'eg-1', subscription_id:'sub-tempo-1', tanggal:'2026-08-20', estimasi:'2026-08-22', type:'layanan_tambahan', layanan_nama:'Cuci Reguler', qty:1, satuan:'kg', harga:7000, subtotal:7000, batch_id:'batch-edit-1' },
      { id:'eg-2', subscription_id:'sub-tempo-1', tanggal:'2026-08-20', estimasi:'2026-08-22', type:'layanan_tambahan', layanan_nama:'Setrika', qty:1, satuan:'pcs', harga:5000, subtotal:5000, batch_id:'batch-edit-1' },
    ];
    currentUsageList = fakeUsageRows.map(r => ({ id:r.id, tanggal:r.tanggal, estimasi:r.estimasi, berat:0, catatan:'', type:r.type, layananNama:r.layanan_nama, qty:r.qty, satuan:r.satuan, harga:r.harga, subtotal:r.subtotal, batchId:r.batch_id }));
    allWorkUsage = currentUsageList.map(u => ({ ...u, subscriptionId:'sub-tempo-1', workStatus:'belum' }));
    draftExtraItems = [];

    // focus() tidak berpindah ke elemen yang sedang display:none -- modal detail
    // paket harus "show" dulu, sama seperti test render lain di atas.
    document.getElementById('subsDetailModal').classList.add('show');
    editUsageGroup(['eg-1','eg-2']);
    if (!editingUsageIds || editingUsageIds.length !== 2 || editingUsageBatchId !== 'batch-edit-1') throw new Error('editUsageGroup() harus menyimpan kedua id & batch_id yang sama: ' + JSON.stringify({editingUsageIds, editingUsageBatchId}));
    if (draftExtraItems.length !== 2) throw new Error('editUsageGroup() harus memuat kedua layanan ke draftExtraItems, got ' + draftExtraItems.length);
    if (document.getElementById('extraTanggal').value !== '2026-08-20') throw new Error('extraTanggal harus terisi dari data nota yang diedit');
    if (!document.getElementById('extraBatchSubmitBtn').textContent.includes('Update Transaksi')) throw new Error('tombol submit harus berganti jadi "Update Transaksi" di mode edit');
    if (document.getElementById('cancelEditUsageBtn').style.display !== 'block') throw new Error('tombol "Batal Edit" harus muncul di mode edit');
    if (!document.activeElement || document.activeElement.id !== 'extraLayanan') throw new Error('editUsageGroup() harus fokus ke #extraLayanan');

    // Pengguna mengubah harga salah satu layanan sebelum menyimpan ulang
    draftExtraItems[0].harga = 9000;
    draftExtraItems[0].subtotal = 9000;
    renderExtraDraftList();

    await submitExtraServiceBatch();

    if (editingUsageIds !== null || editingUsageBatchId !== null) throw new Error('flag mode edit harus dibersihkan setelah disimpan');
    if (document.getElementById('cancelEditUsageBtn').style.display !== 'none') throw new Error('tombol "Batal Edit" harus tersembunyi lagi setelah disimpan');
    if (fakeUsageRows.some(r => r.id === 'eg-1' || r.id === 'eg-2')) throw new Error('baris lama harus terhapus dari DB setelah edit, got: ' + JSON.stringify(fakeUsageRows));
    if (fakeUsageRows.length !== 2) throw new Error('harus tersisa persis 2 baris pengganti setelah edit, got ' + fakeUsageRows.length);
    if (!fakeUsageRows.every(r => r.batch_id === 'batch-edit-1')) throw new Error('baris pengganti harus tetap pakai batch_id yang sama supaya tetap dikenali 1 nota: ' + JSON.stringify(fakeUsageRows));
    const updatedRow = fakeUsageRows.find(r => r.layanan_nama === 'Cuci Reguler');
    if (!updatedRow || updatedRow.harga !== 9000) throw new Error('perubahan harga harus ikut tersimpan: ' + JSON.stringify(fakeUsageRows));
    if (allWorkUsage.some(u => u.id === 'eg-1' || u.id === 'eg-2')) throw new Error('baris lama harus hilang dari allWorkUsage (Daftar Tugas) setelah edit');
    if (allWorkUsage.length !== 2) throw new Error('allWorkUsage harus berisi persis 2 baris pengganti, got ' + allWorkUsage.length);
    closeUsageNotaOptions();
    document.getElementById('subsDetailModal').classList.remove('show');
  });

  await step('deleteUsage() removes the row from allWorkUsage, and "Urungkan" restores it (preserving estimasi AND batch_id -- regresi: dulu batch_id ikut hilang saat diurungkan, melepas item dari kartu gabungannya)', async () => {
    currentSubscriptionId = 'sub-tempo-1';
    fakeUsageRows = [
      { id:'du-1', subscription_id:'sub-tempo-1', tanggal:'2026-08-24', estimasi:'2026-08-25', type:'layanan_tambahan', layanan_nama:'Cuci Sepatu', qty:1, satuan:'pasang', harga:25000, subtotal:25000, batch_id:'batch-du-1' },
    ];
    allWorkUsage = [
      { id:'du-1', subscriptionId:'sub-tempo-1', tanggal:'2026-08-24', estimasi:'2026-08-25', type:'layanan_tambahan', layananNama:'Cuci Sepatu', qty:1, satuan:'pasang', harga:25000, subtotal:25000, workStatus:'belum', batchId:'batch-du-1' },
    ];
    currentUsageList = allWorkUsage.map(u=>({ id:u.id, tanggal:u.tanggal, estimasi:u.estimasi, berat:0, catatan:'', type:u.type, layananNama:u.layananNama, qty:u.qty, satuan:u.satuan, harga:u.harga, subtotal:u.subtotal, batchId:u.batchId }));
    const originalConfirm = window.confirm;
    window.confirm = () => true;
    await deleteUsage('du-1');
    window.confirm = originalConfirm;
    if (allWorkUsage.some(u=>u.id==='du-1')) throw new Error('deleteUsage should remove the row from allWorkUsage');

    const toast = document.getElementById('toast');
    const btn = toast.querySelector('.toast-action');
    if (!btn || btn.textContent !== 'Urungkan') throw new Error('deleteUsage toast missing Urungkan action');
    btn.onclick();
    await new Promise(r => setTimeout(r, 150));
    const restored = allWorkUsage.find(u=>u.layananNama==='Cuci Sepatu');
    if (!restored) throw new Error('Urungkan should restore the row into allWorkUsage');
    if (restored.estimasi !== '2026-08-25') throw new Error('Urungkan should preserve the estimasi date: ' + JSON.stringify(restored));
    if (restored.batchId !== 'batch-du-1') throw new Error('REGRESI: Urungkan harus tetap membubuhkan batch_id aslinya, supaya item tidak lepas dari kartu Daftar Tugas gabungannya: ' + JSON.stringify(restored));
  });

  await step('deleteUsage() on a plain kg intake ("pemakaian") also removes it from allWorkUsage, and "Urungkan" restores it (preserving berat/estimasi)', async () => {
    currentSubscriptionId = 'sub-bulanan-1';
    fakeUsageRows = [
      { id:'du-2', subscription_id:'sub-bulanan-1', tanggal:'2026-08-27', estimasi:'2026-08-30', type:'pemakaian', berat_kg:3.63, catatan:'' },
    ];
    allWorkUsage = [
      { id:'du-2', subscriptionId:'sub-bulanan-1', tanggal:'2026-08-27', estimasi:'2026-08-30', type:'pemakaian', berat:3.63, catatan:'', workStatus:'belum' },
    ];
    currentUsageList = allWorkUsage.map(u=>({ id:u.id, tanggal:u.tanggal, estimasi:u.estimasi, berat:u.berat, catatan:u.catatan, type:u.type, layananNama:'', qty:0, satuan:'', harga:0, subtotal:0 }));
    const originalConfirm = window.confirm;
    window.confirm = () => true;
    await deleteUsage('du-2');
    window.confirm = originalConfirm;
    if (allWorkUsage.some(u=>u.id==='du-2')) throw new Error('deleteUsage should remove the pemakaian row from allWorkUsage');

    const toast = document.getElementById('toast');
    const btn = toast.querySelector('.toast-action');
    if (!btn || btn.textContent !== 'Urungkan') throw new Error('deleteUsage toast missing Urungkan action');
    btn.onclick();
    await new Promise(r => setTimeout(r, 150));
    const restored = allWorkUsage.find(u=>u.type==='pemakaian' && u.tanggal==='2026-08-27');
    if (!restored) throw new Error('Urungkan should restore the pemakaian row into allWorkUsage');
    if (restored.berat !== 3.63 || restored.estimasi !== '2026-08-30') throw new Error('Urungkan should preserve berat/estimasi: ' + JSON.stringify(restored));
    currentSubscriptionId = 'sub-tempo-1';
  });

  await step('earliestWorkDate()/renderWorkBoard() default the "Unduh JPG" date range to [tanggal nota tertua, hari ini] the first time, without overwriting a value the user already set', () => {
    transactions = [
      { id:'wb-earliest', kode:'WB-40', nama:'Nota Lama Sekali', hp:'', tanggal:'2026-07-01', estimasi:null, items:[], diskon:0, total:1000, dp:0, status:'belum', catatan:'', workStatus:'belum' },
    ];
    allWorkUsage = [];
    document.getElementById('papanUnduhDari').value = '';
    document.getElementById('papanUnduhSampai').value = '';
    renderWorkBoard();
    if (document.getElementById('papanUnduhDari').value !== '2026-07-01') throw new Error('expected default "Dari" to be the earliest recorded tanggal (2026-07-01): ' + document.getElementById('papanUnduhDari').value);
    if (document.getElementById('papanUnduhSampai').value !== todayISO()) throw new Error('expected default "Sampai" to be today: ' + document.getElementById('papanUnduhSampai').value);
    document.getElementById('papanUnduhDari').value = '2026-08-01';
    renderWorkBoard();
    if (document.getElementById('papanUnduhDari').value !== '2026-08-01') throw new Error('renderWorkBoard() should not overwrite a "Dari" value the user already set');
  });

  await step('downloadWorkBoardImage() validates the date range (required, and "Dari" must not be after "Sampai") before touching html2canvas', async () => {
    let html2canvasCalled = false;
    window.html2canvas = async () => { html2canvasCalled = true; return document.createElement('canvas'); };

    document.getElementById('papanUnduhDari').value = '';
    document.getElementById('papanUnduhSampai').value = '2026-09-01';
    await downloadWorkBoardImage();
    if (!document.getElementById('toast').textContent.includes('Isi rentang tanggal dulu')) throw new Error('expected "Isi rentang tanggal dulu" toast: ' + document.getElementById('toast').textContent);

    document.getElementById('papanUnduhDari').value = '2026-09-05';
    document.getElementById('papanUnduhSampai').value = '2026-09-01';
    await downloadWorkBoardImage();
    if (!document.getElementById('toast').textContent.includes('harus sebelum')) throw new Error('expected an invalid-range toast when Dari > Sampai: ' + document.getElementById('toast').textContent);

    delete window.html2canvas;
    if (html2canvasCalled) throw new Error('html2canvas should never be called while the date range is invalid');
  });

  await step('downloadWorkBoardImage() shows a toast when there is nothing in the chosen date range', async () => {
    transactions = []; allWorkUsage = [];
    document.getElementById('papanUnduhDari').value = '2026-01-01';
    document.getElementById('papanUnduhSampai').value = '2026-01-31';
    await downloadWorkBoardImage();
    if (!document.getElementById('toast').textContent.includes('Tidak ada cucian di rentang tanggal ini')) throw new Error('expected an empty-range toast: ' + document.getElementById('toast').textContent);
  });

  await step('downloadWorkBoardImage() shows a toast when html2canvas failed to load from the CDN', async () => {
    transactions = [
      { id:'wb-img', kode:'WB-30', nama:'Uji Gambar', hp:'', tanggal:'2026-08-31', estimasi:null, items:[{nama:'Cuci',qty:1,satuan:'kg',harga:5000,subtotal:5000}], diskon:0, total:5000, dp:0, status:'belum', catatan:'', workStatus:'belum' },
    ];
    document.getElementById('papanUnduhDari').value = '2026-08-01';
    document.getElementById('papanUnduhSampai').value = '2026-09-30';
    if (typeof window.html2canvas !== 'undefined') throw new Error('test setup assumes html2canvas is not loaded in this sandbox');
    await downloadWorkBoardImage();
    const toast = document.getElementById('toast');
    if (!toast.textContent.includes('Gagal memuat alat unduh gambar')) throw new Error('expected "Gagal memuat alat unduh gambar" toast: ' + toast.textContent);
  });

  await step('downloadWorkBoardImage() renders a detached full-history grid (grouped by real calendar date, including old/"diambil" cards the live board hides) via html2canvas, then cleans it up', async () => {
    transactions = [
      // Sebelum cutoff papan aktif (25 Agu) DAN sudah "diambil" -> tidak akan pernah muncul di papan aktif,
      // tapi harus tetap muncul di unduhan rentang tanggal karena itu justru tujuannya (lihat papan lama).
      { id:'wb-img2', kode:'WB-31', nama:'Uji Gambar Dua', hp:'', tanggal:'2026-08-10', estimasi:null, items:[{nama:'Cuci',qty:1,satuan:'kg',harga:5000,subtotal:5000}], diskon:0, total:5000, dp:5000, status:'lunas', catatan:'', workStatus:'diambil' },
    ];
    document.getElementById('papanUnduhDari').value = '2026-08-01';
    document.getElementById('papanUnduhSampai').value = '2026-09-30';
    let capturedEl = null, capturedOptions = null;
    window.html2canvas = async (el, options) => {
      capturedEl = el; capturedOptions = options;
      const canvas = document.createElement('canvas');
      canvas.width = 10; canvas.height = 10;
      return canvas;
    };
    await downloadWorkBoardImage();
    delete window.html2canvas;
    if (!capturedEl) throw new Error('html2canvas should have been called');
    if (capturedEl === document.getElementById('workBoardGrid')) throw new Error('html2canvas should capture a detached history grid, not the live #workBoardGrid');
    if (document.body.contains(capturedEl)) throw new Error('the detached history grid should be removed from the DOM again after capture (finally block)');
    if (!capturedEl.innerHTML.includes('Uji Gambar Dua')) throw new Error('history grid missing the old/"diambil" card: ' + capturedEl.innerHTML);
    if (!capturedEl.innerHTML.includes('✓ Sudah Diambil')) throw new Error('a "diambil" card in the export should show a static "Sudah Diambil" label instead of interactive buttons: ' + capturedEl.innerHTML);
    if (capturedEl.querySelector('.work-pill[onclick]')) throw new Error('export cards should not have interactive/clickable status buttons: ' + capturedEl.innerHTML);
    const toast = document.getElementById('toast');
    if (!toast.textContent.includes('diunduh')) throw new Error('expected a download-success toast: ' + toast.textContent);
  });

  await step('downloadWorkBoardImage() wraps date columns into rows of at most 7 (stacked below), not one long row, when the range spans more than 7 distinct days', async () => {
    transactions = Array.from({ length: 9 }).map((_, i) => {
      const day = String(i + 1).padStart(2, '0');
      return { id:`wb-wrap-${i}`, kode:`WB-5${i}`, nama:`Uji Wrap ${i}`, hp:'', tanggal:`2026-08-${day}`, estimasi:null, items:[{nama:'Cuci',qty:1,satuan:'kg',harga:5000,subtotal:5000}], diskon:0, total:5000, dp:0, status:'belum', catatan:'', workStatus:'belum' };
    });
    document.getElementById('papanUnduhDari').value = '2026-08-01';
    document.getElementById('papanUnduhSampai').value = '2026-08-09';
    let capturedEl = null;
    window.html2canvas = async (el) => {
      capturedEl = el;
      const canvas = document.createElement('canvas');
      canvas.width = 10; canvas.height = 10;
      return canvas;
    };
    await downloadWorkBoardImage();
    delete window.html2canvas;
    const rowEls = capturedEl.querySelectorAll(':scope > .work-board-grid');
    if (rowEls.length !== 2) throw new Error(`expected 9 distinct days to wrap into 2 stacked rows (7+2), got ${rowEls.length}: ` + capturedEl.innerHTML);
    if (rowEls[0].querySelectorAll('.work-day-col').length !== 7) throw new Error('first row should have exactly 7 day columns: ' + rowEls[0].innerHTML);
    if (rowEls[1].querySelectorAll('.work-day-col').length !== 2) throw new Error('second (overflow) row should have the remaining 2 day columns, not extend the first row further right: ' + rowEls[1].innerHTML);

    // Rentang <=7 hari tetap satu baris saja.
    document.getElementById('papanUnduhDari').value = '2026-08-01';
    document.getElementById('papanUnduhSampai').value = '2026-08-05';
    window.html2canvas = async (el) => { capturedEl = el; const c = document.createElement('canvas'); c.width=10;c.height=10; return c; };
    await downloadWorkBoardImage();
    delete window.html2canvas;
    const rowEls2 = capturedEl.querySelectorAll(':scope > .work-board-grid');
    if (rowEls2.length !== 1) throw new Error(`expected a single row for a 5-day range, got ${rowEls2.length}`);
    if (rowEls2[0].querySelectorAll('.work-day-col').length !== 5) throw new Error('single row should have exactly 5 day columns: ' + rowEls2[0].innerHTML);
  });

  await step('workBoardCardHTML() live pill button reads "Dikerjakan" (not the ambiguous "Sedang") for the in-progress status', () => {
    transactions = [
      { id:'wb-label', kode:'WB-60', nama:'Uji Label', hp:'', tanggal:'2026-08-31', estimasi:null, items:[], diskon:0, total:1000, dp:0, status:'belum', catatan:'', workStatus:'belum' },
    ];
    renderWorkBoard();
    const html = document.getElementById('workBoardGrid').innerHTML;
    if (!html.includes('>Dikerjakan</button>')) throw new Error('expected the in-progress pill button to read "Dikerjakan": ' + html);
    if (html.includes('>Sedang<')) throw new Error('the ambiguous "Sedang" label should no longer appear on the live board: ' + html);
  });

  await step('downloadWorkBoardImage() forces cucian bertanggal sebelum cutoff (25 Agu 2026) to show "Selesai Dikerjakan" + "Lunas" in the export, but leaves newer cucian showing their real status/lunas', async () => {
    transactions = [
      { id:'wb-old-status', kode:'WB-61', nama:'Nota Lama Belum Lunas', hp:'', tanggal:'2026-08-10', estimasi:null, items:[{nama:'Cuci',qty:1,satuan:'kg',harga:5000,subtotal:5000}], diskon:0, total:5000, dp:0, status:'belum', catatan:'', workStatus:'belum' },
      { id:'wb-new-status', kode:'WB-62', nama:'Nota Baru Belum Lunas', hp:'', tanggal:'2026-08-26', estimasi:null, items:[{nama:'Cuci',qty:1,satuan:'kg',harga:6000,subtotal:6000}], diskon:0, total:6000, dp:0, status:'belum', catatan:'', workStatus:'belum' },
    ];
    document.getElementById('papanUnduhDari').value = '2026-08-01';
    document.getElementById('papanUnduhSampai').value = '2026-08-31';
    let capturedEl = null;
    window.html2canvas = async (el) => { capturedEl = el; const c = document.createElement('canvas'); c.width=10;c.height=10; return c; };
    await downloadWorkBoardImage();
    delete window.html2canvas;
    const cards = Array.from(capturedEl.querySelectorAll('.work-card'));
    const oldCard = cards.find(c => c.textContent.includes('Nota Lama Belum Lunas'));
    const newCard = cards.find(c => c.textContent.includes('Nota Baru Belum Lunas'));
    if (!oldCard) throw new Error('old (pre-cutoff) card not found in export: ' + capturedEl.innerHTML);
    if (!oldCard.querySelector('.work-pill').textContent.includes('Selesai Dikerjakan')) throw new Error('old card should be forced to "Selesai Dikerjakan" regardless of its real workStatus="belum": ' + oldCard.innerHTML);
    if (!oldCard.querySelector('.work-lunas')) throw new Error('old card should be forced to show "Lunas" regardless of its real status="belum": ' + oldCard.innerHTML);
    if (oldCard.querySelector('.work-harga')) throw new Error('old card should NOT show its real unpaid harga once forced to Lunas: ' + oldCard.innerHTML);
    if (!newCard) throw new Error('new (post-cutoff) card not found in export: ' + capturedEl.innerHTML);
    if (!newCard.querySelector('.work-pill').textContent.includes('Belum Dikerjakan')) throw new Error('a newer, genuinely-unstarted card should keep showing its real "Belum Dikerjakan" status: ' + newCard.innerHTML);
    if (newCard.querySelector('.work-lunas')) throw new Error('a newer, genuinely-unpaid card should NOT be forced to Lunas: ' + newCard.innerHTML);
    if (!newCard.querySelector('.work-harga') || !newCard.querySelector('.work-harga').textContent.includes('Rp6.000')) throw new Error('a newer, genuinely-unpaid card should keep showing its real harga: ' + newCard.innerHTML);
  });

  await step('buildWorkItems()/renderWorkBoard(): 1 nota Tempo berisi beberapa layanan (batch_id sama, dari submitExtraServiceBatch()) tampil sebagai SATU kartu, bukan pecah per layanan (regresi bug nyata)', async () => {
    transactions = [];
    allWorkUsage = [
      { id:'au-batch-1', subscriptionId:'sub-tempo-1', tanggal:'2026-09-20', estimasi:'2026-09-23', type:'layanan_tambahan', layananNama:'Cuci Lipat Ekspress', qty:1, satuan:'kg', harga:37400, subtotal:37400, workStatus:'belum', batchId:'batch-mahkota' },
      { id:'au-batch-2', subscriptionId:'sub-tempo-1', tanggal:'2026-09-20', estimasi:'2026-09-23', type:'layanan_tambahan', layananNama:'Handuk', qty:1, satuan:'pcs', harga:5000, subtotal:5000, workStatus:'belum', batchId:'batch-mahkota' },
      { id:'au-batch-3', subscriptionId:'sub-tempo-1', tanggal:'2026-09-20', estimasi:'2026-09-23', type:'layanan_tambahan', layananNama:'Sajadah', qty:1, satuan:'pcs', harga:10000, subtotal:10000, workStatus:'belum', batchId:'batch-mahkota' },
      { id:'au-batch-4', subscriptionId:'sub-tempo-1', tanggal:'2026-09-20', estimasi:'2026-09-23', type:'layanan_tambahan', layananNama:'Bedcover 200x200', qty:1, satuan:'pcs', harga:40000, subtotal:40000, workStatus:'belum', batchId:'batch-mahkota' },
    ];
    renderWorkBoard();
    let html = document.getElementById('workBoardGrid').innerHTML;
    let cardCount = (html.match(/class="work-card"/g) || []).length;
    if (cardCount !== 1) throw new Error(`1 nota Tempo dengan 4 layanan (batch_id sama) seharusnya jadi 1 kartu, bukan ${cardCount}: ` + html);
    if (!html.includes('Cuci Lipat Ekspress') || !html.includes('Handuk') || !html.includes('Sajadah') || !html.includes('Bedcover 200x200')) throw new Error('kartu gabungan harus tetap menyebutkan keempat layanan: ' + html);
    if (!html.includes('Rp92.400')) throw new Error('harga kartu gabungan harus dijumlahkan dari semua layanan (37400+5000+10000+40000=92400): ' + html);

    // setWorkStatus() pada kartu gabungan harus memindahkan SEMUA baris DB dalam batch itu sekaligus
    const cardIdMatch = html.match(/setWorkStatus\('([^']+)','belum'/);
    if (!cardIdMatch) throw new Error('tidak menemukan id kartu gabungan di markup: ' + html);
    const groupId = cardIdMatch[1];
    if (groupId.split(',').length !== 4) throw new Error('id kartu gabungan harus berisi keempat id baris DB, got: ' + groupId);
    await setWorkStatus(groupId, 'selesai', 'usage');
    if (allWorkUsage.some(u => u.workStatus !== 'selesai')) throw new Error('setWorkStatus() pada kartu gabungan harus mengubah workStatus SEMUA baris dalam batch itu: ' + JSON.stringify(allWorkUsage));

    await markPickedUp(groupId, 'usage');
    if (allWorkUsage.some(u => u.workStatus !== 'diambil')) throw new Error('markPickedUp() pada kartu gabungan harus menandai SEMUA baris dalam batch itu sebagai diambil: ' + JSON.stringify(allWorkUsage));
    renderWorkBoard();
    html = document.getElementById('workBoardGrid').innerHTML;
    if (html.includes('Cuci Lipat Ekspress')) throw new Error('kartu gabungan yang sudah diambil seharusnya hilang seluruhnya dari papan: ' + html);
  });

  // Padanan non-Tempo dari test di atas -- ini persis skenario yang dilaporkan user lewat
  // screenshot (pelanggan Paket Bulanan biasa dengan beberapa layanan tambahan tanggal
  // sama tapi kartunya terpisah-pisah). Sebelum perbaikan addExtraService()/loadAllWorkUsage(),
  // baris-baris ini tidak akan pernah punya batch_id yang sama untuk Bulanan.
  await step('buildWorkItems()/renderWorkBoard(): 1 nota Paket Bulanan (non-Tempo) berisi beberapa layanan tambahan (batch_id sama) tampil sebagai SATU kartu, bukan pecah per layanan (regresi bug nyata dilaporkan lewat screenshot)', async () => {
    transactions = [];
    allWorkUsage = [
      { id:'bwi-1', subscriptionId:'sub-bulanan-1', tanggal:'2026-09-20', estimasi:'2026-09-23', type:'layanan_tambahan', layananNama:'Cuci Setrika Super Ekspress', qty:1, satuan:'kg', harga:75900, subtotal:75900, workStatus:'belum', batchId:'batch-fitri' },
      { id:'bwi-2', subscriptionId:'sub-bulanan-1', tanggal:'2026-09-20', estimasi:'2026-09-23', type:'layanan_tambahan', layananNama:'Selimut Kecil', qty:1, satuan:'pcs', harga:5000, subtotal:5000, workStatus:'belum', batchId:'batch-fitri' },
      { id:'bwi-3', subscriptionId:'sub-bulanan-1', tanggal:'2026-09-20', estimasi:'2026-09-23', type:'layanan_tambahan', layananNama:'Selimut Perlak', qty:1, satuan:'pcs', harga:10000, subtotal:10000, workStatus:'belum', batchId:'batch-fitri' },
    ];
    renderWorkBoard();
    const html = document.getElementById('workBoardGrid').innerHTML;
    const cardCount = (html.match(/class="work-card"/g) || []).length;
    if (cardCount !== 1) throw new Error(`1 nota Bulanan dengan 3 layanan tambahan (batch_id sama) seharusnya jadi 1 kartu, bukan ${cardCount}: ` + html);
    if (!html.includes('Cuci Setrika Super Ekspress') || !html.includes('Selimut Kecil') || !html.includes('Selimut Perlak')) throw new Error('kartu gabungan harus tetap menyebutkan ketiga layanan: ' + html);
    if (!html.includes('Rp90.900')) throw new Error('harga kartu gabungan harus dijumlahkan dari semua layanan (75900+5000+10000=90900): ' + html);
  });

  } finally { todayISO = __papanAktifSavedTodayISO; }

  await step('expense catalog: add via addOrUpdateExpenseCatalogItem(), autocomplete fills harga/satuan, edit updates it', async () => {
    switchTab('pengeluaran');
    expenseCatalog = [];
    document.getElementById('expCatNama').value = 'Sabun Cair 5L';
    document.getElementById('expCatSatuan').value = 'liter';
    document.getElementById('expCatHarga').value = '30000';
    await addOrUpdateExpenseCatalogItem();
    if (expenseCatalog.length !== 1 || expenseCatalog[0].nama !== 'Sabun Cair 5L') throw new Error('catalog item not added: ' + JSON.stringify(expenseCatalog));

    document.getElementById('expNama').value = 'Sabun';
    showExpenseCatalogSuggest();
    const box = document.getElementById('expNamaSuggestBox');
    if (!box.classList.contains('show') || !box.innerHTML.includes('Sabun Cair 5L')) throw new Error('catalog suggest box did not show match');
    selectExpenseCatalogSuggest(expenseCatalog[0].id);
    if (document.getElementById('expHarga').value != 30000) throw new Error('selecting suggestion should fill harga');
    if (document.getElementById('expSatuan').value !== 'liter') throw new Error('selecting suggestion should fill satuan');

    editExpenseCatalogItem(expenseCatalog[0].id);
    document.getElementById('expCatHarga').value = '32000';
    await addOrUpdateExpenseCatalogItem();
    if (expenseCatalog[0].harga !== 32000) throw new Error('edit should update harga to 32000, got ' + expenseCatalog[0].harga);
  });

  await step('kategori pengeluaran is a free-text autocomplete (not a fixed dropdown) suggesting defaults + previously used values', () => {
    expenses = [{ id:'e-prev', tanggal:'2026-08-01', nama:'Beli X', qty:1, satuan:'pcs', harga:1000, jumlah:1000, kategori:'Kategori Custom Saya', catatan:'' }];
    document.getElementById('expKategori').value = '';
    showExpKategoriSuggest();
    const box = document.getElementById('expKategoriSuggestBox');
    if (!box.innerHTML.includes('Listrik')) throw new Error('default categories should be suggested');
    if (!box.innerHTML.includes('Kategori Custom Saya')) throw new Error('previously-used custom category should also be suggested (extensible categories)');
    selectExpKategoriSuggest(expKategoriSuggestOptions.indexOf('Kategori Custom Saya'));
    if (document.getElementById('expKategori').value !== 'Kategori Custom Saya') throw new Error('selecting suggestion should fill the input');
  });

  await step('REGRESI KEAMANAN (audit 13 Okt 2026): showExpKategoriSuggest() tidak boleh bisa di-attribute-breakout -- nama kategori dengan tanda kutip GANDA dulu bisa menyuntik event handler baru lewat onmousedown (stored XSS), sekarang pakai index ke array, bukan string mentah', () => {
    const payload = '" onmouseover="alert(1)//';
    expenses = [{ id:'e-xss', tanggal:'2026-08-01', nama:'Beli X', qty:1, satuan:'pcs', harga:1000, jumlah:1000, kategori: payload, catatan:'' }];
    document.getElementById('expKategori').value = '';
    showExpKategoriSuggest();
    const box = document.getElementById('expKategoriSuggestBox');
    const items = Array.from(box.querySelectorAll('.suggest-item'));
    // Teks kategori sekarang ada di <span> pertama (di sebelahnya ada tombol Edit/Hapus), jadi dicocokkan lewat span itu.
    const poisoned = items.find(el => el.firstElementChild && el.firstElementChild.textContent === payload);
    if (!poisoned) throw new Error('REGRESI: suggestion untuk kategori payload tidak ditemukan sama sekali: ' + box.innerHTML);
    // Cek lewat DOM API (properti elemen sungguhan), BUKAN substring di string
    // HTML -- payload-nya SENGAJA berisi teks "onmouseover=" sebagai LABEL
    // yang memang harus tetap tampil apa adanya (sudah benar di-escape lewat
    // escapeHTML() jadi teks biasa), jadi substring check di .innerHTML akan
    // selalu false-positive di sini. Yang benar-benar dicek: apakah elemen
    // itu SUNGGUHAN punya atribut `onmouseover` tersuntik (artinya attribute
    // breakout berhasil) -- harus null/tidak ada sama sekali.
    if (poisoned.onmouseover !== null) throw new Error('REGRESI KRITIS: nama kategori berhasil menyuntik HANDLER onmouseover sungguhan ke elemen DOM (stored XSS): ' + poisoned.outerHTML);
    if (poisoned.getAttribute('onmouseover') !== null) throw new Error('REGRESI KRITIS: nama kategori berhasil menyuntik ATRIBUT onmouseover sungguhan ke elemen DOM (stored XSS): ' + poisoned.outerHTML);
    if (typeof poisoned.onmousedown !== 'function') throw new Error('setiap suggestion harus tetap bisa dipilih lewat onmousedown (berbasis index): ' + poisoned.outerHTML);
    selectExpKategoriSuggest(expKategoriSuggestOptions.indexOf(payload));
    if (document.getElementById('expKategori').value !== payload) throw new Error('memilih suggestion lewat index harus tetap mengisi nilai kategori yang benar apa adanya: ' + document.getElementById('expKategori').value);
  });

  await step('submitExpense() builds an itemized nota (nama+qty+satuan+harga -> jumlah), like a regular transaction', async () => {
    expenses = [];
    document.getElementById('expTanggal').value = '2026-08-05';
    document.getElementById('expNama').value = 'Sabun Cair 5L';
    document.getElementById('expQty').value = '2';
    document.getElementById('expSatuan').value = 'liter';
    document.getElementById('expHarga').value = '30000';
    document.getElementById('expKategori').value = 'Deterjen & Perlengkapan';
    document.getElementById('expCatatan').value = 'Stok bulan Agustus';
    updateExpenseSubtotalPreview();
    if (document.getElementById('expJumlahPreview').textContent.indexOf('60.000') === -1 && document.getElementById('expJumlahPreview').textContent.indexOf('60,000') === -1) throw new Error('live preview should show 60.000');
    await submitExpense();
    if (expenses.length !== 1) throw new Error('expected 1 expense after submit, got ' + expenses.length);
    const e = expenses[0];
    if (e.nama !== 'Sabun Cair 5L' || e.qty !== 2 || e.harga !== 30000 || e.jumlah !== 60000) throw new Error('expense row mismatch: ' + JSON.stringify(e));
    if (document.getElementById('expNama').value !== '') throw new Error('nama field should reset after submit');
  });

  await step('Pengeluaran: kolom Nama Toko ikut tersimpan (dan tidak dikirim kalau kosong, supaya aman sebelum migrasi kolom)', async () => {
    expenses = [];
    document.getElementById('expTanggal').value = '2026-08-06';
    document.getElementById('expNama').value = 'Gas 3kg';
    document.getElementById('expQty').value = '2';
    document.getElementById('expHarga').value = '20000';
    document.getElementById('expKategori').value = 'Gas';
    document.getElementById('expToko').value = 'Agen Gas Pak Budi';
    await submitExpense();
    if (expenses.length !== 1 || expenses[0].toko !== 'Agen Gas Pak Budi') throw new Error('toko harus tersimpan di objek pengeluaran: ' + JSON.stringify(expenses));
    const originalFrom = sb.from; let sent = null;
    try {
      sb.from = (table) => {
        if (table !== 'expenses') return originalFrom(table);
        const q = { insert: (row) => { sent = row; return q; }, select: () => q, single: () => Promise.resolve({ data: { id: 'x-notoko', ...sent }, error: null }) };
        return q;
      };
      document.getElementById('expNama').value = 'Air Galon'; document.getElementById('expQty').value = '1';
      document.getElementById('expHarga').value = '5000'; document.getElementById('expToko').value = '';
      await submitExpense();
      if ('toko' in sent) throw new Error('toko kosong tidak boleh ikut dikirim ke database: ' + JSON.stringify(sent));
    } finally { sb.from = originalFrom; }
  });

  await step('Pengeluaran: diskon Rp & % (jumlah tersimpan = setelah diskon), tidak dikirim kalau 0, ditolak kalau >= subtotal', async () => {
    const set = (id, v) => { document.getElementById(id).value = v; };
    const originalFrom = sb.from; let sent = null;
    const savedExpenses = expenses;
    try {
      expenses = [];
      sb.from = (table) => {
        if (table !== 'expenses') return originalFrom(table);
        const q = { insert: (row) => { sent = row; return q; }, select: () => q, single: () => Promise.resolve({ data: { id: 'x-disk-' + Math.random(), ...sent }, error: null }) };
        return q;
      };
      const fill = () => { set('expTanggal', '2026-08-07'); set('expNama', 'Deterjen'); set('expQty', '2'); set('expHarga', '50000'); set('expKategori', 'Deterjen'); set('expToko', ''); };
      // 1) diskon Rp
      fill(); set('expDiskon', '10000'); set('expDiskonTipe', 'rp'); updateExpenseSubtotalPreview();
      if (!/90\.000|90,000/.test(document.getElementById('expJumlahPreview').textContent)) throw new Error('pratinjau harus 90.000, got ' + document.getElementById('expJumlahPreview').textContent);
      if (document.getElementById('expDiskonInfo').hidden) throw new Error('info subtotal/diskon harus tampil');
      await submitExpense();
      if (sent.jumlah !== 90000 || sent.diskon !== 10000) throw new Error('Rp: jumlah 90000 & diskon 10000, got ' + JSON.stringify(sent));
      if (document.getElementById('expDiskon').value !== '') throw new Error('kolom diskon harus kosong setelah simpan');
      // 2) diskon % diketik langsung (20% dari 100.000 = 20.000); tombol diskon cepat sudah dihapus
      if (document.getElementById('expDiskonChips') || document.querySelector('.exp-dc-chip') || typeof applyExpenseDiscountChip !== 'undefined') throw new Error('tombol diskon cepat harus sudah dihapus');
      fill(); set('expDiskon', '20'); set('expDiskonTipe', 'pct'); updateExpenseSubtotalPreview();
      if (!/80\.000|80,000/.test(document.getElementById('expJumlahPreview').textContent)) throw new Error('pratinjau 20% harus 80.000');
      await submitExpense();
      if (sent.jumlah !== 80000 || sent.diskon !== 20000) throw new Error('%: jumlah 80000 & diskon 20000, got ' + JSON.stringify(sent));
      // 3) tanpa diskon: kolom diskon TIDAK ikut dikirim (aman sebelum migrasi)
      fill(); sent = null; await submitExpense();
      if (!sent || 'diskon' in sent || sent.jumlah !== 100000) throw new Error('tanpa diskon: jangan kirim kolom diskon, got ' + JSON.stringify(sent));
      // 4) diskon >= subtotal ditolak, tidak menyimpan
      fill(); set('expDiskon', '100000'); set('expDiskonTipe', 'rp'); sent = null; const n = expenses.length;
      await submitExpense();
      if (sent !== null || expenses.length !== n) throw new Error('diskon sama dengan subtotal harus ditolak');
      fill(); set('expDiskon', '100'); set('expDiskonTipe', 'pct'); sent = null;
      await submitExpense();
      if (sent !== null) throw new Error('diskon 100% harus ditolak');
      // 5) edit: kolom diskon terisi dari data, bisa dikosongkan (diskon: 0 dikirim)
      const row = expenses.find(e => e.diskon === 20000);
      editExpense(row.id);
      if (document.getElementById('expDiskon').value !== '20000') throw new Error('edit harus mengisi diskon 20000');
      cancelExpenseEdit();
      if (document.getElementById('expDiskon').value !== '') throw new Error('batal edit harus mengosongkan diskon');
    } finally { sb.from = originalFrom; expenses = savedExpenses; cancelExpenseEdit(); }
  });

  await step('Pengeluaran: editExpense()+submitExpense() mengubah baris yang ada (UPDATE, bukan baris baru) dan mencatat riwayat edit', async () => {
    const originalFrom = sb.from;
    const saved = expenses;
    let updated = null, eqId = null;
    try {
      expenses = [{ id: 'e-edit', tanggal: '2026-08-01', nama: 'Gas 3kg', qty: 1, satuan: 'pcs', harga: 20000, jumlah: 20000, kategori: 'Gas', catatan: '', toko: '', outletId: null }];
      sb.from = (table) => {
        if (table !== 'expenses') return originalFrom(table);
        const q = { update: (row) => { updated = row; return q; }, eq: (c, v) => { eqId = v; return q; }, select: () => q,
          single: () => Promise.resolve({ data: { id: 'e-edit', ...updated }, error: null }) };
        return q;
      };
      editExpense('e-edit');
      if (editingExpenseId !== 'e-edit') throw new Error('editingExpenseId harus terisi');
      if (document.getElementById('expNama').value !== 'Gas 3kg') throw new Error('form harus terisi data lama');
      if (document.getElementById('expCancelBtn').style.display === 'none') throw new Error('tombol Batal Edit harus tampil saat mode edit');
      document.getElementById('expHarga').value = '22000';
      document.getElementById('expToko').value = 'Toko Baru';
      await submitExpense();
      if (expenses.length !== 1) throw new Error('edit tidak boleh menambah baris baru, jumlah=' + expenses.length);
      if (expenses[0].harga !== 22000 || expenses[0].jumlah !== 22000 || expenses[0].toko !== 'Toko Baru') throw new Error('perubahan harus tersimpan: ' + JSON.stringify(expenses[0]));
      if (eqId !== 'e-edit' || updated.toko !== 'Toko Baru' || updated.jumlah !== 22000) throw new Error('payload UPDATE salah: ' + JSON.stringify(updated));
      if (editingExpenseId !== null) throw new Error('mode edit harus selesai setelah simpan');
      if (document.getElementById('expCancelBtn').style.display !== 'none') throw new Error('tombol Batal Edit harus hilang setelah simpan');
    } finally { sb.from = originalFrom; expenses = saved; editingExpenseId = null; setExpenseEditUI(false); }
  });

  await step('Pengeluaran: rekap per kategori (total, jumlah, per bulan) dan edit/hapus kategori dengan pemindahan transaksi', async () => {
    const saved = expenses; const originalFrom = sb.from;
    const savedHidden = getHiddenExpenseCategories();
    try {
      expenses = [
        { id:'k1', tanggal:'2026-01-10', nama:'Gas', qty:1, satuan:'pcs', harga:20000, jumlah:20000, kategori:'Gas', catatan:'', toko:'', outletId:null },
        { id:'k2', tanggal:'2026-01-20', nama:'Gas', qty:1, satuan:'pcs', harga:25000, jumlah:25000, kategori:'Gas', catatan:'', toko:'', outletId:null },
        { id:'k3', tanggal:'2026-03-05', nama:'Gas', qty:1, satuan:'pcs', harga:30000, jumlah:30000, kategori:'Gas', catatan:'', toko:'', outletId:null },
        { id:'k4', tanggal:'2026-03-06', nama:'PLN', qty:1, satuan:'kali', harga:100000, jumlah:100000, kategori:'Listrik', catatan:'', toko:'', outletId:null },
      ];
      const tot = expenseCategoryTotals(expenses);
      if (tot[0].kat !== 'Listrik' || tot[0].total !== 100000 || tot[1].kat !== 'Gas' || tot[1].total !== 75000 || tot[1].count !== 3) throw new Error('total per kategori salah: ' + JSON.stringify(tot));
      const mon = expenseMonthlyByCategory(expenses, 2026);
      if (mon['Gas'][0] !== 45000 || mon['Gas'][2] !== 30000 || mon['Gas'][1] !== 0) throw new Error('Gas per bulan salah: ' + JSON.stringify(mon['Gas']));
      // UI rekap
      document.getElementById('expKatBulanYear').value = '2026';
      renderExpenseCategoryRecap(expenses);
      if (document.getElementById('expKatRekap').textContent.indexOf('Gas') === -1) throw new Error('rekap harus menampilkan kategori Gas');
      // mock update kategori
      const calls = [];
      sb.from = (table) => {
        if (table !== 'expenses') return originalFrom(table);
        const f = {}; const q = { update: (row) => { f.row = row; return q; }, eq: (c, v) => { f[c] = v; return q; },
          then: (res) => { calls.push(f); return res({ error: null }); } };
        return q;
      };
      openExpenseCategories();
      // GANTI NAMA: Gas -> Gas LPG
      let idx = expCatMgrNames.indexOf('Gas');
      expenseCategoryAction('rename', idx);
      document.getElementById('expCatRenameInput').value = 'Gas LPG';
      await confirmRenameExpenseCategory(idx);
      if (!expenses.filter(e => e.kategori === 'Gas LPG').length === 3) throw new Error('3 pengeluaran harus ikut berganti nama');
      if (expenses.some(e => e.kategori === 'Gas')) throw new Error('tidak boleh ada yang tersisa di nama lama');
      if (calls[0].row.kategori !== 'Gas LPG' || calls[0].kategori !== 'Gas') throw new Error('query UPDATE kategori salah: ' + JSON.stringify(calls[0]));
      // HAPUS dengan pindah: Listrik -> Gas LPG
      idx = expCatMgrNames.indexOf('Listrik');
      expenseCategoryAction('delete', idx);
      const sel = document.getElementById('expCatMoveTarget');
      if (!sel) throw new Error('harus muncul pilihan kategori tujuan saat kategori punya pengeluaran');
      const targets = JSON.parse(document.getElementById('expCatMgrAction').dataset.targets);
      if (targets.includes('Listrik')) throw new Error('kategori yang dihapus tidak boleh jadi tujuan');
      sel.value = String(targets.indexOf('Gas LPG'));
      await confirmDeleteExpenseCategory(idx);
      if (expenses.find(e => e.id === 'k4').kategori !== 'Gas LPG') throw new Error('pengeluaran Listrik harus pindah ke Gas LPG');
      if (!getHiddenExpenseCategories().includes('Listrik')) throw new Error('kategori bawaan yang dihapus harus disembunyikan dari daftar');
      if (distinctExpenseCategories().includes('Listrik')) throw new Error('Listrik tidak boleh muncul lagi di saran kategori');
      closeExpenseCategories();
    } finally {
      sb.from = originalFrom; expenses = saved; setHiddenExpenseCategories(savedHidden);
      document.getElementById('expenseCategoryModal').classList.remove('show');
    }
  });

  await step('Pengeluaran: daftar saran kategori punya tombol Edit & Hapus yang membuka panel kelola kategori', async () => {
    const saved = expenses;
    try {
      expenses = [{ id:'s1', tanggal:'2026-08-01', nama:'Gas', qty:1, satuan:'pcs', harga:20000, jumlah:20000, kategori:'Gas', catatan:'', toko:'', outletId:null }];
      document.getElementById('expKategori').value = '';
      showExpKategoriSuggest();
      const items = document.querySelectorAll('#expKategoriSuggestBox .suggest-item');
      if (!items.length) throw new Error('saran kategori harus tampil');
      if (items[0].querySelectorAll('button').length !== 2) throw new Error('tiap saran harus punya 2 tombol (edit, hapus)');
      const i = expKategoriSuggestOptions.indexOf('Gas');
      // klik tombol Hapus pada saran "Gas" tidak boleh ikut memilih kategori
      document.getElementById('expKategori').value = '';
      items[i].querySelectorAll('button')[1].dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
      if (document.getElementById('expKategori').value !== '') throw new Error('klik tombol tidak boleh memilih kategori');
      if (!document.getElementById('expenseCategoryModal').classList.contains('show')) throw new Error('modal Kelola Kategori harus terbuka');
      if (!document.getElementById('expCatMoveTarget')) throw new Error('panel hapus + pilihan pindah harus tampil untuk kategori yang punya pengeluaran');
      expenseCategoryAction(null);
      showExpKategoriSuggest();
      const j = expKategoriSuggestOptions.indexOf('Gas');
      document.querySelectorAll('#expKategoriSuggestBox .suggest-item')[j].querySelectorAll('button')[0].dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
      if (!document.getElementById('expCatRenameInput') || document.getElementById('expCatRenameInput').value !== 'Gas') throw new Error('panel ganti nama harus tampil berisi nama lama');
    } finally {
      expenses = saved;
      document.getElementById('expenseCategoryModal').classList.remove('show');
      expenseCategoryAction(null);
      document.getElementById('expKategoriSuggestBox').classList.remove('show');
    }
  });

  await step('Pengeluaran: Rekap per Kategori berupa dropdown yang memuat rincian tiap pengeluaran (terbaru di atas, nama/toko ter-escape)', () => {
    const list = [
      { id:'d1', tanggal:'2026-08-01', nama:'Gas 3kg', qty:2, satuan:'pcs', harga:20000, jumlah:40000, kategori:'Gas', catatan:'', toko:'Agen Pak Budi', outletId:null },
      { id:'d2', tanggal:'2026-08-05', nama:'<img src=x onerror=alert(1)>', qty:1, satuan:'pcs', harga:25000, jumlah:25000, kategori:'Gas', catatan:'', toko:'', outletId:null },
      { id:'d3', tanggal:'2026-08-03', nama:'PLN', qty:1, satuan:'kali', harga:100000, jumlah:100000, kategori:'Listrik', catatan:'', toko:'', outletId:null },
    ];
    renderExpenseCategoryRecap(list);
    const dets = document.querySelectorAll('#expKatRekap details.exp-kat-detail');
    if (dets.length !== 2) throw new Error('harus ada 1 dropdown per kategori, ada ' + dets.length);
    if (dets[0].open) throw new Error('dropdown harus tertutup di awal');
    const gas = Array.from(dets).find(d => d.querySelector('summary').textContent.includes('Gas'));
    const rows = gas.querySelectorAll('div > div[style*="justify-content:space-between"]');
    if (rows.length !== 2) throw new Error('rincian Gas harus 2 baris, ada ' + rows.length);
    if (!rows[0].textContent.includes('<img src=x')) throw new Error('urutan harus terbaru dulu (tanggal 5 Agu di atas) dan nama tampil sebagai teks');
    if (gas.querySelector('img')) throw new Error('KEAMANAN: nama pengeluaran tidak boleh jadi elemen HTML');
    if (!gas.textContent.includes('Agen Pak Budi')) throw new Error('nama toko harus tampil di rincian');
    gas.open = true; gas.dispatchEvent(new Event('toggle'));
    renderExpenseCategoryRecap(list);
    const gas2 = Array.from(document.querySelectorAll('#expKatRekap details')).find(d => d.querySelector('summary').textContent.includes('Gas'));
    if (!gas2.open) throw new Error('dropdown yang terbuka harus tetap terbuka setelah render ulang');
    expKatRecapOpen.clear();
    renderExpenseCategoryRecap([]);
  });

  await step('Pengeluaran: ketuk baris rincian di Rekap per Kategori -> gulir & sorot kartu catatan yang sama (punya Edit/Hapus)', () => {
    const saved = expenses;
    try {
      expenses = [
        { id:'g1', tanggal:'2026-08-01', nama:'Gas A', qty:1, satuan:'pcs', harga:20000, jumlah:20000, kategori:'Gas', catatan:'', toko:'', outletId:null },
        { id:'g2', tanggal:'2026-08-02', nama:'Gas B', qty:1, satuan:'pcs', harga:21000, jumlah:21000, kategori:'Gas', catatan:'', toko:'', outletId:null },
      ];
      document.getElementById('expPeriodeType').value = 'bulanan';
      document.getElementById('expBulan').value = '2026-08';
      renderExpenseList();
      const cards = document.querySelectorAll('#expenseList .trx-card');
      if (cards.length !== 2) throw new Error('daftar harus punya 2 kartu, ada ' + cards.length);
      let scrolled = 0; const origScroll = Element.prototype.scrollIntoView;
      Element.prototype.scrollIntoView = function(){ scrolled++; this.dataset.scrolledTo = '1'; };
      try {
        const rows = document.querySelectorAll('#expKatRekap details [role="button"]');
        if (rows.length !== 2) throw new Error('2 baris rincian harus bisa diketuk, ada ' + rows.length);
        // baris pertama = terbaru = Gas B (g2)
        rows[0].click();
        const target = Array.from(cards).find(c => c.dataset.expId === 'g2');
        if (!target.classList.contains('exp-flash') || target.dataset.scrolledTo !== '1') throw new Error('kartu Gas B harus tergulir & tersorot');
        if (Array.from(cards).find(c => c.dataset.expId === 'g1').dataset.scrolledTo === '1') throw new Error('kartu lain tidak boleh ikut');
        if (!target.querySelector('button[onclick^="editExpense"]') || !target.querySelector('button[onclick^="deleteExpense"]')) throw new Error('kartu tujuan harus punya tombol Edit & Hapus');
      } finally { Element.prototype.scrollIntoView = origScroll; }
    } finally { expenses = saved; renderExpenseList(); }
  });

  await step('Pengeluaran: halaman terpisah dengan bilah tab di atas (Catat/Riwayat/Per Kategori/Per Bulan/Per Toko), kartu Periode hanya di halaman yang butuh, rekap per toko', () => {
    const saved = expenses;
    try {
      const vis = (sub) => document.querySelector('#view-pengeluaran .exp-panel[data-sub="' + sub + '"]').classList.contains('active');
      const period = () => document.getElementById('expPeriodCard').style.display !== 'none';
      showExpenseTab('catat');
      if (!vis('catat') || vis('riwayat') || vis('kategori') || period()) throw new Error('halaman Catat: hanya form yang tampil, kartu Periode tersembunyi');
      showExpenseTab('riwayat');
      if (!vis('riwayat') || vis('catat') || !period()) throw new Error('halaman Riwayat: daftar + kartu Periode tampil');
      showExpenseTab('bulanan');
      if (!vis('bulanan') || period()) throw new Error('halaman Bulanan: tanpa kartu Periode');
      showExpenseTab('toko');
      if (!vis('toko') || !period()) throw new Error('halaman Toko: rekap toko + kartu Periode');
      const active = document.querySelectorAll('#view-pengeluaran .exp-rail-btn.active');
      if (active.length !== 1 || active[0].dataset.sub !== 'toko') throw new Error('tepat satu tombol rel yang aktif');
      showExpenseTab('ngawur');
      if (!vis('catat')) throw new Error('nama halaman tak dikenal harus jatuh ke Catat');
      expenses = [];
      renderExpenseStoreRecap([
        { id:'a', tanggal:'2026-08-01', nama:'A', jumlah:30000, kategori:'Gas', toko:'Toko <b>X</b>' },
        { id:'b', tanggal:'2026-08-02', nama:'B', jumlah:10000, kategori:'Gas', toko:'Toko <b>X</b>' },
        { id:'c', tanggal:'2026-08-03', nama:'C', jumlah:10000, kategori:'Gas', toko:'' },
      ]);
      const rek = document.getElementById('expTokoRekap');
      if (rek.querySelector('b')) throw new Error('KEAMANAN: nama toko tidak boleh jadi elemen HTML');
      if (!rek.textContent.includes('(2x') || !rek.textContent.includes('tanpa nama toko')) throw new Error('rekap toko harus menghitung per toko dan grup tanpa toko: ' + rek.textContent);
      // edit dari halaman manapun harus membuka halaman Catat
      expenses = [{ id:'ed1', tanggal:'2026-08-01', nama:'Gas', qty:1, satuan:'pcs', harga:20000, jumlah:20000, kategori:'Gas', catatan:'', toko:'', outletId:null }];
      showExpenseTab('riwayat');
      editExpense('ed1');
      if (!vis('catat')) throw new Error('editExpense() harus pindah ke halaman Catat');
    } finally { cancelExpenseEdit(); expenses = saved; showExpenseTab('catat'); }
  });

  await step('Transaksi Baru: Nama|HP, Tanggal|Estimasi, Diskon|DP, Status|Catatan tiap pasang dalam satu .row2 (2 kolom di HP); Tambah Layanan tepat setelah item-row; Status ikut kartu Layanan', async () => {
    const pasang = [['inNama','inHP'],['inTanggal','inEstimasi'],['inDiskon','inDP'],['inStatus','inCatatan']];
    for (const [a, b] of pasang) {
      const ra = document.getElementById(a).closest('.row2'), rb = document.getElementById(b).closest('.row2');
      if (!ra || ra !== rb) throw new Error(a + ' dan ' + b + ' harus dalam .row2 yang sama');
    }
    const form = document.getElementById('itemForm');
    if (!form.querySelector(':scope > .item-row') || form.lastElementChild.tagName !== 'BUTTON') throw new Error('tombol + Tambah Layanan harus elemen terakhir #itemForm (setelah .item-row)');
    if (document.getElementById('inStatus').closest('.card') !== document.getElementById('itNama').closest('.card')) throw new Error('Status/Catatan harus dalam kartu Layanan');
    if (!document.getElementById('itNama').getAttribute('aria-label')) throw new Error('#itNama harus punya aria-label (label visual disembunyikan di HP)');
    const kontak = document.querySelector('.trx-kontak-btn');
    if (!kontak || !kontak.getAttribute('aria-label')) throw new Error('tombol Kontak harus punya aria-label (teksnya disembunyikan di HP)');
    // Pengeluaran: Catatan selebar penuh di HP, sisanya pasangan 2 kolom
    const cells = [...document.querySelectorAll('.exp-grid3 > .exp-cell')];
    if (cells.length !== 9 || !cells[8].querySelector('#expCatatan')) throw new Error('grid pengeluaran harus 9 sel dengan Catatan terakhir');
  });

  await step('Riwayat: Status, Dari, Sampai dalam satu grid filter (rapat); Peringkat: Jenis Periode sejajar Bulan/Tahun', async () => {
    const g = document.querySelector('.hist-filter');
    if (!g) throw new Error('.hist-filter harus ada');
    for (const id of ['historyStatusFilter','historyDariFilter','historySampaiFilter','historyResetFilterBtn']) if (!g.querySelector('#' + id)) throw new Error(id + ' harus di dalam .hist-filter');
    const r = document.getElementById('rankPeriodeType').closest('.rank-row');
    if (!r || !r.contains(document.getElementById('rankBulan')) || !r.contains(document.getElementById('rankTahun'))) throw new Error('Jenis Periode, Bulan, Tahun harus satu .rank-row');
  });

  await step('Pencarian Pengeluaran: cari nama/kategori/toko/catatan di semua periode, huruf besar-kecil diabaikan, kosong = kembali normal', async () => {
    const savedExp = expenses, input = document.getElementById('expSearchInput');
    const mk = (id, tanggal, nama, kategori, toko, catatan, jumlah) => ({ id, tanggal, nama, kategori, toko, catatan, jumlah, qty:1, satuan:'pcs', harga:jumlah, diskon:0, outletId:null });
    try {
      expenses = [mk('s1','2020-01-05','Sabun Cair 5L','Perlengkapan','Toko Sinar','',30000), mk('s2','2019-03-02','Bayar Listrik','Listrik','PLN','bulan Maret',500000)];
      const list = document.getElementById('expenseList'), info = document.getElementById('expSearchInfo');
      const cari = (q) => { input.value = q; renderExpenseList(); return list.textContent; };
      if (!cari('sabun').includes('Sabun Cair 5L') || cari('sabun').includes('Bayar Listrik')) throw new Error('cari nama harus menemukan Sabun saja (walau beda periode)');
      if (info.hidden) throw new Error('info hasil pencarian harus tampil');
      if (!cari('SINAR').includes('Sabun Cair 5L')) throw new Error('cari toko (huruf besar) harus menemukan');
      if (!cari('maret').includes('Bayar Listrik')) throw new Error('cari catatan harus menemukan');
      if (!cari('perlengkapan').includes('Sabun Cair 5L')) throw new Error('cari kategori harus menemukan');
      if (!cari('tidak-ada-xyz').includes('Tidak ada pengeluaran yang cocok')) throw new Error('tanpa hasil harus ada pesan');
      cari('');
      if (!info.hidden) throw new Error('info pencarian harus disembunyikan saat kosong');
      if (list.textContent.includes('Sabun Cair 5L')) throw new Error('tanpa pencarian, pengeluaran di luar periode tidak boleh tampil');
      if (input.maxLength !== 80) throw new Error('kolom cari harus dibatasi 80 karakter');
    } finally {
      expenses = savedExp; input.value = ''; renderExpenseList();
    }
  });

  await step('Paket/Tempo: Nama|HP, Jenis|Paket, Berat|Catatan, Harga|Tombol tiap pasang dalam satu .row2', async () => {
    const pair = (a, b) => { const x = document.getElementById(a), y = document.getElementById(b); const r = x && x.closest('.row2'); if (!r || !r.contains(y)) throw new Error(a + ' dan ' + b + ' harus satu .row2'); };
    pair('subsNama', 'subsHP'); pair('subsTipe', 'subsPaket'); pair('usageBerat', 'usageCatatan'); pair('extraHarga', 'extraSectionSubmitBtn');
    if (!document.querySelector('.bonus-banner')) throw new Error('banner bonus harus punya class bonus-banner');
  });

  await step('Pengeluaran: form 3 kolom sama lebar di layar lebar (seperti Lacak Duit), 2 kolom di HP, urutan isian terjaga', async () => {
    showExpenseTab('catat');
    const grid = document.querySelector('.exp-grid3');
    if (!grid) throw new Error('.exp-grid3 harus ada');
    const cols = getComputedStyle(grid).gridTemplateColumns.split(' ');
    if (window.innerWidth > 560) {
      if (cols.length !== 3) throw new Error('harus 3 kolom di layar lebar, got ' + cols.length);
      const w = cols.map(parseFloat);
      if (Math.max(...w) - Math.min(...w) > 1) throw new Error('3 kolom harus sama lebar (toleransi 1px): ' + cols.join(' '));
    } else if (cols.length !== 2) throw new Error('harus 2 kolom di HP, got ' + cols.length);
    const urutan = [...grid.querySelectorAll('input:not([type=hidden]), select')].filter(e => e.id).map(e => e.id).filter(id => id !== 'expDiskonTipe');
    const harapan = ['expTanggal','expNama','expQty','expSatuan','expHarga','expDiskon','expKategori','expToko','expCatatan'];
    if (JSON.stringify(urutan) !== JSON.stringify(harapan)) throw new Error('urutan isian berubah: ' + urutan.join(','));
  });

  await step('Pengeluaran: navigasi keyboard Enter/Home/End/PageUp/PageDown sama seperti form Transaksi', async () => {
    const press = (id, key) => { const el = document.getElementById(id); el.focus(); el.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })); return document.activeElement && document.activeElement.id; };
    // Tata letak 3 kolom: [Tanggal Nama Qty] / [Satuan Harga Diskon] / [Kategori Toko Catatan]; urutan Enter tetap Tanggal->Nama->Qty->Satuan->Harga->Diskon->Kategori->Toko->Catatan
    const alur = [['expTanggal','expNama'],['expNama','expQty'],['expQty','expSatuan'],['expSatuan','expHarga'],['expHarga','expDiskon'],['expDiskon','expKategori'],['expKategori','expToko'],['expToko','expCatatan']];
    for (const [dari, ke] of alur) if (press(dari, 'Enter') !== ke) throw new Error('Enter di ' + dari + ' harus ke ' + ke);
    if (press('expTanggal', 'End') !== 'expNama') throw new Error('End di Tanggal harus ke Nama');
    if (press('expNama', 'Home') !== 'expTanggal') throw new Error('Home di Nama harus ke Tanggal');
    if (press('expSatuan', 'End') !== 'expHarga') throw new Error('End di Satuan harus ke Harga');
    if (press('expHarga', 'Home') !== 'expSatuan') throw new Error('Home di Harga harus ke Satuan');
    if (press('expNama', 'PageDown') !== 'expHarga') throw new Error('PageDown di Nama harus ke Harga (kolom tengah baris 2)');
    if (press('expHarga', 'PageUp') !== 'expNama') throw new Error('PageUp di Harga harus ke Nama');
    if (press('expQty', 'PageDown') !== 'expDiskon') throw new Error('PageDown di Qty harus ke Diskon');
    if (press('expHarga', 'PageDown') !== 'expToko') throw new Error('PageDown di Harga harus ke Toko');
  });

  await step('Layanan Tambahan Tempo/Bulanan: Enter/Home/End/PageUp/PageDown berfungsi seperti Transaksi, Enter di Harga menambahkan layanan', async () => {
    const press = (id, key) => { const el = document.getElementById(id); el.focus(); el.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })); return document.activeElement && document.activeElement.id; };
    // Form ada di dalam modal Detail Paket -- harus tampil supaya elemennya bisa difokus.
    const detailModal = document.getElementById('subsDetailModal');
    detailModal.classList.add('show');
    try {
    if (press('extraTanggal', 'Enter') !== 'extraEstimasi') throw new Error('Enter di Tanggal harus ke Estimasi');
    if (press('extraEstimasi', 'Enter') !== 'extraLayanan') throw new Error('Enter di Estimasi harus ke Nama Layanan');
    if (press('extraLayanan', 'Enter') !== 'extraQty') throw new Error('Enter di Nama Layanan harus ke Qty');
    if (press('extraQty', 'End') !== 'extraSatuan') throw new Error('End di Qty harus ke Satuan');
    if (press('extraSatuan', 'Home') !== 'extraQty') throw new Error('Home di Satuan harus ke Qty');
    if (press('extraTanggal', 'End') !== 'extraEstimasi') throw new Error('End di Tanggal harus ke Estimasi');
    if (press('extraLayanan', 'PageDown') !== 'extraQty') throw new Error('PageDown di Nama Layanan harus ke Qty');
    if (press('extraHarga', 'PageUp') !== 'extraQty') throw new Error('PageUp di Harga harus ke Qty');
    const orig = window.addExtraService; let called = 0;
    try {
      window.addExtraService = async () => { called++; };
      press('extraSatuan', 'Enter'); // ke Harga
      press('extraHarga', 'Enter');
      await new Promise(r => setTimeout(r, 20));
      if (called !== 1) throw new Error('Enter di Harga harus memanggil addExtraService(), dipanggil ' + called + 'x');
      if (document.activeElement.id !== 'extraLayanan') throw new Error('setelah menambah, fokus harus balik ke Nama Layanan, fokus di ' + document.activeElement.id);
    } finally { window.addExtraService = orig; }
    } finally { detailModal.classList.remove('show'); }
  });

  await step('submitExpense() rejects when nama is empty or qty*harga is zero', async () => {
    const before = expenses.length;
    document.getElementById('expNama').value = '';
    document.getElementById('expHarga').value = '5000';
    await submitExpense();
    if (expenses.length !== before) throw new Error('should not insert expense without nama');
    document.getElementById('expNama').value = 'Barang Gratis';
    document.getElementById('expHarga').value = '0';
    await submitExpense();
    if (expenses.length !== before) throw new Error('should not insert expense with jumlah=0');
  });

  await step('getExpPeriodeRange()/renderExpenseList() support Harian, Bulanan, and Tahunan and filter correctly', () => {
    expenses = [
      { id:'exp-in', tanggal:'2026-08-20', nama:'Gaji', qty:1, satuan:'kali', harga:500000, jumlah:500000, kategori:'Gaji Karyawan', catatan:'' },
      { id:'exp-other-day', tanggal:'2026-08-05', nama:'Token', qty:1, satuan:'kali', harga:150000, jumlah:150000, kategori:'Listrik', catatan:'' },
      { id:'exp-other-month', tanggal:'2026-07-15', nama:'Air', qty:1, satuan:'kali', harga:80000, jumlah:80000, kategori:'Air', catatan:'' },
      { id:'exp-other-year', tanggal:'2025-08-15', nama:'Sewa', qty:1, satuan:'kali', harga:1000000, jumlah:1000000, kategori:'Sewa Tempat', catatan:'' },
    ];
    document.getElementById('expPeriodeType').value = 'harian';
    document.getElementById('expHari').value = '2026-08-20';
    renderExpenseList();
    if (document.getElementById('expStTotal').textContent.indexOf('500.000') === -1 && document.getElementById('expStTotal').textContent.indexOf('500,000') === -1) throw new Error('harian filter wrong total: ' + document.getElementById('expStTotal').textContent);
    if (document.getElementById('expStCount').textContent !== '1') throw new Error('harian filter should match exactly 1 row');

    document.getElementById('expPeriodeType').value = 'bulanan';
    document.getElementById('expBulan').value = '2026-08';
    renderExpenseList();
    if (document.getElementById('expStCount').textContent !== '2') throw new Error('bulanan filter should match 2 rows (Aug), got ' + document.getElementById('expStCount').textContent);

    document.getElementById('expPeriodeType').value = 'tahunan';
    document.getElementById('expTahun').value = '2026';
    renderExpenseList();
    if (document.getElementById('expStCount').textContent !== '3') throw new Error('tahunan filter should match 3 rows (2026), got ' + document.getElementById('expStCount').textContent);
    if (!expenseReportCache || expenseReportCache.list.length !== 3) throw new Error('expenseReportCache should be populated for PDF export');
  });

  await step('deleteExpense() asks confirmation, does NOT delete when cancelled, deletes when confirmed, then "Urungkan" restores it (with items intact)', async () => {
    const originalConfirm = window.confirm;
    window.confirm = () => false;
    await deleteExpense('exp-in');
    if (!expenses.some(e => e.id === 'exp-in')) throw new Error('expense should NOT be deleted when confirm() returns false');

    window.confirm = () => true;
    await deleteExpense('exp-in');
    window.confirm = originalConfirm;
    if (expenses.some(e => e.id === 'exp-in')) throw new Error('expense should be deleted after confirming');

    const toast = document.getElementById('toast');
    const btn = toast.querySelector('.toast-action');
    if (!btn || btn.textContent !== 'Urungkan') throw new Error('deleteExpense toast missing Urungkan action');
    btn.onclick();
    await new Promise(r => setTimeout(r, 150));
    const restored = expenses.find(e => e.kategori === 'Gaji Karyawan' && e.jumlah === 500000);
    if (!restored) throw new Error('expense not restored by Urungkan');
    if (restored.nama !== 'Gaji' || restored.qty !== 1) throw new Error('undo should restore full itemized row, got ' + JSON.stringify(restored));
  });

  await step('REGRESI (audit 9 Okt 2026): deleteExpense() HARUS tercatat di edit_log (dulu penghapusan pengeluaran tidak meninggalkan jejak sama sekali), termasuk saat "Urungkan" dipakai', async () => {
    const before = fakeEditLogRows.length;
    expenses.push({ id: 'exp-log-test', tanggal: '2026-08-01', nama: 'Deterjen', qty: 2, satuan: 'pak', harga: 25000, jumlah: 50000, kategori: 'Deterjen & Perlengkapan', catatan: '' });
    const originalConfirm = window.confirm;
    window.confirm = () => true;
    try {
      await deleteExpense('exp-log-test');
      const deleteLog = fakeEditLogRows.slice(before).find(r => r.entity_type === 'expense' && r.entity_id === 'exp-log-test');
      if (!deleteLog) throw new Error('REGRESI: deleteExpense() harus memanggil logEditHistory(\'expense\', id, ...) sebelum hapus, tidak ada baris edit_log untuk exp-log-test');
      if (!deleteLog.changes || !deleteLog.changes[0] || !deleteLog.changes[0].from.includes('Deterjen')) throw new Error('log penghapusan harus menyertakan snapshot nama/jumlah yang dihapus: ' + JSON.stringify(deleteLog));

      const toast = document.getElementById('toast');
      const btn = toast.querySelector('.toast-action');
      btn.onclick();
      await new Promise(r => setTimeout(r, 150));
      const restoredId = expenses.find(e => e.nama === 'Deterjen' && e.jumlah === 50000).id;
      const restoreLog = fakeEditLogRows.find(r => r.entity_type === 'expense' && r.entity_id === restoredId && r.changes[0].field === '_restored');
      if (!restoreLog) throw new Error('REGRESI: "Urungkan" pengeluaran juga harus tercatat di edit_log (entity_id baris baru), supaya undo tidak jadi cara diam-diam menghapus jejak hapus di atas');
    } finally {
      window.confirm = originalConfirm;
      expenses = expenses.filter(e => e.id !== 'exp-log-test');
    }
  });

  // --- Laba Rugi: per bulan & per tahun, dengan rincian per kategori ---
  await step('renderLabaRugi() (Bulanan) computes Pendapatan Bersih = pemasukan (omzet) - pengeluaran, with a kategori breakdown', () => {
    transactions = [
      { id:'t1', kode:'TX-1', nama:'Budi', hp:'', tanggal:'2026-08-10', estimasi:null, items:[], diskon:0, total:300000, dp:300000, status:'lunas', catatan:'' },
    ];
    expenses = [
      { id:'exp-a', tanggal:'2026-08-05', nama:'Token', qty:1, satuan:'kali', harga:150000, jumlah:150000, kategori:'Listrik', catatan:'' },
      { id:'exp-b', tanggal:'2026-08-20', nama:'Gaji', qty:1, satuan:'kali', harga:500000, jumlah:500000, kategori:'Gaji Karyawan', catatan:'' },
    ];
    document.getElementById('lrPeriodeType').value = 'bulanan';
    document.getElementById('lrBulan').value = '2026-08';
    renderLabaRugi();
    const pemasukan = document.getElementById('lrPemasukan').textContent;
    const pengeluaran = document.getElementById('lrPengeluaran').textContent;
    const labaRugi = document.getElementById('lrLabaRugi').textContent;
    if (!pemasukan.includes('300.000') && !pemasukan.includes('300,000')) throw new Error('expected pemasukan 300.000, got ' + pemasukan);
    if (!pengeluaran.includes('650.000') && !pengeluaran.includes('650,000')) throw new Error('expected pengeluaran 650.000, got ' + pengeluaran);
    if (!labaRugi.startsWith('Rugi') || (!labaRugi.includes('350.000') && !labaRugi.includes('350,000'))) throw new Error('expected "Rugi Rp350.000", got ' + labaRugi);
    const breakdown = document.getElementById('lrBreakdown').innerHTML;
    if (!breakdown.includes('Gaji Karyawan') || !breakdown.includes('Listrik')) throw new Error('kategori breakdown missing entries: ' + breakdown);
    if (!labaRugiCache) throw new Error('labaRugiCache should be populated for PDF export');
  });

  await step('renderLabaRugi() (Tahunan) aggregates the whole year and shows "Untung" (profit) in green', () => {
    transactions = [
      { id:'t2', kode:'TX-2', nama:'Sari', hp:'', tanggal:'2026-03-12', estimasi:null, items:[], diskon:0, total:900000, dp:900000, status:'lunas', catatan:'' },
      { id:'t3', kode:'TX-3', nama:'Rudi', hp:'', tanggal:'2026-11-01', estimasi:null, items:[], diskon:0, total:400000, dp:400000, status:'lunas', catatan:'' },
    ];
    expenses = [
      { id:'exp-c', tanggal:'2026-01-05', nama:'Token', qty:1, satuan:'kali', harga:150000, jumlah:150000, kategori:'Listrik', catatan:'' },
      { id:'exp-old', tanggal:'2025-12-31', nama:'Token Lama', qty:1, satuan:'kali', harga:99999, jumlah:99999, kategori:'Listrik', catatan:'' },
    ];
    document.getElementById('lrPeriodeType').value = 'tahunan';
    document.getElementById('lrTahun').value = '2026';
    renderLabaRugi();
    const pemasukan = document.getElementById('lrPemasukan').textContent;
    const labaRugi = document.getElementById('lrLabaRugi').textContent;
    if (!pemasukan.includes('1.300.000') && !pemasukan.includes('1,300,000')) throw new Error('expected yearly pemasukan 1.300.000 (900k+400k), got ' + pemasukan);
    if (!labaRugi.startsWith('Untung') || (!labaRugi.includes('1.150.000') && !labaRugi.includes('1,150,000'))) throw new Error('expected "Untung Rp1.150.000", got ' + labaRugi);
  });

  await step('renderReport()/renderPerPelangganReport() count a Tempo customer\'s still-running (unpaid) tab in "Belum Lunas", even with zero transactions rows', () => {
    outlets = []; currentOutletId = null; reportOutletFilter = '';
    transactions = [
      { id:'paid-1', kode:'TX-PAID', nama:'Fitri/ Azkiya', hp:'0812', tanggal:'2026-08-05', estimasi:null, items:[], diskon:0, total:50000, dp:50000, status:'lunas', catatan:'', outletId:null },
    ];
    const tempoUnpaid = { id:'sub-tempo-unpaid', nama:'Fitri/ Azkiya', hp:'0812', paketNama:'Tempo (Bayar Nanti)', hargaPaket:0, hargaLebihKg:0, kuotaKg:0, tanggalMulai:'2026-08-01', tanggalSelesai:'2026-08-01', status:'aktif', statusBayar:'belum', dp:0, lunasAt:null, transactionId:null, terpakai:0, outletId:null };
    subscriptions = [tempoUnpaid];
    allWorkUsage = [
      { id:'wu1', subscriptionId:'sub-tempo-unpaid', tanggal:'2026-08-24', estimasi:null, type:'layanan_tambahan', layananNama:'Cuci setrika super ekspress', qty:5.54, satuan:'kg', harga:15000, subtotal:83100, workStatus:'belum', batchId:'b-unpaid' },
      { id:'wu2', subscriptionId:'sub-tempo-unpaid', tanggal:'2026-08-24', estimasi:null, type:'layanan_tambahan', layananNama:'handuk', qty:1, satuan:'pcs', harga:5000, subtotal:5000, workStatus:'belum', batchId:'b-unpaid' },
    ];

    // subscriptionOutstanding() must read live from allWorkUsage (no dp paid, no excess-kuota component for Tempo).
    if (subscriptionOutstanding(tempoUnpaid) !== 88100) throw new Error('expected outstanding 88100, got ' + subscriptionOutstanding(tempoUnpaid));

    // Main monthly Laporan: the running Tempo tab must count in "Belum Lunas" for the current month.
    document.getElementById('reportMonth').value = '2026-08';
    renderReport();
    const stBelum = document.getElementById('stBelum').textContent;
    if (!stBelum.includes('88.100')) throw new Error('main Laporan "Belum Lunas" should include the running Tempo tab (88.100): ' + stBelum);
    const stTrx = document.getElementById('stTrx').textContent;
    if (stTrx !== '1') throw new Error('main Laporan "Jumlah Transaksi" should still be 1 (only the real paid transaction; running tab is not a `transactions` row): ' + stTrx);

    // Laporan Per Pelanggan: pick the same customer, must show BOTH a "Lunas" section (the paid transaction)
    // AND a "Belum Lunas" section (the 2 Tempo visits merged into 1 transaction, as fixed earlier), as two
    // distinct parts, matching the user's explicit ask.
    populatePerNamaSelect();
    const opts = Array.from(document.getElementById('perNama').options).map(o=>o.value);
    if (!opts.includes('Fitri/ Azkiya')) throw new Error('Laporan Per Pelanggan customer dropdown missing the Tempo customer: ' + JSON.stringify(opts));
    document.getElementById('perNama').value = 'Fitri/ Azkiya';
    document.getElementById('perPeriodeType').value = 'custom';
    togglePerPeriodeFields();
    document.getElementById('perDari').value = '2026-01-01';
    document.getElementById('perSampai').value = '2026-12-31';
    renderPerPelangganReport();

    const perStBelum = document.getElementById('perStBelum').textContent;
    if (!perStBelum.includes('88.100')) throw new Error('Laporan Per Pelanggan "Belum Lunas" should include the running Tempo tab: ' + perStBelum);
    const perStLunas = document.getElementById('perStLunas').textContent;
    if (!perStLunas.includes('50.000')) throw new Error('Laporan Per Pelanggan "Sudah Lunas" should only count the real paid transaction: ' + perStLunas);
    const perStTrx = document.getElementById('perStTrx').textContent;
    if (perStTrx !== '2') throw new Error('expected Jumlah Transaksi 2 (1 paid + 1 merged unpaid Tempo transaction), got ' + perStTrx);

    const html = document.getElementById('perResultList').innerHTML;
    if (!html.includes(t('Lunas')) || !html.includes(t('Belum Lunas'))) throw new Error('per-customer report must render two distinct sections, Lunas and Belum Lunas: ' + html);
    if ((html.match(/•/g)||[]).length !== 2) throw new Error('the 2 Tempo visits (same batch) must appear merged with 2 bullet lines under Belum Lunas: ' + html);
    if (!html.includes('88.100')) throw new Error('merged Tempo transaction total not shown in Belum Lunas section: ' + html);
    if (!html.includes(t('Sisa Tagihan Saat Ini'))) throw new Error('missing the "Sisa Tagihan Saat Ini" subtotal row for the running Tempo tab: ' + html);
  });

  // Regresi (ditemukan lewat audit): renderReport()/renderPerPelangganReport() belum pakai
  // Math.max(...,0) per transaksi untuk "Belum Lunas", beda dari rekapPelangganTotals() yang
  // sudah benar -- data LAMA dari sebelum auto-promote lunas (PR#20) bisa saja status='belum'
  // tapi dp>total (kelebihan bayar dititip). Tanpa clamp, kontribusi NEGATIF transaksi itu diam-diam
  // "menutupi" piutang transaksi lain yang benar-benar belum dibayar -- pola masking yang sama
  // seperti bug nyata PR#19, cuma lewat jalur lupa-clamp bukan pengurangan agregat.
  await step('renderReport()/renderPerPelangganReport(): "Belum Lunas" memakai Math.max(total-dp,0) PER TRANSAKSI -- transaksi lama status=belum dengan dp>total (kelebihan bayar dititip) TIDAK BOLEH menutupi piutang transaksi lain', () => {
    outlets = []; currentOutletId = null; reportOutletFilter = '';
    transactions = [
      { id:'overpaid-1', kode:'TX-OVERPAID', nama:'Dedi Lama', hp:'0813', tanggal:'2026-08-03', estimasi:null, items:[], diskon:0, total:100000, dp:150000, status:'belum', catatan:'', outletId:null },
      { id:'unpaid-1', kode:'TX-UNPAID', nama:'Dedi Lama', hp:'0813', tanggal:'2026-08-10', estimasi:null, items:[], diskon:0, total:50000, dp:0, status:'belum', catatan:'', outletId:null },
    ];
    subscriptions = [];
    allWorkUsage = [];

    document.getElementById('reportMonth').value = '2026-08';
    renderReport();
    const stBelum = document.getElementById('stBelum').textContent;
    if (stBelum.includes('0') && !stBelum.includes('50.000')) throw new Error('REGRESI MASKING: "Belum Lunas" harus tetap 50.000 (piutang TX-UNPAID), bukan ketutupan kelebihan bayar TX-OVERPAID: ' + stBelum);
    if (!stBelum.includes('50.000')) throw new Error('"Belum Lunas" harus menampilkan 50.000 (piutang TX-UNPAID yang genuine): ' + stBelum);

    populatePerNamaSelect();
    document.getElementById('perNama').value = 'Dedi Lama';
    document.getElementById('perPeriodeType').value = 'custom';
    togglePerPeriodeFields();
    document.getElementById('perDari').value = '2026-01-01';
    document.getElementById('perSampai').value = '2026-12-31';
    renderPerPelangganReport();
    const perStBelum = document.getElementById('perStBelum').textContent;
    if (!perStBelum.includes('50.000')) throw new Error('REGRESI MASKING (per pelanggan): "Belum Lunas" harus tetap 50.000, bukan ketutupan kelebihan bayar transaksi lain: ' + perStBelum);
    const html = document.getElementById('perResultList').innerHTML;
    if (html.includes('-50.000') || html.includes('Rp-')) throw new Error('baris rincian "Belum Lunas" tidak boleh menampilkan nilai negatif: ' + html);
  });

  // Regression: reported live -- a partially-paid "Belum Lunas" transaction showed its per-line amount
  // in the itemized breakdown as the FULL total (trx.total) instead of the actual outstanding balance
  // (total-dp), so it visually disagreed with the correct "Belum Lunas" summary card right above it
  // (which already used total-trxCashReceived(t)). Same bug existed in the PDF export's row for it.
  await step('renderPerPelangganReport(): baris rincian "Belum Lunas" per transaksi menampilkan sisa (total-dp) yang belum dibayar, bukan total penuh -- harus sinkron dengan kartu ringkasan di atasnya', () => {
    outlets = []; currentOutletId = null; reportOutletFilter = '';
    subscriptions = []; allWorkUsage = [];
    transactions = [
      { id:'b1', kode:'LND-B1', nama:'Abid', hp:'', tanggal:'2026-09-11', estimasi:null, items:[], diskon:0, total:81000, dp:30000, status:'belum', catatan:'', outletId:null },
    ];
    populatePerNamaSelect();
    document.getElementById('perNama').value = 'Abid';
    document.getElementById('perPeriodeType').value = 'custom';
    togglePerPeriodeFields();
    document.getElementById('perDari').value = '2026-01-01';
    document.getElementById('perSampai').value = '2026-12-31';
    renderPerPelangganReport();

    const perStBelum = document.getElementById('perStBelum').textContent;
    if (!perStBelum.includes('51.000')) throw new Error('kartu ringkasan "Belum Lunas" seharusnya 51.000 (81000-30000), got ' + perStBelum);

    const html = document.getElementById('perResultList').innerHTML;
    if (!html.includes('51.000')) throw new Error('BUG: baris rincian di bawah "Belum Lunas" seharusnya menampilkan sisa 51.000 (total-dp), bukan total penuh -- tidak sinkron dengan kartu ringkasan di atas: ' + html);
    if (html.includes('81.000')) throw new Error('baris rincian tidak boleh menampilkan total penuh (81.000) untuk transaksi yang sudah sebagian dibayar: ' + html);
  });

  await step('trxCashReceived() reflects actual cash received (dp), not the gross order total, for both lunas and belum-lunas transactions', () => {
    const lunasFull = { total:100000, dp:100000, status:'lunas' };
    const lunasOverpaid = { total:100000, dp:120000, status:'lunas' };
    const belumZero = { total:100000, dp:0, status:'belum' };
    const belumPartial = { total:100000, dp:30000, status:'belum' };
    if (trxCashReceived(lunasFull) !== 100000) throw new Error('lunas (exact) should be 100000, got ' + trxCashReceived(lunasFull));
    if (trxCashReceived(lunasOverpaid) !== 120000) throw new Error('lunas (overpaid) should be 120000, got ' + trxCashReceived(lunasOverpaid));
    if (trxCashReceived(belumZero) !== 0) throw new Error('belum with no DP should be 0, got ' + trxCashReceived(belumZero));
    if (trxCashReceived(belumPartial) !== 30000) throw new Error('belum with partial DP should be 30000, got ' + trxCashReceived(belumPartial));
  });

  await step('renderReport() "Sudah Lunas" includes DP already collected on still-unpaid transactions, so it reconciles with Total Omzet (Lunas + Belum Lunas = Omzet)', () => {
    outlets = []; currentOutletId = null; reportOutletFilter = '';
    subscriptions = []; allWorkUsage = [];
    transactions = [
      { id:'rk1', kode:'RK-1', nama:'Andi', hp:'', tanggal:'2026-08-05', estimasi:null, items:[], diskon:0, total:100000, dp:100000, status:'lunas', catatan:'', outletId:null },
      { id:'rk2', kode:'RK-2', nama:'Budi', hp:'', tanggal:'2026-08-06', estimasi:null, items:[], diskon:0, total:200000, dp:50000, status:'belum', catatan:'', outletId:null },
      { id:'rk3', kode:'RK-3', nama:'Citra', hp:'', tanggal:'2026-08-07', estimasi:null, items:[], diskon:0, total:80000, dp:0, status:'belum', catatan:'', outletId:null },
    ];
    document.getElementById('reportMonth').value = '2026-08';
    renderReport();
    const omzetTxt = document.getElementById('stOmzet').textContent;
    const lunasTxt = document.getElementById('stLunas').textContent;
    const belumTxt = document.getElementById('stBelum').textContent;
    // Omzet (gross) unchanged: 100000+200000+80000 = 380000.
    if (!omzetTxt.includes('380.000')) throw new Error('Total Omzet should stay gross (380.000): ' + omzetTxt);
    // Sudah Lunas must now include the 50.000 DP already collected on rk2 (still "belum"): 100000+50000 = 150000.
    if (!lunasTxt.includes('150.000')) throw new Error('Sudah Lunas should be 150.000 (100.000 lunas + 50.000 DP collected on an unpaid transaction), got: ' + lunasTxt);
    // Belum Lunas = outstanding receivable: (200000-50000) + (80000-0) = 230000.
    if (!belumTxt.includes('230.000')) throw new Error('Belum Lunas should be 230.000, got: ' + belumTxt);
    // Reconciliation identity: Lunas + Belum harus = Omzet (dasar akuntansi: omzet = kas diterima + piutang).
    const parseRp = (s) => parseInt(s.replace(/[^0-9]/g,''), 10);
    if (parseRp(lunasTxt) + parseRp(belumTxt) !== parseRp(omzetTxt)) {
      throw new Error(`Sudah Lunas + Belum Lunas must equal Total Omzet: ${lunasTxt} + ${belumTxt} != ${omzetTxt}`);
    }
  });

  await step('REGRESI KRITIS (audit 9-10 Okt 2026, Opsi A): renderReport() "Kas Masuk Bulan Ini" dihitung dari lunas_at (tanggal BENAR-BENAR dibayar), bukan tanggal nota -- nota Agustus yang baru lunas di September kehitung Kas Masuk SEPTEMBER (bukti bug "Laporan bulan ditutup berubah" tertutup), TANPA mengubah "Sudah Lunas" (tetap pakai tanggal nota seperti sebelumnya)', () => {
    outlets = []; currentOutletId = null; reportOutletFilter = '';
    subscriptions = []; allWorkUsage = [];
    transactions = [
      { id:'km1', kode:'KM-1', nama:'Eka', hp:'', tanggal:'2026-08-28', estimasi:null, items:[], diskon:0, total:50000, dp:50000, status:'lunas', lunasAt:'2026-09-03', catatan:'', outletId:null },
      { id:'km2', kode:'KM-2', nama:'Fani', hp:'', tanggal:'2026-08-15', estimasi:null, items:[], diskon:0, total:30000, dp:30000, status:'lunas', lunasAt:'2026-08-15', catatan:'', outletId:null },
    ];
    document.getElementById('reportMonth').value = '2026-08';
    renderReport();
    // "Sudah Lunas" Agustus TETAP pakai tanggal nota (perilaku lama tidak berubah) -- keduanya bertanggal Agustus & lunas: 50000+30000.
    if (document.getElementById('stLunas').textContent !== rupiah(80000)) throw new Error('Sudah Lunas Agustus (tanggal nota) harus tetap 80.000, tidak boleh berubah oleh fitur baru ini, got: ' + document.getElementById('stLunas').textContent);
    // "Kas Masuk Bulan Ini" Agustus cuma hitung km2 (lunas_at Agustus) -- km1 lunas_at-nya September, TIDAK ikut.
    if (document.getElementById('stKasMasuk').textContent !== rupiah(30000)) throw new Error('Kas Masuk Agustus harus cuma 30.000 (km1 baru lunas 3 September, belum ikut), got: ' + document.getElementById('stKasMasuk').textContent);

    document.getElementById('reportMonth').value = '2026-09';
    renderReport();
    // Kas Masuk September HARUS tangkap km1 (lunas_at September) walau tanggal notanya Agustus -- ini bukti langsung bug "Laporan Agustus yang sudah dicek berubah" sekarang tertutup: uangnya pindah ke bulan ia BENAR-BENAR diterima, bukan "menempel" di laporan bulan nota.
    if (document.getElementById('stKasMasuk').textContent !== rupiah(50000)) throw new Error('REGRESI KRITIS: Kas Masuk September harus tangkap pelunasan km1 (lunas 3 Sept) walau tanggal notanya Agustus, got: ' + document.getElementById('stKasMasuk').textContent);
    // Sudah Lunas September (tanggal nota) harus 0 -- tidak ada transaksi BERTANGGAL September di fixture, membuktikan 2 metrik ini sungguh independen.
    if (document.getElementById('stLunas').textContent !== rupiah(0)) throw new Error('Sudah Lunas September (tanggal nota) harus 0 karena tidak ada transaksi bertanggal September di fixture, got: ' + document.getElementById('stLunas').textContent);
  });

  await step('renderLabaRugi() computes Pemasukan from cash actually received, not gross omzet -- an unpaid transaction must NOT inflate "Untung"', () => {
    outlets = []; currentOutletId = null; reportOutletFilter = '';
    transactions = [
      { id:'lr1', kode:'LR-1', nama:'Dedi', hp:'', tanggal:'2026-08-10', estimasi:null, items:[], diskon:0, total:1000000, dp:0, status:'belum', catatan:'', outletId:null },
    ];
    expenses = [];
    document.getElementById('lrPeriodeType').value = 'bulanan';
    document.getElementById('lrBulan').value = '2026-08';
    renderLabaRugi();
    const pemasukan = document.getElementById('lrPemasukan').textContent;
    const labaRugi = document.getElementById('lrLabaRugi').textContent;
    if (!pemasukan.includes('Rp0')) throw new Error('Pemasukan must be Rp0 when the only transaction is fully unpaid (no cash received yet), got: ' + pemasukan);
    if (!labaRugi.startsWith(t('Rugi')) && !labaRugi.includes('Rp0')) throw new Error('with zero cash received and zero expenses, Laba Rugi must not show a profit from an unpaid order: ' + labaRugi);
  });

  await step('nextKode() uses the database sequence (next_transaction_kode RPC) when available, and falls back to the old array-length scheme only when it is not', async () => {
    const originalRpc = sb.rpc;
    sb.rpc = async (name) => name === 'next_transaction_kode' ? { data: 'LND-0042', error: null } : { data: null, error: { message: 'unknown rpc' } };
    const kode1 = await nextKode();
    if (kode1 !== 'LND-0042') throw new Error('expected nextKode() to use the RPC-provided value LND-0042, got ' + kode1);

    sb.rpc = async () => ({ data: null, error: { message: 'function next_transaction_kode() does not exist' } });
    transactions = [{ id:'x1' }, { id:'x2' }];
    const kode2 = await nextKode();
    if (kode2 !== 'LND-0003') throw new Error('expected nextKode() to fall back to LND-0003 (transactions.length+1) when the RPC is unavailable, got ' + kode2);

    sb.rpc = originalRpc;
  });

  // --- Peringkat Pemasukan Pelanggan: urut dari paling banyak bayar ---
  await step('renderPeringkatPelanggan() ranks customers by total paid, descending', () => {
    transactions = [
      { id:'r1', kode:'R-1', nama:'Kecil', hp:'', tanggal:'2026-08-02', estimasi:null, items:[], diskon:0, total:20000, dp:20000, status:'lunas', catatan:'' },
      { id:'r2', kode:'R-2', nama:'Besar', hp:'', tanggal:'2026-08-03', estimasi:null, items:[], diskon:0, total:500000, dp:500000, status:'lunas', catatan:'' },
      { id:'r3', kode:'R-3', nama:'Besar', hp:'', tanggal:'2026-08-15', estimasi:null, items:[], diskon:0, total:100000, dp:100000, status:'lunas', catatan:'' },
      { id:'r4', kode:'R-4', nama:'Sedang', hp:'', tanggal:'2026-08-20', estimasi:null, items:[], diskon:0, total:200000, dp:200000, status:'lunas', catatan:'' },
    ];
    document.getElementById('rankPeriodeType').value = 'bulanan';
    document.getElementById('rankBulan').value = '2026-08';
    renderPeringkatPelanggan();
    if (!peringkatPelangganCache) throw new Error('peringkatPelangganCache should be populated');
    const ranked = peringkatPelangganCache.ranked;
    if (ranked[0].nama !== 'Besar' || ranked[0].total !== 600000 || ranked[0].count !== 2) throw new Error('expected Besar first with 600.000 total across 2 trx, got ' + JSON.stringify(ranked[0]));
    if (ranked[1].nama !== 'Sedang' || ranked[2].nama !== 'Kecil') throw new Error('ranking order wrong: ' + JSON.stringify(ranked.map(r=>r.nama)));
    const html = document.getElementById('rankList').innerHTML;
    if (html.indexOf('Besar') > html.indexOf('Sedang') || html.indexOf('Sedang') > html.indexOf('Kecil')) throw new Error('rendered list not in descending order: ' + html);
  });

  await step('resetTransactionForm(): status pembayaran default "Belum Lunas" (bukan "Lunas") -- transaksi baru jarang langsung lunas saat nota dibuat', () => {
    document.getElementById('inStatus').value = 'lunas'; // ubah dulu biar bukan kebetulan nilainya sudah "belum"
    resetTransactionForm();
    if (document.getElementById('inStatus').value !== 'belum') throw new Error('resetTransactionForm() should default inStatus to "belum", not "lunas": got ' + document.getElementById('inStatus').value);
    draftItems = [];
  });

  await step('switchTab("baru"): setiap kali tab Transaksi dibuka, halaman otomatis scroll ke atas dan langsung fokus ke kolom nama pelanggan', () => {
    const scrollCalls = [];
    const originalScrollTo = window.scrollTo;
    window.scrollTo = (...args) => { scrollCalls.push(args); };
    try {
      switchTab('baru');
    } finally {
      window.scrollTo = originalScrollTo;
    }
    if (scrollCalls.length === 0) throw new Error('switchTab("baru") harus memanggil window.scrollTo() supaya halaman kembali ke atas');
    if (!document.activeElement || document.activeElement.id !== 'inNama') throw new Error('switchTab("baru") harus langsung fokus ke #inNama, got: ' + (document.activeElement && document.activeElement.id));
  });

  await step('Form Transaksi Baru: tombol Enter di keyboard memindahkan fokus ke kolom berikutnya tanpa perlu ketuk manual, dan Enter di kolom Harga langsung menambahkan layanannya', () => {
    const savedDraftItems = draftItems.slice();
    try {
      switchTab('baru');
      draftItems = [];
      renderDraftItems();
      const pressEnter = (id) => document.getElementById(id).dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));

      document.getElementById('inNama').value = 'Pelanggan Enter Test';
      document.getElementById('inNama').focus();
      pressEnter('inNama');
      if (!document.activeElement || document.activeElement.id !== 'inHP') throw new Error('Enter di #inNama harus pindah fokus ke #inHP, got: ' + (document.activeElement && document.activeElement.id));

      pressEnter('inHP');
      if (document.activeElement.id !== 'inTanggal') throw new Error('Enter di #inHP harus pindah fokus ke #inTanggal, got: ' + document.activeElement.id);

      pressEnter('inTanggal');
      if (document.activeElement.id !== 'inEstimasi') throw new Error('Enter di #inTanggal harus pindah fokus ke #inEstimasi, got: ' + document.activeElement.id);

      pressEnter('inEstimasi');
      if (document.activeElement.id !== 'itNama') throw new Error('Enter di #inEstimasi harus pindah fokus ke #itNama (kolom Layanan), got: ' + document.activeElement.id);

      document.getElementById('itNama').value = 'Cuci Setrika';
      pressEnter('itNama');
      if (document.activeElement.id !== 'itQty') throw new Error('Enter di #itNama harus pindah fokus ke #itQty, got: ' + document.activeElement.id);

      document.getElementById('itQty').value = '2';
      pressEnter('itQty');
      if (document.activeElement.id !== 'itSatuan') throw new Error('Enter di #itQty harus pindah fokus ke #itSatuan, got: ' + document.activeElement.id);

      pressEnter('itSatuan');
      if (document.activeElement.id !== 'itHarga') throw new Error('Enter di #itSatuan harus pindah fokus ke #itHarga, got: ' + document.activeElement.id);

      document.getElementById('itHarga').value = '15000';
      pressEnter('itHarga');
      if (draftItems.length !== 1 || draftItems[0].nama !== 'Cuci Setrika' || draftItems[0].qty !== 2 || draftItems[0].harga !== 15000 || draftItems[0].subtotal !== 30000) {
        throw new Error('Enter di #itHarga harus langsung menambahkan layanan (addItem()), got draftItems=' + JSON.stringify(draftItems));
      }
      if (document.activeElement.id !== 'itNama') throw new Error('Setelah Enter di #itHarga, fokus harus balik ke #itNama supaya bisa lanjut input layanan berikutnya, got: ' + document.activeElement.id);

      document.getElementById('inDiskon').focus();
      pressEnter('inDiskon');
      if (document.activeElement.id !== 'inDP') throw new Error('Enter di #inDiskon harus pindah fokus ke #inDP, got: ' + document.activeElement.id);

      pressEnter('inDP');
      if (document.activeElement.id !== 'inStatus') throw new Error('Enter di #inDP harus pindah fokus ke #inStatus, got: ' + document.activeElement.id);

      pressEnter('inStatus');
      if (document.activeElement.id !== 'inCatatan') throw new Error('Enter di #inStatus harus pindah fokus ke #inCatatan, got: ' + document.activeElement.id);
    } finally {
      draftItems = savedDraftItems;
      renderDraftItems();
    }
  });

  await step('Form Transaksi Baru: Home/End pindah fokus kanan-kiri dalam satu baris, PageUp/PageDown pindah atas-bawah antar baris (termasuk clamp kolom kalau baris tujuan lebih pendek)', () => {
    switchTab('baru');
    const press = (id, key) => document.getElementById(id).dispatchEvent(new KeyboardEvent('keydown', { key }));
    const activeId = () => document.activeElement && document.activeElement.id;

    // Home/End dalam baris 2 kolom (Tanggal <-> Estimasi)
    document.getElementById('inTanggal').focus();
    press('inTanggal', 'End');
    if (activeId() !== 'inEstimasi') throw new Error('End di #inTanggal harus pindah ke #inEstimasi, got: ' + activeId());
    press('inEstimasi', 'End');
    if (activeId() !== 'inEstimasi') throw new Error('End di kolom TERAKHIR (#inEstimasi) tidak boleh pindah ke mana pun, got: ' + activeId());
    press('inEstimasi', 'Home');
    if (activeId() !== 'inTanggal') throw new Error('Home di #inEstimasi harus pindah balik ke #inTanggal, got: ' + activeId());
    press('inTanggal', 'Home');
    if (activeId() !== 'inTanggal') throw new Error('Home di kolom PERTAMA (#inTanggal) tidak boleh pindah ke mana pun, got: ' + activeId());

    // Home/End dalam baris 4 kolom (Layanan/Qty/Satuan/Harga)
    document.getElementById('itNama').focus();
    press('itNama', 'End');
    if (activeId() !== 'itQty') throw new Error('End di #itNama harus ke #itQty, got: ' + activeId());
    press('itQty', 'End');
    if (activeId() !== 'itSatuan') throw new Error('End di #itQty harus ke #itSatuan, got: ' + activeId());
    press('itSatuan', 'End');
    if (activeId() !== 'itHarga') throw new Error('End di #itSatuan harus ke #itHarga, got: ' + activeId());
    press('itHarga', 'End');
    if (activeId() !== 'itHarga') throw new Error('End di kolom TERAKHIR (#itHarga) tidak boleh pindah, got: ' + activeId());

    // PageDown dari #itHarga (kolom index 3) ke baris Diskon/DP (cuma 2 kolom) -- harus di-clamp ke kolom terakhir (#inDP), bukan error/kolom hantu
    press('itHarga', 'PageDown');
    if (activeId() !== 'inDP') throw new Error('PageDown dari #itHarga (kolom index 3) ke baris 2-kolom harus di-clamp ke #inDP, got: ' + activeId());
    // PageUp baliknya memakai index kolom #inDP SENDIRI di barisnya (index 1,
    // bukan "mengingat" index 3 dari #itHarga tempat asal PageDown tadi) --
    // index 1 di baris Layanan (4 kolom) jatuh di #itQty. Ini perilaku grid
    // yang disengaja (index kolom tidak "diingat" lintas baris berbeda
    // panjang), bukan harus balik ke kolom yang sama persis dengan asalnya.
    press('inDP', 'PageUp');
    if (activeId() !== 'itQty') throw new Error('PageUp dari #inDP (kolom index 1) harus jatuh ke kolom index 1 baris Layanan (#itQty), got: ' + activeId());

    // PageUp/PageDown menyusuri SEMUA baris dari paling atas ke paling bawah
    const order = ['inNama','inHP','inTanggal','itNama','inDiskon','inStatus','inCatatan'];
    document.getElementById(order[0]).focus();
    for (let i = 1; i < order.length; i++) {
      press(order[i-1], 'PageDown');
      if (activeId() !== order[i]) throw new Error(`PageDown dari #${order[i-1]} harus ke #${order[i]}, got: ` + activeId());
    }
    press('inCatatan', 'PageDown');
    if (activeId() !== 'inCatatan') throw new Error('PageDown di baris PALING BAWAH (#inCatatan) tidak boleh pindah, got: ' + activeId());
    for (let i = order.length - 1; i > 0; i--) {
      press(order[i], 'PageUp');
      if (activeId() !== order[i-1]) throw new Error(`PageUp dari #${order[i]} harus ke #${order[i-1]}, got: ` + activeId());
    }
    press('inNama', 'PageUp');
    if (activeId() !== 'inNama') throw new Error('PageUp di baris PALING ATAS (#inNama) tidak boleh pindah, got: ' + activeId());
  });

  await step('attachSuggestKeyNav(): ArrowUp/ArrowDown menyorot item dropdown saran, Enter memilih yang disorot (tanpa nyasar pindah kolom lewat focusOnEnter), Escape menutup -- diuji di #itNama (konflik Enter dgn focusOnEnter) dan #expKategori (pola index, file berbeda) untuk pastikan generik', async () => {
    switchTab('baru');
    const savedCatalog = serviceCatalog.slice();
    const press = (id, key) => document.getElementById(id).dispatchEvent(new KeyboardEvent('keydown', { key }));
    try {
      serviceCatalog = [
        { id:'svc-a', nama:'Cuci Reguler', type:'reguler', satuan:'kg', harga:7000 },
        { id:'svc-b', nama:'Cuci Ekspres', type:'reguler', satuan:'kg', harga:12000 },
        { id:'svc-c', nama:'Setrika Saja', type:'reguler', satuan:'pcs', harga:3000 },
      ];
      document.getElementById('itNama').value = '';
      document.getElementById('itNama').focus(); // onfocus="showLayananSuggest()" harus mengisi box dengan 3 item di atas
      const box = document.getElementById('layananSuggestBox');
      if (!box.classList.contains('show')) throw new Error('focus #itNama (kosong) harus menampilkan box saran berisi semua layanan non-paket');
      let items = () => Array.from(box.querySelectorAll('.suggest-item'));
      if (items().length !== 3) throw new Error('expected 3 item saran, got ' + items().length);

      // Enter TANPA menyorot dulu (curIdx<0) -- harus tetap jalan seperti biasa (pindah ke #itQty lewat focusOnEnter), BUKAN diam-diam memilih item pertama
      press('itNama', 'Enter');
      if (document.getElementById('itNama').value !== '') throw new Error('Enter tanpa menyorot saran tidak boleh mengisi #itNama dengan saran apa pun');
      if (document.activeElement.id !== 'itQty') throw new Error('Enter tanpa menyorot saran harus tetap pindah fokus ke #itQty (perilaku focusOnEnter lama), got: ' + document.activeElement.id);

      // Fokus ulang #itNama, sorot item ke-2 (Cuci Ekspres) lewat ArrowDown x2, lalu ArrowUp balik ke item ke-1
      document.getElementById('itNama').focus();
      press('itNama', 'ArrowDown');
      if (!items()[0].classList.contains('hover')) throw new Error('ArrowDown pertama harus menyorot item ke-1');
      press('itNama', 'ArrowDown');
      if (!items()[1].classList.contains('hover')) throw new Error('ArrowDown kedua harus menyorot item ke-2 (Cuci Ekspres)');
      press('itNama', 'ArrowUp');
      if (!items()[0].classList.contains('hover')) throw new Error('ArrowUp harus balik menyorot item ke-1');
      press('itNama', 'ArrowUp'); // dari item ke-1 (index 0), ArrowUp harus wrap ke item TERAKHIR (index 2)
      if (!items()[2].classList.contains('hover')) throw new Error('ArrowUp di item PERTAMA harus wrap ke item TERAKHIR (Setrika Saja)');
      press('itNama', 'Escape');
      if (box.classList.contains('show')) throw new Error('Escape harus menutup box saran');

      // #itNama sudah fokus dari sebelumnya (Escape tidak memindahkan fokus) -- panggil langsung
      // showLayananSuggest() buat isi ulang box (.focus() TIDAK memicu event 'focus' baru kalau
      // elemennya sudah fokus), lalu sorot item ke-2 (Cuci Ekspres), Enter harus memilihnya DAN
      // fokus tetap di #itNama (TIDAK nyasar pindah ke #itQty)
      showLayananSuggest();
      press('itNama', 'ArrowDown');
      press('itNama', 'ArrowDown');
      press('itNama', 'Enter');
      if (document.getElementById('itNama').value !== 'Cuci Ekspres') throw new Error('Enter saat item ke-2 disorot harus memilih "Cuci Ekspres", got: ' + document.getElementById('itNama').value);
      if (document.getElementById('itHarga').value !== '12000') throw new Error('selectLayananSuggest() harus ikut mengisi #itHarga, got: ' + document.getElementById('itHarga').value);
      if (box.classList.contains('show')) throw new Error('box saran harus tertutup lagi setelah Enter memilih item');
      if (document.activeElement.id !== 'itNama') throw new Error('Enter yang memilih saran TIDAK BOLEH ikut memindahkan fokus ke #itQty (stopImmediatePropagation harus mencegah focusOnEnter lama ikut jalan), got: ' + document.activeElement.id);
    } finally {
      serviceCatalog = savedCatalog;
      document.getElementById('itNama').value = '';
      document.getElementById('itHarga').value = '';
    }

    // Widget berbeda (pola index, file js/14-pengeluaran.js) -- buktikan fungsi generiknya
    // benar-benar dipakai ulang, bukan cuma kebetulan cocok di satu tempat.
    switchTab('pengeluaran');
    document.getElementById('expKategori').value = '';
    document.getElementById('expKategori').focus();
    const kategoriBox = document.getElementById('expKategoriSuggestBox');
    if (!kategoriBox.classList.contains('show')) throw new Error('focus #expKategori (kosong) harus menampilkan box saran kategori default');
    press('expKategori', 'ArrowDown');
    press('expKategori', 'Enter');
    if (document.getElementById('expKategori').value !== DEFAULT_EXPENSE_CATEGORIES[0]) throw new Error('Enter setelah ArrowDown pertama di #expKategori harus memilih kategori pertama ("' + DEFAULT_EXPENSE_CATEGORIES[0] + '"), got: ' + document.getElementById('expKategori').value);
    if (kategoriBox.classList.contains('show')) throw new Error('box saran kategori harus tertutup lagi setelah Enter memilih');
    document.getElementById('expKategori').value = '';
  });

  // --- Multi-Outlet (opt-in): tanpa outlet, app harus jalan persis seperti sebelumnya ---
  await step('Multi-outlet is fully opt-in: with zero outlets, submitTransaction() sends no outlet_id and visibleTransactions()/visibleSubscriptions()/visibleExpenses() return everything unfiltered', async () => {
    outlets = []; currentOutletId = null;
    transactions = []; subscriptions = [tempoSub, bulananSub]; expenses = [];
    let capturedInsertPayload = null;
    const originalFrom = sb.from;
    sb.from = (table) => {
      const q = originalFrom(table);
      if (table === 'transactions') {
        const origInsert = q.insert.bind(q);
        q.insert = (row) => { capturedInsertPayload = row; return origInsert(row); };
      }
      return q;
    };
    document.getElementById('inNama').value = 'Uji Tanpa Outlet';
    document.getElementById('inHP').value = '';
    draftItems = [{ nama:'Cuci', qty:1, satuan:'kg', harga:5000, subtotal:5000 }];
    document.getElementById('inDiskon').value = '0';
    document.getElementById('inDP').value = '0';
    document.getElementById('inStatus').value = 'belum';
    // Tanggal dipatok manual (bukan ikut todayISO()) supaya test Laporan bulan Agustus
    // di bawah tidak tergantung jam sistem asli saat suite ini dijalankan.
    document.getElementById('inTanggal').value = '2026-08-18';
    await submitTransaction();
    document.getElementById('inTanggal').value = '';
    sb.from = originalFrom;
    if (!capturedInsertPayload) throw new Error('expected submitTransaction() to insert a transaction row');
    if ('outlet_id' in capturedInsertPayload) throw new Error('outlet_id key should be entirely absent from the insert payload when no outlets exist (avoids breaking un-migrated databases): ' + JSON.stringify(capturedInsertPayload));
    if (visibleTransactions().length !== transactions.length) throw new Error('visibleTransactions() should return everything when outlets.length===0');
    if (visibleSubscriptions().length !== subscriptions.length) throw new Error('visibleSubscriptions() should return everything when outlets.length===0');
    if (visibleExpenses().length !== expenses.length) throw new Error('visibleExpenses() should return everything when outlets.length===0');
    const wrap = document.getElementById('outletSwitcherWrap');
    if (wrap.style.display !== 'none') throw new Error('outlet switcher badge should stay hidden when there are no outlets');
  });

  await step('addOutlet() creates an outlet via Supabase, auto-selects it as currentOutletId, and shows it in the manager list', async () => {
    outlets = []; currentOutletId = null;
    document.getElementById('outletNama').value = 'Cabang Fatmawati';
    document.getElementById('outletAlamat').value = 'Jl. Fatmawati No. 5';
    document.getElementById('outletTelp').value = '0812111';
    await addOutlet();
    if (outlets.length !== 1 || outlets[0].nama !== 'Cabang Fatmawati') throw new Error('expected outlet to be added: ' + JSON.stringify(outlets));
    if (!currentOutletId || currentOutletId !== String(outlets[0].id)) throw new Error('the first outlet created should be auto-selected as currentOutletId');
    if (document.getElementById('outletNama').value !== '') throw new Error('form fields should reset after adding');
    const listHtml = document.getElementById('outletManagerList').innerHTML;
    if (!listHtml.includes('Cabang Fatmawati') || !listHtml.includes('Jl. Fatmawati No. 5')) throw new Error('outlet manager list missing the new outlet: ' + listHtml);
    if (document.getElementById('outletSwitcherWrap').style.display === 'none') throw new Error('outlet switcher badge should appear once an outlet exists');

    document.getElementById('outletNama').value = 'Cabang Kemang';
    await addOutlet();
    if (outlets.length !== 2) throw new Error('expected 2 outlets after adding a second one');
  });

  await step('submitTransaction()/createSubscription()/submitExpense() tag the new row with the current outlet_id when one is active', async () => {
    const outletA = outlets[0].id, outletB = outlets[1].id;
    switchOutlet(outletA);

    document.getElementById('inNama').value = 'Pelanggan Outlet A';
    document.getElementById('inHP').value = '';
    draftItems = [{ nama:'Cuci', qty:1, satuan:'kg', harga:7000, subtotal:7000 }];
    document.getElementById('inDiskon').value = '0'; document.getElementById('inDP').value = '0'; document.getElementById('inStatus').value = 'belum';
    // Sama seperti "Uji Tanpa Outlet" di atas: tanggal dipatok manual, bukan todayISO(),
    // supaya test Laporan bulan Agustus di bawah tidak tergantung jam sistem asli.
    document.getElementById('inTanggal').value = '2026-08-19';
    await submitTransaction();
    document.getElementById('inTanggal').value = '';
    const trxA = transactions.find(t=>t.nama==='Pelanggan Outlet A');
    if (!trxA || trxA.outletId !== String(outletA)) throw new Error('new transaction should be tagged with the active outlet: ' + JSON.stringify(trxA));

    // createSubscription() re-fetches via loadSubscriptionsFromDB() after inserting, which in this
    // test harness has no stateful backing store for the "subscriptions" table (it's not one of the
    // fake*Query() mocks — every other Papan/Tempo test drives `subscriptions` directly instead) — so
    // capture the actual insert payload here rather than relying on that round-trip.
    let capturedSubsInsert = null;
    const originalFrom2 = sb.from;
    sb.from = (table) => {
      const q = originalFrom2(table);
      if (table === 'subscriptions') {
        const origInsert = q.insert.bind(q);
        q.insert = (row) => { capturedSubsInsert = row; return origInsert(row); };
      }
      return q;
    };
    document.getElementById('subsNama').value = 'Sub Outlet A';
    document.getElementById('subsHP').value = '';
    document.getElementById('subsTanggalMulai').value = '2026-08-01';
    document.getElementById('subsTipe').value = 'tempo';
    editingSubscriptionId = null;
    await createSubscription();
    sb.from = originalFrom2;
    if (!capturedSubsInsert || capturedSubsInsert.nama !== 'Sub Outlet A') throw new Error('expected createSubscription() to insert a new tempo subscription: ' + JSON.stringify(capturedSubsInsert));
    if (capturedSubsInsert.outlet_id !== String(outletA)) throw new Error('new subscription should be tagged with the active outlet: ' + JSON.stringify(capturedSubsInsert));
    // loadSubscriptionsFromDB() dipanggil createSubscription() lalu menimpa `subscriptions` jadi kosong
    // (backing store fake-nya statis) — pulihkan manual supaya test berikutnya masih bisa memakainya.
    const subA = { id:'sub-outlet-a', nama:'Sub Outlet A', hp:'', paketNama:'Tempo (Bayar Nanti)', hargaPaket:0, hargaLebihKg:0, kuotaKg:0, tanggalMulai:'2026-08-01', tanggalSelesai:'2026-08-01', status:'aktif', statusBayar:'belum', dp:0, lunasAt:null, transactionId:null, terpakai:0, outletId: String(outletA) };
    subscriptions = [subA];

    switchOutlet(outletB);
    document.getElementById('expTanggal').value = '2026-08-10';
    document.getElementById('expNama').value = 'Listrik Outlet B';
    document.getElementById('expQty').value = '1';
    document.getElementById('expHarga').value = '150000';
    document.getElementById('expKategori').value = 'Listrik';
    await submitExpense();
    const expB = expenses.find(e=>e.nama==='Listrik Outlet B');
    if (!expB || expB.outletId !== String(outletB)) throw new Error('new expense should be tagged with the active outlet: ' + JSON.stringify(expB));
  });

  await step('renderHistory()/renderExpenseList() filter to the currently active outlet, and switchOutlet() persists the choice to localStorage', async () => {
    const outletA = outlets[0].id, outletB = outlets[1].id;
    switchOutlet(outletA);
    if (localStorage.getItem('nk_lastOutletId') !== String(outletA)) throw new Error('switchOutlet() should persist the choice to localStorage');
    renderHistory();
    let html = document.getElementById('historyList').innerHTML;
    if (!html.includes('Pelanggan Outlet A')) throw new Error('Riwayat at Outlet A should show its own transaction: ' + html);
    if (html.includes('Pelanggan Outlet B') || html.includes('Uji Tanpa Outlet')) throw new Error('Riwayat at Outlet A should NOT show another outlet\'s transaction: ' + html);

    switchOutlet(outletB);
    if (localStorage.getItem('nk_lastOutletId') !== String(outletB)) throw new Error('switching again should update the persisted outlet');
    renderExpenseList();
    document.getElementById('expBulan').value = '2026-08';
    document.getElementById('expPeriodeType').value = 'bulanan';
    renderExpenseList();
    html = document.getElementById('expenseList').innerHTML;
    if (!html.includes('Listrik Outlet B')) throw new Error('Pengeluaran at Outlet B should show its own expense: ' + html);
  });

  await step('Riwayat: filter Status (Lunas/Belum Lunas) dan Periode (Dari/Sampai Tanggal) menyaring daftar transaksi, dan tombol "Bersihkan Filter" cuma tampil saat ada filter aktif', () => {
    const savedTransactions = transactions;
    const savedOutlets = outlets;
    const savedOutletId = currentOutletId;
    outlets = []; currentOutletId = null;
    transactions = [
      { id:'f1', kode:'F1', nama:'Filter Lunas Awal', hp:'', tanggal:'2026-08-01', estimasi:null, items:[], diskon:0, total:10000, dp:10000, status:'lunas', catatan:'' },
      { id:'f2', kode:'F2', nama:'Filter Belum Tengah', hp:'', tanggal:'2026-08-15', estimasi:null, items:[], diskon:0, total:20000, dp:0, status:'belum', catatan:'' },
      { id:'f3', kode:'F3', nama:'Filter Lunas Akhir', hp:'', tanggal:'2026-08-28', estimasi:null, items:[], diskon:0, total:30000, dp:30000, status:'lunas', catatan:'' },
    ];
    try {
      document.getElementById('searchInput').value = '';
      document.getElementById('historyStatusFilter').value = '';
      document.getElementById('historyDariFilter').value = '';
      document.getElementById('historySampaiFilter').value = '';
      renderHistory();
      if (document.getElementById('historyResetFilterBtn').style.display !== 'none') throw new Error('tombol Bersihkan Filter tidak boleh tampil kalau belum ada filter aktif');
      let html = document.getElementById('historyList').innerHTML;
      if (!html.includes('Filter Lunas Awal') || !html.includes('Filter Belum Tengah') || !html.includes('Filter Lunas Akhir')) throw new Error('tanpa filter, ketiga transaksi harus tampil: ' + html);

      document.getElementById('historyStatusFilter').value = 'lunas';
      renderHistory();
      if (document.getElementById('historyResetFilterBtn').style.display === 'none') throw new Error('tombol Bersihkan Filter harus tampil begitu status difilter');
      html = document.getElementById('historyList').innerHTML;
      if (html.includes('Filter Belum Tengah')) throw new Error('filter status Lunas tidak boleh ikut menampilkan transaksi Belum Lunas: ' + html);
      if (!html.includes('Filter Lunas Awal') || !html.includes('Filter Lunas Akhir')) throw new Error('filter status Lunas harus tetap menampilkan kedua transaksi Lunas: ' + html);

      document.getElementById('historyStatusFilter').value = '';
      document.getElementById('historyDariFilter').value = '2026-08-10';
      document.getElementById('historySampaiFilter').value = '2026-08-20';
      renderHistory();
      html = document.getElementById('historyList').innerHTML;
      if (!html.includes('Filter Belum Tengah')) throw new Error('filter periode 10-20 Agu harus menampilkan transaksi tanggal 15 Agu: ' + html);
      if (html.includes('Filter Lunas Awal') || html.includes('Filter Lunas Akhir')) throw new Error('filter periode 10-20 Agu tidak boleh menampilkan transaksi di luar rentang itu: ' + html);

      resetHistoryFilter();
      if (document.getElementById('historyStatusFilter').value !== '' || document.getElementById('historyDariFilter').value !== '' || document.getElementById('historySampaiFilter').value !== '') throw new Error('resetHistoryFilter() harus mengosongkan semua field filter');
      if (document.getElementById('historyResetFilterBtn').style.display !== 'none') throw new Error('tombol Bersihkan Filter harus sembunyi lagi setelah di-reset');
      html = document.getElementById('historyList').innerHTML;
      if (!html.includes('Filter Lunas Awal') || !html.includes('Filter Belum Tengah') || !html.includes('Filter Lunas Akhir')) throw new Error('setelah reset, ketiga transaksi harus tampil lagi: ' + html);
    } finally {
      transactions = savedTransactions;
      outlets = savedOutlets;
      currentOutletId = savedOutletId;
      document.getElementById('historyStatusFilter').value = '';
      document.getElementById('historyDariFilter').value = '';
      document.getElementById('historySampaiFilter').value = '';
    }
  });

  // Regression: user melaporkan (screenshot) transaksi tanggal 26 Sep muncul DI ANTARA
  // dua transaksi tanggal 22 Sep di Riwayat -- sebabnya renderHistory() cuma pakai
  // .reverse() (urutan input dibalik), bukan diurutkan berdasarkan field tanggal-nya
  // sendiri. Backdated entry (tanggal lebih lama tapi diinput belakangan, mis. lewat
  // "Rekap Transaksi Pelanggan" atau edit tanggal manual) akan salah urut kalau cuma
  // dibalik urutan inputnya. Fix: urutkan berdasarkan tanggal descending (terbaru
  // dulu), dan pencarian (searchInput) memakai list yang sama jadi ikut terurut juga.
  await step('renderHistory(): urutan berdasarkan TANGGAL transaksi (terbaru dulu), bukan urutan input -- regresi bug nyata dilaporkan lewat screenshot', () => {
    const savedTransactions = transactions;
    const savedOutlets = outlets;
    const savedOutletId = currentOutletId;
    outlets = []; currentOutletId = null;
    // Sengaja diinput TIDAK berurutan tanggalnya (mis3 "26 Sep" diinput di antara dua
    // entri "22 Sep" -- lebih baru tanggalnya, tapi bukan yang paling baru diinput).
    transactions = [
      { id:'ord-1', kode:'LND-0144', nama:'Amat', hp:'', tanggal:'2026-09-22', estimasi:null, items:[], diskon:0, total:10600, dp:0, status:'belum', catatan:'' },
      { id:'ord-2', kode:'LND-0145', nama:'Najwa', hp:'', tanggal:'2026-09-26', estimasi:null, items:[], diskon:0, total:500000, dp:500000, status:'lunas', catatan:'' },
      { id:'ord-3', kode:'LND-0146', nama:'Pak Rudi', hp:'', tanggal:'2026-09-22', estimasi:null, items:[], diskon:0, total:38000, dp:38000, status:'lunas', catatan:'' },
    ];
    try {
      document.getElementById('searchInput').value = '';
      document.getElementById('historyStatusFilter').value = '';
      document.getElementById('historyDariFilter').value = '';
      document.getElementById('historySampaiFilter').value = '';
      renderHistory();
      const html = document.getElementById('historyList').innerHTML;
      const idxNajwa = html.indexOf('Najwa'), idxAmat = html.indexOf('Amat'), idxRudi = html.indexOf('Pak Rudi');
      if (idxNajwa === -1 || idxAmat === -1 || idxRudi === -1) throw new Error('ketiga transaksi harus tetap tampil: ' + html);
      if (idxNajwa > idxAmat || idxNajwa > idxRudi) throw new Error('REGRESI: Najwa (26 Sep, tanggal PALING BARU) harus tampil PALING ATAS, bukan di tengah/bawah: ' + html);

      // Pencarian (searchInput) memakai list yang sama -- harus ikut terurut tanggal juga.
      document.getElementById('searchInput').value = 'a'; // cocok ke "Amat", "Najwa", dan "Pak Rudi" (mengandung huruf 'a')
      renderHistory();
      const html2 = document.getElementById('historyList').innerHTML;
      const idxNajwa2 = html2.indexOf('Najwa'), idxAmat2 = html2.indexOf('Amat'), idxRudi2 = html2.indexOf('Pak Rudi');
      if (idxNajwa2 === -1 || idxAmat2 === -1 || idxRudi2 === -1) throw new Error('hasil pencarian "a" harus tetap menampilkan ketiganya: ' + html2);
      if (idxNajwa2 > idxAmat2 || idxNajwa2 > idxRudi2) throw new Error('REGRESI: hasil pencarian juga harus terurut tanggal terbaru dulu (Najwa di atas): ' + html2);
    } finally {
      transactions = savedTransactions;
      outlets = savedOutlets;
      currentOutletId = savedOutletId;
      document.getElementById('searchInput').value = '';
    }
  });

  await step('buildAllWorkItemsRaw()/Daftar Tugas only includes cucian belonging to the active outlet, for both direct transactions and Paket/Tempo customers linked via subscriptions', async () => {
    const outletA = outlets[0].id, outletB = outlets[1].id;
    const subA = subscriptions.find(s=>s.nama==='Sub Outlet A');
    subA.outletId = String(outletA);
    allWorkUsage = [
      { id:'au-outlet-a', subscriptionId: subA.id, tanggal:'2026-08-20', estimasi:null, type:'layanan_tambahan', layananNama:'Cuci Kilat', qty:1, satuan:'kg', harga:9000, subtotal:9000, workStatus:'belum' },
    ];
    switchOutlet(outletA);
    let items = buildAllWorkItemsRaw();
    if (!items.some(it=>it.nama==='Pelanggan Outlet A')) throw new Error('Daftar Tugas at Outlet A should include its own transaction');
    if (!items.some(it=>it.nama==='Sub Outlet A')) throw new Error('Daftar Tugas at Outlet A should include the linked Tempo customer\'s kerjaan');
    if (items.some(it=>it.nama==='Pelanggan Outlet B')) throw new Error('Daftar Tugas at Outlet A should NOT include Outlet B\'s transaction');

    switchOutlet(outletB);
    items = buildAllWorkItemsRaw();
    if (items.some(it=>it.nama==='Sub Outlet A')) throw new Error('Daftar Tugas at Outlet B should NOT include Outlet A\'s Tempo customer kerjaan');
    if (items.some(it=>it.nama==='Pelanggan Outlet A')) throw new Error('Daftar Tugas at Outlet B should NOT include Outlet A\'s regular transaction either');
  });

  await step('Laporan outlet filter (reportOutletFilter) is independent from the operational outlet switcher, defaults to "Semua Outlet", and can be narrowed to one outlet', async () => {
    const outletA = outlets[0].id, outletB = outlets[1].id;
    switchOutlet(outletA); // konteks operasional aktif di A...
    populateReportOutletFilter();
    if (document.getElementById('reportOutletFilterSelect').value !== '') throw new Error('report filter should default to "" (Semua Outlet) regardless of the active operational outlet');
    if (document.getElementById('reportOutletFilterWrap').style.display === 'none') throw new Error('report outlet filter should be visible once outlets exist');
    document.getElementById('reportMonth').value = '2026-08';
    renderReport();
    let html = document.getElementById('reportList').innerHTML;
    // "Uji Tanpa Outlet" (outletId null) + "Pelanggan Outlet A" (outletId outletA) harus dua-duanya
    // muncul di "Semua Outlet", membuktikan Laporan menggabungkan lintas outlet (dan yang tanpa outlet).
    if (!html.includes('Uji Tanpa Outlet') || !html.includes('Pelanggan Outlet A')) throw new Error('...tapi Laporan "Semua Outlet" tetap harus menggabungkan transaksi semua outlet (termasuk yang belum punya outlet): ' + html);

    document.getElementById('reportOutletFilterSelect').value = String(outletA);
    onReportOutletFilterChange();
    html = document.getElementById('reportList').innerHTML;
    if (html.includes('Uji Tanpa Outlet')) throw new Error('Laporan yang dipersempit ke Outlet A tidak boleh menampilkan transaksi yang tidak terkait outlet manapun: ' + html);
    if (!html.includes('Pelanggan Outlet A')) throw new Error('Laporan yang dipersempit ke Outlet A harus tetap menampilkan transaksi Outlet A: ' + html);
    document.getElementById('reportOutletFilterSelect').value = '';
    onReportOutletFilterChange();
  });

  await step('downloadReportPDF(): REGRESI bocor outlet -- harus ikut reportOutletFilter (visibleReportTransactions()) seperti tampilan Laporan di layar, bukan daftar transactions[] mentah semua outlet', async () => {
    const outletA = outlets[0].id;
    const originalJspdf = window.jspdf;
    const calls = { texts: [] };
    class FakeJsPDF {
      constructor(){}
      setFont(){} setFontSize(){} setLineWidth(){} line(){} addPage(){}
      text(str){ calls.texts.push(String(str)); }
      output(){ return new Blob(['%PDF-fake'], { type: 'application/pdf' }); }
      save(){}
    }
    window.jspdf = { jsPDF: FakeJsPDF };
    try {
      document.getElementById('reportMonth').value = '2026-08';
      document.getElementById('reportOutletFilterSelect').value = String(outletA);
      onReportOutletFilterChange();

      downloadReportPDF();

      const joined = calls.texts.join(' | ');
      if (joined.includes('Uji Tanpa Outlet')) throw new Error('REGRESI KEBOCORAN DATA: PDF Laporan yang dipersempit ke Outlet A tidak boleh ikut mencetak transaksi yang tidak terkait outlet manapun: ' + joined);
      if (!joined.includes('Pelanggan Outlet A')) throw new Error('PDF Laporan Outlet A harus tetap mencetak transaksi Outlet A sendiri: ' + joined);
    } finally {
      if (originalJspdf === undefined) delete window.jspdf; else window.jspdf = originalJspdf;
      document.getElementById('reportOutletFilterSelect').value = '';
      onReportOutletFilterChange();
    }
  });

  await step('notaHeaderInfo()/nota builders (WA text, PDF lines, receipt HTML) use the outlet\'s own alamat/telp when the transaction has one, and fall back to the global toko settings otherwise', async () => {
    const outletA = outlets[0].id, outletB = outlets[1].id;
    // outletA (Cabang Fatmawati) punya alamat/telp sendiri; outletB (Cabang Kemang) tidak.
    const hdrA = notaHeaderInfo(outletA);
    if (hdrA.nama !== 'Laundry Uji') throw new Error('notaHeaderInfo() nama should always come from global shopName: ' + JSON.stringify(hdrA));
    if (hdrA.subtitle !== 'Cabang Fatmawati') throw new Error('notaHeaderInfo() subtitle should be the outlet\'s own nama: ' + JSON.stringify(hdrA));
    if (hdrA.alamat !== 'Jl. Fatmawati No. 5') throw new Error('notaHeaderInfo() should use the outlet\'s own alamat: ' + JSON.stringify(hdrA));
    if (hdrA.telp !== '0812111') throw new Error('notaHeaderInfo() should use the outlet\'s own telp: ' + JSON.stringify(hdrA));

    const hdrB = notaHeaderInfo(outletB);
    if (hdrB.subtitle !== 'Cabang Kemang') throw new Error('notaHeaderInfo() subtitle should still be the outlet\'s nama even without its own alamat/telp: ' + JSON.stringify(hdrB));
    if (hdrB.alamat !== settings.address || hdrB.telp !== settings.phone) throw new Error('notaHeaderInfo() should fall back to global settings.address/phone when the outlet has none of its own: ' + JSON.stringify(hdrB));

    const hdrNone = notaHeaderInfo(null);
    if (hdrNone.subtitle !== '') throw new Error('notaHeaderInfo(null) should have no outlet subtitle: ' + JSON.stringify(hdrNone));
    if (hdrNone.alamat !== settings.address || hdrNone.telp !== settings.phone) throw new Error('notaHeaderInfo(null) should use global settings.address/phone: ' + JSON.stringify(hdrNone));

    const trxA = transactions.find(t=>t.nama==='Pelanggan Outlet A');
    if (!trxA) throw new Error('expected the earlier "Pelanggan Outlet A" transaction (tagged with outletA) to still exist');
    const pdfLines = buildReceiptPDFLines(trxA).map(l=>l.t).join(' | ');
    if (!pdfLines.includes('Cabang Fatmawati') || !pdfLines.includes('Jl. Fatmawati No. 5') || !pdfLines.includes('0812111')) throw new Error('buildReceiptPDFLines() should include the outlet\'s subtitle/alamat/telp: ' + pdfLines);
    const waText = receiptTextForWA(trxA);
    if (!waText.includes('Cabang Fatmawati') || !waText.includes('Jl. Fatmawati No. 5') || !waText.includes('0812111')) throw new Error('receiptTextForWA() should include the outlet\'s subtitle/alamat/telp: ' + waText);
    const html = buildReceiptHTML(trxA);
    if (!html.includes('Cabang Fatmawati') || !html.includes('Jl. Fatmawati No. 5') || !html.includes('0812111')) throw new Error('buildReceiptHTML() should include the outlet\'s subtitle/alamat/telp: ' + html);
  });

  await step('Settings modal: openSettingsSub()/closeSettingsSub() show one category panel at a time (grid <-> sub-panel), and openSettings() always resets to the grid + toggles the Admin Platform tile by ADMIN_EMAIL', async () => {
    const savedUser = currentUser, savedRole = currentRole;
    try {
      currentRole = 'owner';
      currentUser = { email: 'someone-else@example.com' };

      closeSettingsSub();
      if (document.getElementById('settingsHome').style.display === 'none') throw new Error('closeSettingsSub() should show the category grid');
      if (document.getElementById('settingsSubView').style.display !== 'none') throw new Error('closeSettingsSub() should hide the sub-panel view');

      openSettingsSub('outlet');
      if (document.getElementById('settingsHome').style.display !== 'none') throw new Error('openSettingsSub() should hide the category grid');
      if (!document.getElementById('settingsSub-outlet').classList.contains('active')) throw new Error('openSettingsSub(\'outlet\') should activate the outlet panel');
      if (!document.getElementById('settingsSubTitle').textContent.includes('Outlet')) throw new Error('the sub-panel title should reflect the opened category');

      openSettingsSub('keamanan');
      if (document.getElementById('settingsSub-outlet').classList.contains('active')) throw new Error('switching straight to another category should deactivate the previous panel (only one visible at a time)');
      if (!document.getElementById('settingsSub-keamanan').classList.contains('active')) throw new Error('openSettingsSub(\'keamanan\') should activate the keamanan panel');

      openSettings();
      if (document.getElementById('settingsHome').style.display === 'none') throw new Error('openSettings() should always reset back to the category grid, not stay on the last-opened sub-panel');
      if (document.getElementById('settingsTileAdmin').style.display !== 'none') throw new Error('the Admin Platform tile should stay hidden for a non-admin email');

      currentUser = { email: ADMIN_EMAIL };
      openSettings();
      if (document.getElementById('settingsTileAdmin').style.display === 'none') throw new Error('the Admin Platform tile should show once currentUser.email matches ADMIN_EMAIL');
    } finally {
      currentUser = savedUser;
      currentRole = savedRole;
      closeSettings();
      closeSettingsSub();
    }
  });

  await step('isAdminEmail(): ADMIN_EMAILS mendukung lebih dari 1 admin platform (case-insensitive, trim whitespace via lowercase), dan openSettings() mengenali admin kedua sama seperti admin pertama', async () => {
    if (!Array.isArray(ADMIN_EMAILS) || ADMIN_EMAILS.length < 2) throw new Error('ADMIN_EMAILS should be a list with at least 2 admin emails (the task that added isAdminEmail() was specifically to support more than 1): ' + JSON.stringify(ADMIN_EMAILS));
    if (!isAdminEmail(ADMIN_EMAILS[0])) throw new Error('isAdminEmail() should recognize the first admin email');
    if (!isAdminEmail(ADMIN_EMAILS[1])) throw new Error('isAdminEmail() should recognize the second admin email, not just the first');
    if (!isAdminEmail(ADMIN_EMAILS[1].toUpperCase())) throw new Error('isAdminEmail() should be case-insensitive for the second admin too');
    if (isAdminEmail('bukan-admin@example.com')) throw new Error('isAdminEmail() should reject an email that is not in ADMIN_EMAILS');
    if (isAdminEmail('')) throw new Error('isAdminEmail() should reject an empty/falsy email, not throw or false-positive');

    const savedUser = currentUser;
    try {
      currentUser = { email: ADMIN_EMAILS[1] };
      openSettings();
      if (document.getElementById('settingsTileAdmin').style.display === 'none') throw new Error('openSettings() should show the Admin Platform tile for the SECOND admin email too, not just ADMIN_EMAILS[0]');
      if (document.getElementById('adminPlatformSection').style.display === 'none') throw new Error('openSettings() should show adminPlatformSection for the second admin email too');
    } finally {
      currentUser = savedUser;
      closeSettings();
    }
  });

  await step('checkAdminNotifications(): no-op (tidak query, tidak ubah badge) untuk user yang bukan admin platform', async () => {
    const savedUser = currentUser;
    const savedFrom = sb.from;
    const savedState = { ...adminNotifState };
    let touched = false;
    try {
      currentUser = { email: 'bukan-admin@example.com' };
      sb.from = (table) => { if (table === 'payment_requests' || table === 'app_subscriptions') touched = true; return savedFrom(table); };
      await checkAdminNotifications();
      if (touched) throw new Error('checkAdminNotifications() should not query payment_requests/app_subscriptions for a non-admin user');
      if (JSON.stringify(adminNotifState) !== JSON.stringify(savedState)) throw new Error('adminNotifState should stay untouched for a non-admin user');
    } finally {
      currentUser = savedUser;
      sb.from = savedFrom;
      adminNotifState = savedState;
    }
  });

  await step('checkAdminNotifications()/renderAdminNotifBadge(): cek pertama kali langsung tampilkan jumlah yang SUDAH ada (tanpa toast "baru"), lalu polling berikutnya yang bertambah memicu toast + badge naik', async () => {
    const savedUser = currentUser;
    const savedFrom = sb.from;
    const savedState = { ...adminNotifState };
    const savedLastSeen = localStorage.getItem('nk_adminLastSeenAccountCount');
    let pendingRows = [{ id: 'pr1' }, { id: 'pr2' }];
    let subRows = [{ id: 's1' }, { id: 's2' }, { id: 's3' }];
    try {
      localStorage.removeItem('nk_adminLastSeenAccountCount'); // simulasikan perangkat yang belum pernah cek sebelumnya
      currentUser = { email: ADMIN_EMAIL };
      adminNotifState = { pendingPayments: 0, newAccounts: 0, totalAccountsSeen: null, firstCheckDone: false };
      sb.from = (table) => {
        if (table === 'payment_requests') return { select: () => ({ eq: () => Promise.resolve({ data: pendingRows, error: null }) }) };
        if (table === 'app_subscriptions') return { select: () => Promise.resolve({ data: subRows, error: null }) };
        return savedFrom(table);
      };

      document.getElementById('toast').classList.remove('show');
      document.getElementById('toast').textContent = '';
      await checkAdminNotifications();
      if (adminNotifState.pendingPayments !== 2) throw new Error('expected pendingPayments=2 on first check, got ' + adminNotifState.pendingPayments);
      if (adminNotifState.newAccounts !== 0) throw new Error('first-ever check on a device should treat the current account total as baseline (0 new), got ' + adminNotifState.newAccounts);
      if (document.getElementById('toast').classList.contains('show')) throw new Error('REGRESI: first check should NOT toast — admin would get spammed on every login/reload even when nothing actually changed');
      if (document.getElementById('adminNotifBadge').style.display === 'none') throw new Error('badge should be visible (2 pending) right after the first check');
      if (document.getElementById('adminNotifBadge').textContent !== '2') throw new Error('expected badge "2", got ' + document.getElementById('adminNotifBadge').textContent);
      if (Number(localStorage.getItem('nk_adminLastSeenAccountCount')) !== 3) throw new Error('first check should persist the current account total (3) as the new-account baseline');

      // Sekarang simulasikan: 1 payment_request baru masuk SAJA selagi admin sedang pakai app (akun belum bertambah).
      pendingRows = [{ id: 'pr1' }, { id: 'pr2' }, { id: 'pr3' }];
      document.getElementById('toast').classList.remove('show');
      await checkAdminNotifications();
      if (adminNotifState.pendingPayments !== 3) throw new Error('expected pendingPayments=3 after increase, got ' + adminNotifState.pendingPayments);
      if (adminNotifState.newAccounts !== 0) throw new Error('newAccounts should stay 0 when the account total has not changed, got ' + adminNotifState.newAccounts);
      if (!document.getElementById('toast').textContent.includes('permintaan pembayaran baru')) throw new Error('expected a toast about a new payment request: ' + document.getElementById('toast').textContent);
      if (document.getElementById('adminNotifBadge').textContent !== '3') throw new Error('expected badge 3 (3 pending, 0 new accounts), got ' + document.getElementById('adminNotifBadge').textContent);

      // Lalu 2 toko baru daftar (pending payment TIDAK berubah lagi) -- toast kali ini soal akun, bukan payment lagi.
      subRows = [{ id: 's1' }, { id: 's2' }, { id: 's3' }, { id: 's4' }, { id: 's5' }];
      document.getElementById('toast').classList.remove('show');
      await checkAdminNotifications();
      if (adminNotifState.newAccounts !== 2) throw new Error('expected newAccounts=2 (5 total - baseline 3), got ' + adminNotifState.newAccounts);
      if (!document.getElementById('toast').textContent.includes('akun toko baru terdaftar')) throw new Error('expected a toast about a new store account: ' + document.getElementById('toast').textContent);
      if (document.getElementById('adminNotifBadge').textContent !== '5') throw new Error('expected badge 5 (3 pending + 2 new accounts), got ' + document.getElementById('adminNotifBadge').textContent);
    } finally {
      currentUser = savedUser;
      sb.from = savedFrom;
      adminNotifState = savedState;
      if (savedLastSeen === null) localStorage.removeItem('nk_adminLastSeenAccountCount'); else localStorage.setItem('nk_adminLastSeenAccountCount', savedLastSeen);
    }
  });

  await step('openAdminNotifPanel(): menandai akun baru "sudah dilihat" (badge-nya hilang) TAPI TIDAK menyentuh jumlah payment_requests pending (itu cuma hilang kalau benar-benar di-approve/tolak), lalu membuka langsung panel Admin Platform', async () => {
    const savedUser = currentUser;
    const savedState = { ...adminNotifState };
    const savedLastSeen = localStorage.getItem('nk_adminLastSeenAccountCount');
    try {
      currentUser = { email: ADMIN_EMAIL };
      adminNotifState = { pendingPayments: 2, newAccounts: 3, totalAccountsSeen: 10, firstCheckDone: true };
      renderAdminNotifBadge();
      if (document.getElementById('adminNotifBadge').textContent !== '5') throw new Error('setup sanity check failed, badge should be 5 before opening the panel');

      openAdminNotifPanel();
      if (adminNotifState.newAccounts !== 0) throw new Error('openAdminNotifPanel() should clear newAccounts (mark as seen)');
      if (adminNotifState.pendingPayments !== 2) throw new Error('openAdminNotifPanel() must NOT clear pendingPayments — that only clears via actually approving/rejecting the request');
      if (Number(localStorage.getItem('nk_adminLastSeenAccountCount')) !== 10) throw new Error('openAdminNotifPanel() should persist the current account total as the new baseline');
      if (document.getElementById('adminNotifBadge').textContent !== '2') throw new Error('badge should drop to 2 (pending payments only) after opening the panel, got ' + document.getElementById('adminNotifBadge').textContent);
      if (!document.getElementById('settingsModal').classList.contains('show')) throw new Error('openAdminNotifPanel() should open the Settings modal');
      if (!document.getElementById('settingsSub-admin').classList.contains('active')) throw new Error('openAdminNotifPanel() should jump straight into the Admin Platform sub-panel, not the category grid');
    } finally {
      currentUser = savedUser;
      adminNotifState = savedState;
      renderAdminNotifBadge();
      if (savedLastSeen === null) localStorage.removeItem('nk_adminLastSeenAccountCount'); else localStorage.setItem('nk_adminLastSeenAccountCount', savedLastSeen);
      closeSettings();
      closeSettingsSub();
    }
  });

  await step('listener message dari sw.js (klik notifikasi Web Push saat tab SUDAH terbuka): pesan {type:"nk-push-click"} langsung membuka panel Admin Platform TANPA reload tab', async () => {
    const savedUser = currentUser;
    try {
      currentUser = { email: ADMIN_EMAIL };
      closeSettings();
      closeSettingsSub();
      if (document.getElementById('settingsModal').classList.contains('show')) throw new Error('setup sanity check gagal, modal settings harus tertutup dulu sebelum tes');

      navigator.serviceWorker.dispatchEvent(new MessageEvent('message', { data: { type: 'nk-push-click', url: '/?adminNotif=1' } }));

      if (!document.getElementById('settingsModal').classList.contains('show')) throw new Error('REGRESI: pesan nk-push-click dari sw.js harus langsung membuka panel Admin Platform');
      if (!document.getElementById('settingsSub-admin').classList.contains('active')) throw new Error('REGRESI: harus langsung ke sub-panel Admin Platform, bukan grid kategori settings');
    } finally {
      currentUser = savedUser;
      closeSettings();
      closeSettingsSub();
    }
  });

  await step('listener message dari sw.js: pesan dengan type lain ATAU bukan admin -> diabaikan, TIDAK membuka panel settings apa pun', async () => {
    const savedUser = currentUser;
    try {
      currentUser = { email: ADMIN_EMAIL };
      closeSettings();
      closeSettingsSub();
      navigator.serviceWorker.dispatchEvent(new MessageEvent('message', { data: { type: 'lain-lain' } }));
      if (document.getElementById('settingsModal').classList.contains('show')) throw new Error('REGRESI: pesan selain nk-push-click tidak boleh membuka panel settings');

      currentUser = { email: 'bukan-admin@example.com' };
      navigator.serviceWorker.dispatchEvent(new MessageEvent('message', { data: { type: 'nk-push-click', url: '/?adminNotif=1' } }));
      if (document.getElementById('settingsModal').classList.contains('show')) throw new Error('REGRESI: akun bukan admin tidak boleh ikut membuka panel Admin Platform cuma karena menerima pesan ini');
    } finally {
      currentUser = savedUser;
      closeSettings();
      closeSettingsSub();
    }
  });

  await step('initUserData(): query `?adminNotif=1` di url (tab BARU dibuka dari klik notifikasi Web Push) -> langsung buka panel Admin Platform & bersihkan query dari url; tanpa query itu -> perilaku normal, tidak berubah', async () => {
    // initUserData() memanggil 11 loader paralel yang menimpa variabel
    // global BERSAMA (transactions, subscriptions, dkk, dipakai banyak test
    // "feature smoke test" lain yang TIDAK set ulang datanya sendiri) --
    // WAJIB snapshot & restore semuanya di sini (lihat konvensi testing di
    // CLAUDE.md), kalau tidak test-test di belakang ikut gagal berantai.
    const savedUser = currentUser;
    const savedUrl = location.pathname + location.search + location.hash;
    const saved = {
      appBranding, settings, outlets, currentOutletId,
      transactions, transactionsWindowStart, transactionsFullyLoaded,
      serviceCatalog, subscriptions, allWorkUsage, savedContacts,
      expenses, expenseCatalog, notes, currentTabName,
    };
    try {
      currentUser = { email: ADMIN_EMAIL };
      closeSettings();
      closeSettingsSub();
      history.pushState(null, '', '/?adminNotif=1');

      await initUserData();

      if (!document.getElementById('settingsModal').classList.contains('show')) throw new Error('REGRESI: query ?adminNotif=1 harus langsung membuka panel Admin Platform setelah initUserData() selesai');
      if (!document.getElementById('settingsSub-admin').classList.contains('active')) throw new Error('REGRESI: harus langsung ke sub-panel Admin Platform');
      if (location.search.includes('adminNotif')) throw new Error('REGRESI: query adminNotif harus dibersihkan dari url (replaceState) supaya refresh manual berikutnya tidak ikut membuka panel ini lagi, got ' + location.search);

      closeSettings();
      closeSettingsSub();
      history.replaceState(null, '', '/');

      await initUserData();

      if (document.getElementById('settingsModal').classList.contains('show')) throw new Error('REGRESI: tanpa query adminNotif, initUserData() tidak boleh membuka panel settings sendiri');
    } finally {
      currentUser = savedUser;
      closeSettings();
      closeSettingsSub();
      history.replaceState(null, '', savedUrl);
      ({
        appBranding, settings, outlets, currentOutletId,
        transactions, transactionsWindowStart, transactionsFullyLoaded,
        serviceCatalog, subscriptions, allWorkUsage, savedContacts,
        expenses, expenseCatalog, notes, currentTabName,
      } = saved);
      renderAll();
    }
  });

  await step('startAdminNotifPolling()/stopAdminNotifPolling(): tampilkan/sembunyikan lonceng notifikasi & nyala/matikan interval polling-nya', async () => {
    const savedTimer = adminNotifPollTimer;
    const savedState = { ...adminNotifState };
    const savedUser = currentUser;
    const savedFrom = sb.from;
    try {
      currentUser = { email: ADMIN_EMAIL };
      sb.from = (table) => {
        if (table === 'payment_requests') return { select: () => ({ eq: () => Promise.resolve({ data: [], error: null }) }) };
        if (table === 'app_subscriptions') return { select: () => Promise.resolve({ data: [], error: null }) };
        return savedFrom(table);
      };
      adminNotifPollTimer = null;
      startAdminNotifPolling();
      if (document.getElementById('btnAdminNotif').style.display !== 'flex') throw new Error('startAdminNotifPolling() should reveal the bell icon');
      if (adminNotifPollTimer === null) throw new Error('startAdminNotifPolling() should start an interval timer');

      stopAdminNotifPolling();
      if (document.getElementById('btnAdminNotif').style.display !== 'none') throw new Error('stopAdminNotifPolling() should hide the bell icon again (e.g. on logout, or for a non-admin user)');
      if (adminNotifPollTimer !== null) throw new Error('stopAdminNotifPolling() should clear the interval timer');
      if (adminNotifState.pendingPayments !== 0 || adminNotifState.newAccounts !== 0) throw new Error('stopAdminNotifPolling() should reset adminNotifState');
    } finally {
      if (adminNotifPollTimer) clearInterval(adminNotifPollTimer);
      adminNotifPollTimer = savedTimer;
      adminNotifState = savedState;
      currentUser = savedUser;
      sb.from = savedFrom;
    }
  });

  await step('enableAdminPushNotif(): browser tanpa dukungan PushManager -> toast "tidak mendukung", tidak crash sama sekali', async () => {
    const savedUser = currentUser;
    const originalPM = window.PushManager;
    try {
      currentUser = { email: ADMIN_EMAIL };
      delete window.PushManager;
      document.getElementById('toast').classList.remove('show');
      await enableAdminPushNotif();
      if (!document.getElementById('toast').textContent.includes('tidak mendukung')) throw new Error('toast "tidak mendukung" tidak muncul: ' + document.getElementById('toast').textContent);
    } finally {
      window.PushManager = originalPM;
      currentUser = savedUser;
    }
  });

  await step('enableAdminPushNotif(): izin notifikasi ditolak -> toast "ditolak", TIDAK memanggil pushManager.subscribe() sama sekali', async () => {
    const savedUser = currentUser;
    const originalRequestPermission = Notification.requestPermission;
    const reg = navigator.serviceWorker;
    let subscribeCalled = false;
    try {
      currentUser = { email: ADMIN_EMAIL };
      Notification.requestPermission = async () => 'denied';
      Object.defineProperty(reg, 'ready', { value: Promise.resolve({ pushManager: { getSubscription: async () => null, subscribe: async () => { subscribeCalled = true; } } }), configurable: true });
      document.getElementById('toast').classList.remove('show');
      await enableAdminPushNotif();
      if (subscribeCalled) throw new Error('REGRESI: tidak boleh memanggil pushManager.subscribe() kalau izin notifikasi ditolak');
      if (!document.getElementById('toast').textContent.includes('ditolak')) throw new Error('toast izin ditolak tidak muncul: ' + document.getElementById('toast').textContent);
    } finally {
      Notification.requestPermission = originalRequestPermission;
      delete reg.ready;
      currentUser = savedUser;
    }
  });

  await step('enableAdminPushNotif(): izin diberikan + belum ada subscription -> subscribe() ke PushManager (pakai VAPID public key sebagai Uint8Array), lalu upsert endpoint/kunci ke admin_push_subscriptions', async () => {
    const savedUser = currentUser;
    const savedFrom = sb.from;
    const originalRequestPermission = Notification.requestPermission;
    const reg = navigator.serviceWorker;
    let upsertPayload = null, upsertOpts = null, subscribeCalled = false;
    try {
      currentUser = { email: ADMIN_EMAIL };
      Notification.requestPermission = async () => 'granted';
      const fakeSub = { endpoint: 'https://push.example/new', toJSON: () => ({ endpoint: 'https://push.example/new', keys: { p256dh: 'p1', auth: 'a1' } }) };
      Object.defineProperty(reg, 'ready', { value: Promise.resolve({
        pushManager: {
          getSubscription: async () => null,
          subscribe: async (opts) => {
            subscribeCalled = true;
            if (!(opts.applicationServerKey instanceof Uint8Array)) throw new Error('applicationServerKey harus Uint8Array (hasil urlBase64ToUint8Array()), bukan string base64url mentah');
            if (opts.userVisibleOnly !== true) throw new Error('userVisibleOnly harus true (wajib menurut spesifikasi Push API untuk notifikasi yang terlihat user)');
            return fakeSub;
          },
        },
      }), configurable: true });
      sb.from = (table) => {
        if (table === 'admin_push_subscriptions') return { upsert: (payload, opts) => { upsertPayload = payload; upsertOpts = opts; return Promise.resolve({ error: null }); } };
        return savedFrom(table);
      };
      document.getElementById('toast').classList.remove('show');
      await enableAdminPushNotif();
      if (!subscribeCalled) throw new Error('harus memanggil pushManager.subscribe() kalau belum ada subscription sebelumnya');
      if (!upsertPayload) throw new Error('harus upsert ke admin_push_subscriptions');
      if (upsertPayload.endpoint !== 'https://push.example/new') throw new Error('endpoint yang disimpan salah: ' + JSON.stringify(upsertPayload));
      if (upsertPayload.p256dh !== 'p1' || upsertPayload.auth !== 'a1') throw new Error('kunci enkripsi yang disimpan salah: ' + JSON.stringify(upsertPayload));
      if (upsertPayload.admin_email !== ADMIN_EMAIL) throw new Error('admin_email yang disimpan salah: ' + JSON.stringify(upsertPayload));
      if (!upsertOpts || upsertOpts.onConflict !== 'endpoint') throw new Error('REGRESI: harus upsert dengan onConflict:"endpoint" -- endpoint UNIQUE di DB, tombol ini bisa ditekan lagi di perangkat yang sama tanpa error duplikat');
      if (!document.getElementById('toast').textContent.includes('diaktifkan')) throw new Error('toast konfirmasi aktif tidak muncul: ' + document.getElementById('toast').textContent);
    } finally {
      Notification.requestPermission = originalRequestPermission;
      delete reg.ready;
      currentUser = savedUser;
      sb.from = savedFrom;
    }
  });

  await step('enableAdminPushNotif(): sudah ada subscription di perangkat ini -> langsung dipakai ulang (TIDAK subscribe() lagi), tetap di-upsert ke DB', async () => {
    const savedUser = currentUser;
    const savedFrom = sb.from;
    const originalRequestPermission = Notification.requestPermission;
    const reg = navigator.serviceWorker;
    let subscribeCalled = false, upsertPayload = null;
    try {
      currentUser = { email: ADMIN_EMAIL };
      Notification.requestPermission = async () => 'granted';
      const existingSub = { endpoint: 'https://push.example/existing', toJSON: () => ({ endpoint: 'https://push.example/existing', keys: { p256dh: 'p2', auth: 'a2' } }) };
      Object.defineProperty(reg, 'ready', { value: Promise.resolve({
        pushManager: { getSubscription: async () => existingSub, subscribe: async () => { subscribeCalled = true; return existingSub; } },
      }), configurable: true });
      sb.from = (table) => {
        if (table === 'admin_push_subscriptions') return { upsert: (payload) => { upsertPayload = payload; return Promise.resolve({ error: null }); } };
        return savedFrom(table);
      };
      await enableAdminPushNotif();
      if (subscribeCalled) throw new Error('tidak boleh subscribe() ulang kalau browser sudah punya subscription aktif untuk perangkat ini');
      if (!upsertPayload || upsertPayload.endpoint !== 'https://push.example/existing') throw new Error('harus tetap upsert subscription yang sudah ada ke DB (jaga-jaga baris DB-nya hilang/belum pernah tersimpan): ' + JSON.stringify(upsertPayload));
    } finally {
      Notification.requestPermission = originalRequestPermission;
      delete reg.ready;
      currentUser = savedUser;
      sb.from = savedFrom;
    }
  });

  await step('disableAdminPushNotif(): hapus baris admin_push_subscriptions berdasarkan endpoint yang benar, DAN unsubscribe() dari browser (bukan cuma salah satu)', async () => {
    const savedFrom = sb.from;
    const reg = navigator.serviceWorker;
    let deletedEndpoint = null, unsubscribeCalled = false;
    try {
      const fakeSub = { endpoint: 'https://push.example/old', unsubscribe: async () => { unsubscribeCalled = true; return true; } };
      Object.defineProperty(reg, 'ready', { value: Promise.resolve({ pushManager: { getSubscription: async () => fakeSub } }), configurable: true });
      sb.from = (table) => {
        if (table === 'admin_push_subscriptions') return { delete: () => ({ eq: (col, val) => { deletedEndpoint = val; return Promise.resolve({ error: null }); } }) };
        return savedFrom(table);
      };
      document.getElementById('toast').classList.remove('show');
      await disableAdminPushNotif();
      if (deletedEndpoint !== 'https://push.example/old') throw new Error('harus hapus baris admin_push_subscriptions berdasarkan endpoint yang benar: ' + deletedEndpoint);
      if (!unsubscribeCalled) throw new Error('REGRESI: harus memanggil sub.unsubscribe() juga -- kalau cuma hapus baris DB, browser tetap kirim push ke endpoint yang sudah tidak ada subscription-nya di server manapun');
      if (!document.getElementById('toast').textContent.includes('dimatikan')) throw new Error('toast konfirmasi mati tidak muncul: ' + document.getElementById('toast').textContent);
    } finally {
      delete reg.ready;
      sb.from = savedFrom;
    }
  });

  await step('disableAdminPushNotif(): tidak ada subscription aktif di perangkat ini -> no-op aman (tidak delete/unsubscribe apa pun, tidak error)', async () => {
    const savedFrom = sb.from;
    const reg = navigator.serviceWorker;
    let dbTouched = false;
    try {
      Object.defineProperty(reg, 'ready', { value: Promise.resolve({ pushManager: { getSubscription: async () => null } }), configurable: true });
      sb.from = (table) => { if (table === 'admin_push_subscriptions') dbTouched = true; return savedFrom(table); };
      await disableAdminPushNotif();
      if (dbTouched) throw new Error('tidak boleh menyentuh admin_push_subscriptions kalau memang tidak ada subscription aktif di perangkat ini');
    } finally {
      delete reg.ready;
      sb.from = savedFrom;
    }
  });

  await step('renderAdminPushNotifStatus(): teks status & tombol Nyalakan/Matikan mengikuti kondisi subscription NYATA di perangkat ini (dicek ulang tiap dipanggil, bukan state di memori)', async () => {
    const reg = navigator.serviceWorker;
    try {
      Object.defineProperty(reg, 'ready', { value: Promise.resolve({ pushManager: { getSubscription: async () => null } }), configurable: true });
      await renderAdminPushNotifStatus();
      if (document.getElementById('btnEnableAdminPush').style.display !== 'block') throw new Error('belum ada subscription -> tombol Nyalakan harus tampil');
      if (document.getElementById('btnDisableAdminPush').style.display !== 'none') throw new Error('belum ada subscription -> tombol Matikan harus sembunyi');
      if (!document.getElementById('adminPushNotifStatus').textContent.includes('Belum aktif')) throw new Error('teks status salah untuk kondisi belum ada subscription: ' + document.getElementById('adminPushNotifStatus').textContent);

      delete reg.ready;
      Object.defineProperty(reg, 'ready', { value: Promise.resolve({ pushManager: { getSubscription: async () => ({ endpoint: 'https://push.example/x' }) } }), configurable: true });
      await renderAdminPushNotifStatus();
      if (document.getElementById('btnEnableAdminPush').style.display !== 'none') throw new Error('sudah ada subscription -> tombol Nyalakan harus sembunyi');
      if (document.getElementById('btnDisableAdminPush').style.display !== 'block') throw new Error('sudah ada subscription -> tombol Matikan harus tampil');
      if (!document.getElementById('adminPushNotifStatus').textContent.includes('Aktif')) throw new Error('teks status salah untuk kondisi sudah ada subscription: ' + document.getElementById('adminPushNotifStatus').textContent);
    } finally {
      delete reg.ready;
    }
  });

  await step('urlBase64ToUint8Array(): konversi VAPID public key (base64url) ke Uint8Array sesuai spesifikasi Push API, termasuk kasus perlu padding "="', () => {
    // "AA" (base64url, 2 karakter, butuh 2x "=" padding supaya jadi multiple of 4) -> 1 byte.
    const short = urlBase64ToUint8Array('AA');
    if (!(short instanceof Uint8Array) || short.length !== 1) throw new Error('hasil salah untuk input pendek: ' + JSON.stringify(Array.from(short)));
    // Pastikan karakter base64url '-'/'_' (bukan base64 standar '+'//') ditangani benar.
    const withUrlSafeChars = urlBase64ToUint8Array('--__');
    if (!(withUrlSafeChars instanceof Uint8Array) || withUrlSafeChars.length === 0) throw new Error('gagal decode karakter base64url "-_"');
  });

  await step('appBranding: saveAppBranding()/loadAppBranding() persist & reload the developer-credit footer, and every nota builder (WA text, PDF lines, HTML) reflects it instead of the old hardcoded Tinggiran Tech Studio values', async () => {
    const savedBranding = { ...appBranding };
    try {
      document.getElementById('brandNama').value = '';
      await saveAppBranding();
      if (lastAppBrandingUpsert) throw new Error('saveAppBranding() should refuse to save when Nama Pengembang is empty');

      document.getElementById('brandNama').value = 'Contoh Studio';
      document.getElementById('brandTagline').value = 'Bikin Nota Kilat';
      document.getElementById('brandWA').value = '081200000000';
      document.getElementById('brandEmail').value = 'halo@contohstudio.id';
      await saveAppBranding();
      if (!lastAppBrandingUpsert || lastAppBrandingUpsert.dev_nama !== 'Contoh Studio') throw new Error('saveAppBranding() should upsert the new branding row: ' + JSON.stringify(lastAppBrandingUpsert));
      if (appBranding.nama !== 'Contoh Studio' || appBranding.wa !== '081200000000') throw new Error('saveAppBranding() should update the in-memory appBranding immediately: ' + JSON.stringify(appBranding));

      // reset in-memory state lalu reload dari "DB" (upsert row yang barusan tersimpan) untuk buktikan round-trip-nya utuh
      appBranding = { nama:'lama', tagline:'lama', wa:'000', email:'lama@lama.id' };
      await loadAppBranding();
      if (appBranding.nama !== 'Contoh Studio' || appBranding.tagline !== 'Bikin Nota Kilat' || appBranding.email !== 'halo@contohstudio.id') throw new Error('loadAppBranding() should reload the persisted branding: ' + JSON.stringify(appBranding));

      const trxA = transactions.find(t=>t.nama==='Pelanggan Outlet A');
      const pdfText = buildReceiptPDFLines(trxA).map(l=>l.t).join(' | ');
      if (!pdfText.includes('Contoh Studio') || !pdfText.includes('081200000000') || !pdfText.includes('halo@contohstudio.id')) throw new Error('buildReceiptPDFLines() footer should reflect the updated appBranding: ' + pdfText);
      if (pdfText.includes('Tinggiran Tech Studio')) throw new Error('the old hardcoded branding should no longer appear once appBranding is changed: ' + pdfText);
      const waText = receiptTextForWA(trxA);
      if (!waText.includes('Contoh Studio') || !waText.includes('081200000000')) throw new Error('receiptTextForWA() footer should reflect the updated appBranding: ' + waText);
      const html = buildReceiptHTML(trxA);
      if (!html.includes('Contoh Studio') || !html.includes('halo@contohstudio.id') || !html.includes('wa.me/6281200000000')) throw new Error('buildReceiptHTML() footer should reflect the updated appBranding, with a normalized wa.me link: ' + html);
    } finally {
      appBranding = savedBranding;
      fillAppBrandingForm();
    }
  });

  await step('toggleMidtransPayment()/updateMidtransButtonVisibility(): tombol "Bayar Otomatis" default tersembunyi, cuma muncul setelah diaktifkan manual di Admin Platform, dan gagal-aman kalau upsert error', async () => {
    const savedBranding = { ...appBranding };
    const btn = document.getElementById('btnPayMidtrans');
    const savedBtnDisplay = btn.style.display;
    try {
      appBranding.midtransEnabled = false;
      updateMidtransButtonVisibility();
      if (btn.style.display !== 'none') throw new Error('button should be hidden when appBranding.midtransEnabled is false');

      await toggleMidtransPayment(true);
      if (!lastAppBrandingUpsert || lastAppBrandingUpsert.midtrans_enabled !== true) throw new Error('toggleMidtransPayment(true) should upsert midtrans_enabled:true: ' + JSON.stringify(lastAppBrandingUpsert));
      if (appBranding.midtransEnabled !== true) throw new Error('toggleMidtransPayment(true) should update in-memory appBranding.midtransEnabled');
      if (btn.style.display === 'none') throw new Error('button should become visible once midtransEnabled is true');

      // showPaywallModal() juga memanggil updateMidtransButtonVisibility() sendiri (jaga-jaga) -- buktikan itu tidak menyembunyikan tombol yang seharusnya tampil
      showPaywallModal();
      if (btn.style.display === 'none') throw new Error('showPaywallModal() should not hide the button when midtransEnabled is true');
      closePaywallModal();

      await toggleMidtransPayment(false);
      if (lastAppBrandingUpsert.midtrans_enabled !== false) throw new Error('toggleMidtransPayment(false) should upsert midtrans_enabled:false');
      if (btn.style.display !== 'none') throw new Error('button should hide again once midtransEnabled is false');

      // Round-trip: loadAppBranding() dari "DB" (row upsert yang barusan) harus merefleksikan midtransEnabled & checkbox-nya
      await toggleMidtransPayment(true);
      appBranding.midtransEnabled = false;
      await loadAppBranding();
      if (appBranding.midtransEnabled !== true) throw new Error('loadAppBranding() should reload midtrans_enabled from the persisted row: ' + JSON.stringify(appBranding));
      fillAppBrandingForm();
      const cb = document.getElementById('brandMidtransEnabled');
      if (!cb.checked) throw new Error('fillAppBrandingForm() should check brandMidtransEnabled when appBranding.midtransEnabled is true');

      // Jalur gagal: upsert error -> checkbox & state TIDAK boleh ikut berubah (gagal-aman, bukan diam-diam dianggap berhasil)
      const originalFrom = sb.from;
      sb.from = (table) => {
        if (table !== 'app_branding') return originalFrom(table);
        return { upsert: () => Promise.resolve({ error: { message: 'simulasi gagal' } }) };
      };
      cb.checked = true;
      appBranding.midtransEnabled = true;
      await toggleMidtransPayment(false);
      sb.from = originalFrom;
      if (cb.checked !== true) throw new Error('on upsert error, the checkbox should revert to its previous (unchanged) state');
      if (appBranding.midtransEnabled !== true) throw new Error('on upsert error, appBranding.midtransEnabled should NOT change');
    } finally {
      appBranding = savedBranding;
      updateMidtransButtonVisibility();
      fillAppBrandingForm();
      btn.style.display = savedBtnDisplay;
    }
  });

  await step('getOrCreateReferralCode(): dibuat sekali (format REF-XXXXXX, referrer_owner_id = shopOwnerId, status "aktif" supaya bisa dipakai ulang), lalu dipakai ulang (bukan insert baru lagi) pada panggilan berikutnya', async () => {
    fakeReferralCode = null;
    try {
      const code1 = await getOrCreateReferralCode();
      if (!/^REF-[A-Z0-9]{6}$/.test(code1)) throw new Error('expected a code in the REF-XXXXXX format, got: ' + code1);
      if (!fakeReferralCode || fakeReferralCode.referrer_owner_id !== shopOwnerId) throw new Error('getOrCreateReferralCode() should insert a row with referrer_owner_id = shopOwnerId: ' + JSON.stringify(fakeReferralCode));
      if (fakeReferralCode.status !== 'aktif') throw new Error('a referral code should be inserted with status "aktif" (reusable by many people), not a single-use status: ' + JSON.stringify(fakeReferralCode));

      const insertedRowBefore = fakeReferralCode;
      const code2 = await getOrCreateReferralCode();
      if (code2 !== code1) throw new Error('a second call should reuse the existing code, not generate a new one: ' + code1 + ' vs ' + code2);
      if (fakeReferralCode !== insertedRowBefore) throw new Error('a second call should NOT insert another row');
    } finally {
      fakeReferralCode = null;
    }
  });

  await step('REGRESI (audit 9 Okt 2026): getOrCreateReferralCode() -- kalau insert() gagal karena race condition (unique index registration_codes_referrer_owner_unique, lihat README; klik ganda/2 tab), ambil balik kode yang SUDAH dibuat panggilan lain, bukan return null', async () => {
    const originalFrom = sb.from;
    let maybeSingleCallCount = 0;
    try {
      sb.from = (table) => {
        if (table !== 'registration_codes') return originalFrom(table);
        const q = {
          select: () => q, eq: () => q, in: () => q, order: () => q, limit: () => q, delete: () => q,
          insert: () => ({ select: () => ({ single: () => Promise.resolve({ data: null, error: { message: 'duplicate key value violates unique constraint "registration_codes_referrer_owner_unique"' } }) }) }),
          maybeSingle: () => { maybeSingleCallCount++; return Promise.resolve({ data: maybeSingleCallCount > 1 ? { code: 'REF-WONRACE' } : null, error: null }); },
          then: (resolve) => resolve({ data: [], error: null }),
        };
        return q;
      };
      const code = await getOrCreateReferralCode();
      if (code !== 'REF-WONRACE') throw new Error('REGRESI: expected getOrCreateReferralCode() to fall back to re-selecting the race winner\'s code instead of returning null, got: ' + code);
    } finally {
      sb.from = originalFrom;
    }
  });

  await step('shareReferral(): memakai navigator.share() berisi kode referral kalau didukung, dan fallback ke link share WhatsApp (wa.me/?text=...) kalau tidak', async () => {
    fakeReferralCode = null;
    const originalShare = navigator.share;
    const originalOpen = window.open;
    const displayEl = document.getElementById('referralCodeDisplay');
    const savedDisplay = displayEl.textContent;
    try {
      let capturedShare = null;
      navigator.share = async (opts) => { capturedShare = opts; };
      await shareReferral();
      if (!fakeReferralCode) throw new Error('shareReferral() should create a referral code when none exists yet');
      if (!capturedShare || !capturedShare.text.includes(fakeReferralCode.code)) throw new Error('navigator.share() should be called with text containing the referral code: ' + JSON.stringify(capturedShare));
      if (!capturedShare.text.includes('15')) throw new Error('the shared text should mention the 15-day bonus: ' + capturedShare.text);

      navigator.share = undefined;
      let openedUrl = null;
      window.open = (url) => { openedUrl = url; };
      await shareReferral();
      if (!openedUrl || !openedUrl.startsWith('https://wa.me/?text=')) throw new Error('expected a fallback to the no-phone wa.me share link when navigator.share is unsupported, got: ' + openedUrl);
      if (!decodeURIComponent(openedUrl).includes(fakeReferralCode.code)) throw new Error('the WA fallback text should include the referral code too');
    } finally {
      navigator.share = originalShare;
      window.open = originalOpen;
      displayEl.textContent = savedDisplay;
      fakeReferralCode = null;
    }
  });

  await step('claimInviteCode(): klaim lewat RPC claim_invite_code (bukan select+update langsung lagi -- lihat README soal race condition & RLS team_members yang tidak terdokumentasi)', async () => {
    const originalRpc = sb.rpc;
    const originalEnsureApp = ensureAppSubscription;
    const originalInitUserData = initUserData;
    const savedRole = currentRole, savedOwner = shopOwnerId, savedEmployeeName = employeeName, savedKasirOutletId = kasirOutletId;
    let capturedCode = null;
    try {
      ensureAppSubscription = async () => {};
      initUserData = async () => {};
      sb.rpc = async (name, params) => {
        if (name === 'claim_invite_code') { capturedCode = params && params.p_code; return { data: [{ owner_id: 'owner-xyz', nama: 'Siti', outlet_id: null }], error: null }; }
        return { data: null, error: null };
      };
      document.getElementById('onboardingScreen').classList.add('show');
      document.getElementById('inviteCodeInput').value = 'abc123';
      document.getElementById('inviteMsg').textContent = '';

      await claimInviteCode();

      if (capturedCode !== 'ABC123') throw new Error('expected claimInviteCode() to call claim_invite_code RPC with the uppercased code, got: ' + capturedCode);
      if (currentRole !== 'kasir' || shopOwnerId !== 'owner-xyz' || employeeName !== 'Siti') throw new Error('expected role/shopOwnerId/employeeName to be set from the RPC result row, got role=' + currentRole + ' owner=' + shopOwnerId + ' nama=' + employeeName);
      if (document.getElementById('onboardingScreen').classList.contains('show')) throw new Error('onboarding screen should close after a successful claim');
    } finally {
      sb.rpc = originalRpc;
      ensureAppSubscription = originalEnsureApp;
      initUserData = originalInitUserData;
      currentRole = savedRole; shopOwnerId = savedOwner; employeeName = savedEmployeeName; kasirOutletId = savedKasirOutletId;
      document.getElementById('inviteCodeInput').value = '';
      document.getElementById('onboardingScreen').classList.remove('show');
    }
  });

  await step('REGRESI (audit 9 Okt 2026): claimInviteCode() menampilkan error kalau RPC claim_invite_code gagal klaim (kode sudah dipakai/salah, baris kosong) -- tidak boleh lanjut set role/panggil ensureAppSubscription', async () => {
    const originalRpc = sb.rpc;
    const originalEnsureApp = ensureAppSubscription;
    const originalInitUserData = initUserData;
    const savedRole = currentRole, savedOwner = shopOwnerId;
    try {
      ensureAppSubscription = async () => { throw new Error('should not be called when the claim fails'); };
      initUserData = async () => { throw new Error('should not be called when the claim fails'); };
      sb.rpc = async (name) => name === 'claim_invite_code' ? { data: [], error: null } : { data: null, error: null };
      document.getElementById('inviteCodeInput').value = 'USEDUP';
      document.getElementById('inviteMsg').textContent = '';

      await claimInviteCode();

      if (!document.getElementById('inviteMsg').textContent) throw new Error('expected an error message to be shown when the claim fails');
    } finally {
      sb.rpc = originalRpc;
      ensureAppSubscription = originalEnsureApp;
      initUserData = originalInitUserData;
      currentRole = savedRole; shopOwnerId = savedOwner;
      document.getElementById('inviteCodeInput').value = '';
    }
  });

  await step('handleAuthSubmit(): signup dengan kode REFERRAL (referrer_owner_id terisi) cuma mencatat nk_referredBy di localStorage -- TIDAK menandai kode "terpakai" (boleh dipakai ulang) dan TIDAK mengkreditkan bonus saat itu juga (baru nanti saat bayar, lihat apply_referral_bonus_if_pending)', async () => {
    const originalAuth = { signUp: sb.auth.signUp };
    const originalRpc = sb.rpc;
    const savedAuthMode = authMode;
    fakeReferralCode = { code: 'REF-ABC123', referrer_owner_id: 'referrer-owner-1', status: 'aktif' };
    lastRegCodeUpdate = null;
    try {
      sb.rpc = async (name) => {
        if (name === 'check_registration_code') return { data: true, error: null };
        if (name === 'get_registration_code_referrer') return { data: fakeReferralCode ? (fakeReferralCode.referrer_owner_id || null) : null, error: null };
        return { data: null, error: null };
      };
      sb.auth.signUp = async () => ({ data: { user: { id: 'new-user-1' }, session: { access_token: 'fake' } }, error: null });
      authMode = 'daftar';
      document.getElementById('authEmail').value = 'referred@example.com';
      document.getElementById('authPassword').value = 'password123';
      document.getElementById('regCodeInput').value = 'REF-ABC123';
      document.getElementById('authTosCheck').checked = true;
      try{ localStorage.removeItem('nk_referredBy'); }catch(e){}

      await handleAuthSubmit();

      if (localStorage.getItem('nk_referredBy') !== 'referrer-owner-1') throw new Error('expected nk_referredBy to be set to the code\'s referrer_owner_id, got: ' + localStorage.getItem('nk_referredBy'));
      if (lastRegCodeUpdate !== null) throw new Error('a referral code should NOT be marked via update() (it must stay reusable for other people), got update payload: ' + JSON.stringify(lastRegCodeUpdate));
    } finally {
      sb.auth.signUp = originalAuth.signUp;
      sb.rpc = originalRpc;
      authMode = savedAuthMode;
      document.getElementById('authEmail').value = '';
      document.getElementById('authPassword').value = '';
      document.getElementById('regCodeInput').value = '';
      try{ localStorage.removeItem('nk_referredBy'); }catch(e){}
      fakeReferralCode = null;
      lastRegCodeUpdate = null;
    }
  });

  await step('handleAuthSubmit(): signup dengan kode ADMIN biasa (referrer_owner_id kosong) memanggil RPC gabungan claim_registration_code_and_activate (BUKAN claim_registration_code + flag nk_paidSignup lagi -- lihat README KRITIS kenapa flag itu dihapus total)', async () => {
    const originalAuth = { signUp: sb.auth.signUp };
    const originalRpc = sb.rpc;
    const savedAuthMode = authMode;
    fakeReferralCode = { code: 'ADMIN123', status: 'aktif' }; // tanpa referrer_owner_id
    lastRegCodeUpdate = null;
    let capturedClaimCode = null;
    try {
      sb.rpc = async (name, params) => {
        if (name === 'check_registration_code') return { data: true, error: null };
        if (name === 'get_registration_code_referrer') return { data: fakeReferralCode ? (fakeReferralCode.referrer_owner_id || null) : null, error: null };
        if (name === 'claim_registration_code_and_activate') { capturedClaimCode = params && params.p_code; return { data: true, error: null }; }
        return { data: null, error: null };
      };
      sb.auth.signUp = async () => ({ data: { user: { id: 'new-user-2' }, session: { access_token: 'fake' } }, error: null });
      authMode = 'daftar';
      document.getElementById('authEmail').value = 'paid@example.com';
      document.getElementById('authPassword').value = 'password123';
      document.getElementById('regCodeInput').value = 'ADMIN123';
      document.getElementById('authTosCheck').checked = true;
      try{ localStorage.removeItem('nk_referredBy'); }catch(e){}

      await handleAuthSubmit();

      if (capturedClaimCode !== 'ADMIN123') throw new Error('expected handleAuthSubmit() to call claim_registration_code_and_activate RPC with the admin code, got: ' + capturedClaimCode);
      if (localStorage.getItem('nk_referredBy')) throw new Error('an admin-code signup should NOT set nk_referredBy');
      if (lastRegCodeUpdate !== null) throw new Error('registration_codes should NOT be update()-d directly from the browser (RLS is admin-only) -- claiming must go through the RPC, got update payload: ' + JSON.stringify(lastRegCodeUpdate));
    } finally {
      sb.auth.signUp = originalAuth.signUp;
      sb.rpc = originalRpc;
      authMode = savedAuthMode;
      document.getElementById('authEmail').value = '';
      document.getElementById('authPassword').value = '';
      document.getElementById('regCodeInput').value = '';
      try{ localStorage.removeItem('nk_referredBy'); }catch(e){}
      fakeReferralCode = null;
      lastRegCodeUpdate = null;
    }
  });

  await step('resolveRoleAndInit(): jalur kode pendaftaran pending (signup butuh konfirmasi email dulu) memanggil RPC claim_registration_code_and_activate yang sama', async () => {
    const originalRpc = sb.rpc;
    const originalEnsureApp = ensureAppSubscription;
    const originalInitUserData = initUserData;
    const savedOriginalFrom = sb.from;
    let capturedClaimCode = null;
    try{
      localStorage.setItem('nk_pendingRegCode', 'ADMIN777');
      localStorage.removeItem('nk_pendingReferrer');
      sb.rpc = async (name, params) => {
        if (name === 'claim_registration_code_and_activate') { capturedClaimCode = params && params.p_code; return { data: true, error: null }; }
        return { data: null, error: null };
      };
      ensureAppSubscription = async () => {};
      initUserData = async () => {};
      sb.from = (table) => {
        if (table === 'team_members') {
          const q = { select: () => q, eq: () => q, maybeSingle: () => Promise.resolve({ data: null, error: null }) };
          return q;
        }
        if (table === 'settings') {
          const q = { select: () => q, eq: () => q, maybeSingle: () => Promise.resolve({ data: null, error: null }) };
          return q;
        }
        if (table === 'transactions') {
          const q = { select: () => q, eq: () => q, limit: () => Promise.resolve({ data: [], error: null }) };
          return q;
        }
        return savedOriginalFrom(table);
      };

      await resolveRoleAndInit();

      if (capturedClaimCode !== 'ADMIN777') throw new Error('expected resolveRoleAndInit() to call claim_registration_code_and_activate with the pending code, got: ' + capturedClaimCode);
      if (localStorage.getItem('nk_pendingRegCode')) throw new Error('nk_pendingRegCode should be cleared after being consumed');
    } finally {
      sb.rpc = originalRpc;
      ensureAppSubscription = originalEnsureApp;
      initUserData = originalInitUserData;
      sb.from = savedOriginalFrom;
      localStorage.removeItem('nk_pendingRegCode');
      localStorage.removeItem('nk_pendingReferrer');
      document.getElementById('onboardingScreen').classList.remove('show');
    }
  });

  await step('ensureAppSubscription(): akun baru hasil referral (nk_referredBy di localStorage) disimpan dengan referred_by_owner_id + TETAP status "trial" (bukan dilewati ke "aktif")', async () => {
    const savedOriginalFrom = sb.from;
    let capturedInsert = null;
    try {
      sb.from = (table) => {
        if (table !== 'app_subscriptions') return savedOriginalFrom(table);
        const q = {
          select: () => q, eq: () => q,
          maybeSingle: () => Promise.resolve({ data: null, error: null }), // belum ada baris -> dianggap akun baru
          insert: (row) => { capturedInsert = row; return { select: () => ({ single: () => Promise.resolve({ data: { id:'sub1', ...row }, error: null }) }) }; },
        };
        return q;
      };
      try{ localStorage.setItem('nk_referredBy', 'referrer-owner-2'); }catch(e){}

      await ensureAppSubscription('new-user-3', true);

      if (!capturedInsert || capturedInsert.referred_by_owner_id !== 'referrer-owner-2') throw new Error('expected the inserted app_subscriptions row to include referred_by_owner_id: ' + JSON.stringify(capturedInsert));
      if (capturedInsert.status !== 'trial') throw new Error('a referral signup should still start as a normal "trial" (not skip straight to "aktif"), got status: ' + capturedInsert.status);
      if (localStorage.getItem('nk_referredBy')) throw new Error('nk_referredBy should be cleared from localStorage after being consumed');
    } finally {
      sb.from = savedOriginalFrom;
      try{ localStorage.removeItem('nk_referredBy'); }catch(e){}
    }
  });

  await step('REGRESI KRITIS (audit 9-10 Okt 2026): ensureAppSubscription() TIDAK PERNAH insert status:"aktif" lagi -- bahkan kalau localStorage.nk_paidSignup dipalsukan manual lewat DevTools TANPA pernah lewat RPC klaim kode sama sekali (celah nyata: RLS INSERT app_subscriptions dulu tidak membatasi nilai status sama sekali)', async () => {
    const savedOriginalFrom = sb.from;
    let capturedInsert = null;
    try {
      sb.from = (table) => {
        if (table !== 'app_subscriptions') return savedOriginalFrom(table);
        const q = {
          select: () => q, eq: () => q,
          maybeSingle: () => Promise.resolve({ data: null, error: null }), // belum ada baris -> akun baru
          insert: (row) => { capturedInsert = row; return { select: () => ({ single: () => Promise.resolve({ data: { id:'sub-forged', ...row }, error: null }) }) }; },
        };
        return q;
      };
      try{ localStorage.setItem('nk_paidSignup', '1'); localStorage.removeItem('nk_referredBy'); }catch(e){} // dipalsukan manual, TIDAK lewat RPC apa pun

      await ensureAppSubscription('attacker-owner', true);

      if (!capturedInsert) throw new Error('expected an insert() call to app_subscriptions');
      if (capturedInsert.status !== 'trial') throw new Error('REGRESI KRITIS: ensureAppSubscription() HARUS selalu insert status:"trial", bahkan dengan nk_paidSignup dipalsukan di localStorage -- got status: ' + capturedInsert.status);
      if (capturedInsert.paid_until) throw new Error('REGRESI: baris trial tidak boleh ikut mengirim paid_until');
    } finally {
      sb.from = savedOriginalFrom;
      try{ localStorage.removeItem('nk_paidSignup'); }catch(e){}
    }
  });

  await step('ensureAppSubscription(): REGRESI -- flag nk_referredBy HARUS dibersihkan di SEMUA jalur keluar (bukan cuma jalur insert baru), supaya tidak "nyangkut" dan salah terbaca user lain di device yang sama', async () => {
    const savedOriginalFrom = sb.from;
    const savedAppSubscription = appSubscription; // ensureAppSubscription() mengubah global ini -- WAJIB dikembalikan, kalau tidak test-test lain yang bergantung ke isSubscriptionActive() ikut gagal (paywall).
    try {
      // Kasus 1: isSelf=false (jalur kasir, mengecek app_subscriptions milik OWNER,
      // bukan milik user ini) DENGAN baris yang sudah ada -- flag milik signup
      // user INI sendiri (bukan terkait owner yang dicek) harus tetap dibersihkan.
      sb.from = (table) => {
        if (table !== 'app_subscriptions') return savedOriginalFrom(table);
        const q = { select: () => q, eq: () => q, maybeSingle: () => Promise.resolve({ data: { status:'aktif' }, error: null }) };
        return q;
      };
      try{ localStorage.setItem('nk_referredBy', 'leaked-owner-id'); }catch(e){}
      await ensureAppSubscription('some-other-owner', false);
      if (localStorage.getItem('nk_referredBy')) throw new Error('REGRESI: nk_referredBy harus dibersihkan walau isSelf=false & baris sudah ada (kalau tidak, bisa salah terbaca signup user LAIN di device yang sama)');

      // Kasus 2: isSelf=true tapi baris SUDAH ADA sebelumnya (mis. owner login ulang) -- juga harus bersih.
      sb.from = (table) => {
        if (table !== 'app_subscriptions') return savedOriginalFrom(table);
        const q = { select: () => q, eq: () => q, maybeSingle: () => Promise.resolve({ data: { status:'trial' }, error: null }) };
        return q;
      };
      try{ localStorage.setItem('nk_referredBy', 'leaked-owner-id-2'); }catch(e){}
      await ensureAppSubscription('existing-owner', true);
      if (localStorage.getItem('nk_referredBy')) throw new Error('REGRESI: nk_referredBy harus dibersihkan juga saat isSelf=true tapi baris app_subscriptions sudah ada sebelumnya');
    } finally {
      sb.from = savedOriginalFrom;
      appSubscription = savedAppSubscription;
      try{ localStorage.removeItem('nk_referredBy'); }catch(e){}
    }
  });

  await step('approveRenewalRequest(): setelah mengaktifkan langganan, memanggil RPC apply_referral_bonus_if_pending(p_owner_id) -- titik "pembayaran benar-benar terjadi" buat kredit bonus referral', async () => {
    // app_subscriptions jatuh ke fakeQuery([]) bawaan dispatcher suite. payment_requests
    // HARUS di-override khusus: approveRenewalRequest() sekarang melakukan klaim atomik
    // (update bersyarat status='menunggu' -> 'disetujui', lalu .select()) SEBELUM
    // menyentuh app_subscriptions sama sekali -- kalau hasilnya array kosong (seperti
    // fakeQuery([] default), fungsi berhenti lebih awal (anggap sudah diproses pihak
    // lain) dan RPC referral TIDAK akan pernah terpanggil. Array non-kosong di sini
    // mewakili klaim yang berhasil.
    const originalRpc = sb.rpc;
    const originalFrom = sb.from;
    const savedCache = paymentReqCache.slice();
    try {
      paymentReqCache = [{ id: 'req1', type: 'perpanjangan', owner_id: 'paying-owner-1', wa: '081200000000', nama: 'Toko Uji', plan_days: 30 }];
      let capturedRpcCall = null;
      sb.rpc = async (name, params) => { capturedRpcCall = { name, params }; return { data: null, error: null }; };
      sb.from = (table) => {
        if (table === 'payment_requests') {
          const q = { select: () => q, eq: () => q, in: () => q, order: () => q, limit: () => q, update: () => q,
            single: () => Promise.resolve({ data: { id: 'req1' }, error: null }),
            maybeSingle: () => Promise.resolve({ data: { id: 'req1' }, error: null }),
            then: (resolve) => resolve({ data: [{ id: 'req1' }], error: null }) };
          return q;
        }
        return originalFrom(table);
      };

      await approveRenewalRequest('req1');

      if (!capturedRpcCall || capturedRpcCall.name !== 'apply_referral_bonus_if_pending') throw new Error('expected approveRenewalRequest() to call apply_referral_bonus_if_pending, got: ' + JSON.stringify(capturedRpcCall));
      if (capturedRpcCall.params.p_owner_id !== 'paying-owner-1') throw new Error('RPC should be called with the paying owner\'s id: ' + JSON.stringify(capturedRpcCall.params));
    } finally {
      sb.rpc = originalRpc;
      sb.from = originalFrom;
      paymentReqCache = savedCache;
    }
  });

  await step('approveRenewalRequest(): klaim payment_requests yang gagal (status sudah bukan "menunggu", mis. sudah diproses lebih dulu oleh midtrans-webhook.js) HARUS berhenti SEBELUM menyentuh app_subscriptions -- mencegah race condition memperpanjang paid_until dobel dari 1 pembayaran', async () => {
    const originalFrom = sb.from;
    const originalRpc = sb.rpc;
    const savedCache = paymentReqCache.slice();
    try {
      paymentReqCache = [{ id: 'req-race', type: 'perpanjangan', owner_id: 'owner-race', wa: '081200000000', nama: 'Toko Race', plan_days: 30 }];
      let appSubscriptionsTouched = false;
      let rpcCalled = false;
      sb.rpc = async () => { rpcCalled = true; return { data: null, error: null }; };
      sb.from = (table) => {
        if (table === 'payment_requests') {
          // klaim GAGAL (array kosong) -- tapi chain lain (dipakai loadAdminData() yang
          // ikut terpanggil di akhir approveRenewalRequest()) tetap harus lengkap.
          const q = { select: () => q, eq: () => q, in: () => q, order: () => q, limit: () => q, update: () => q,
            single: () => Promise.resolve({ data: null, error: null }),
            maybeSingle: () => Promise.resolve({ data: null, error: null }),
            then: (resolve) => resolve({ data: [], error: null }) };
          return q;
        }
        if (table === 'app_subscriptions') {
          const q = { select: () => q, eq: () => q, in: () => q, order: () => q, limit: () => q,
            update: () => { appSubscriptionsTouched = true; return q; }, insert: () => { appSubscriptionsTouched = true; return q; },
            single: () => Promise.resolve({ data: null, error: null }),
            maybeSingle: () => Promise.resolve({ data: null, error: null }), then: (resolve) => resolve({ data: null, error: null }) };
          return q;
        }
        return originalFrom(table);
      };

      await approveRenewalRequest('req-race');

      if (appSubscriptionsTouched) throw new Error('REGRESI race condition: app_subscriptions TIDAK BOLEH disentuh kalau klaim payment_requests gagal (sudah diproses pihak lain)');
      if (rpcCalled) throw new Error('RPC bonus referral TIDAK BOLEH dipanggil kalau klaim payment_requests gagal');
    } finally {
      sb.from = originalFrom;
      sb.rpc = originalRpc;
      paymentReqCache = savedCache;
    }
  });

  await step('deletePaymentRequest(): tombol Hapus tampil, batal = tidak menghapus, setuju = delete() berdasarkan id', async () => {
      const originalFrom = sb.from, originalConfirm = window.confirm;
      const savedCache = paymentReqCache.slice(), savedCodes = regCodeCache.slice();
      try {
        paymentReqCache = [{ id: 'preq-del', type: 'daftar', wa: '081200000000', nama: 'Tes Hapus' }];
        renderPaymentReqList();
        if (!document.getElementById('paymentReqList').innerHTML.includes("deletePaymentRequest('preq-del')")) throw new Error('tombol Hapus tidak ada');
        const deleted = [];
        sb.from = (table) => {
          if (table !== 'payment_requests') return originalFrom(table);
          let isDelete = false;
          const q = { select: () => q, order: () => q,
            eq: (col, val) => { if (isDelete) deleted.push(col + '=' + val); return q; },
            delete: () => { isDelete = true; return q; },
            then: (resolve) => resolve({ data: isDelete ? [{ id: 'preq-del' }] : [], error: null }) };
          return q;
        };
        window.confirm = () => false;
        await deletePaymentRequest('preq-del');
        if (deleted.length) throw new Error('terhapus padahal dibatalkan');
        window.confirm = () => true;
        await deletePaymentRequest('preq-del');
        if (deleted.join() !== 'id=preq-del') throw new Error('delete salah: ' + deleted.join());
      } finally {
        sb.from = originalFrom; window.confirm = originalConfirm;
        paymentReqCache = savedCache; regCodeCache = savedCodes;
      }
  });

  await step('REGRESI (audit 9 Okt 2026): approvePaymentRequest()/approveRenewalRequest()/rejectPaymentRequest() HARUS menyimpan processed_by_email (admin mana yang bertindak) -- dulu tidak ada kolom ini, tidak bisa dilacak kalau ada perselisihan approve/tolak dengan >1 admin', async () => {
    const originalFrom = sb.from;
    const originalRpc = sb.rpc;
    const savedUser = currentUser;
    const savedPaymentReqCache = paymentReqCache.slice();
    const savedRegCodeCache = regCodeCache.slice();
    const originalConfirm = window.confirm;
    try {
      currentUser = { email: ADMIN_EMAILS[1] };
      window.confirm = () => true; // rejectPaymentRequest() asks for confirmation first
      sb.rpc = async () => ({ data: null, error: null });
      const capturedUpdates = [];
      sb.from = (table) => {
        if (table === 'payment_requests') {
          const q = { select: () => q, eq: () => q, in: () => q, order: () => q, limit: () => q,
            update: (row) => { capturedUpdates.push(row); return q; },
            single: () => Promise.resolve({ data: { id: 'preq-admin-trace' }, error: null }),
            maybeSingle: () => Promise.resolve({ data: { id: 'preq-admin-trace' }, error: null }),
            then: (resolve) => resolve({ data: [{ id: 'preq-admin-trace' }], error: null }) };
          return q;
        }
        if (table === 'registration_codes') {
          const q = { select: () => q, eq: () => q, in: () => q, order: () => q, limit: () => q, delete: () => q,
            insert: () => q,
            then: (resolve) => resolve({ data: [], error: null }) };
          return q;
        }
        if (table === 'app_subscriptions') {
          const q = { select: () => q, eq: () => q, in: () => q, order: () => q, limit: () => q,
            update: () => q, insert: () => q,
            single: () => Promise.resolve({ data: null, error: null }),
            maybeSingle: () => Promise.resolve({ data: null, error: null }), then: (resolve) => resolve({ data: null, error: null }) };
          return q;
        }
        return originalFrom(table);
      };

      paymentReqCache = [{ id: 'preq-admin-trace', type: 'daftar', wa: '081200000000', nama: 'Toko Trace' }];
      await approvePaymentRequest('preq-admin-trace');
      paymentReqCache = [{ id: 'preq-admin-trace', type: 'perpanjangan', owner_id: 'owner-trace', wa: '081200000000', nama: 'Toko Trace', plan_days: 30 }];
      await approveRenewalRequest('preq-admin-trace');
      await rejectPaymentRequest('preq-admin-trace');

      if (capturedUpdates.length !== 3) throw new Error('expected 3 update() calls (approve biasa, approve perpanjangan, tolak), got ' + capturedUpdates.length);
      capturedUpdates.forEach((row, i) => {
        if (row.processed_by_email !== ADMIN_EMAILS[1]) throw new Error(`update #${i} harus menyertakan processed_by_email admin yang login, got: ` + JSON.stringify(row));
      });
    } finally {
      sb.from = originalFrom;
      sb.rpc = originalRpc;
      currentUser = savedUser;
      window.confirm = originalConfirm;
      paymentReqCache = savedPaymentReqCache;
      regCodeCache = savedRegCodeCache;
    }
  });

  await step('diffTransactionFields() only reports fields that actually changed (scalars, items array, and derived total), leaving unchanged fields out entirely', async () => {
    const before = { nama:'Budi', hp:'0812', tanggal:'2026-08-01', estimasi:'2026-08-02', diskon:0, dp:0, status:'belum', catatan:'', items:[{nama:'Cuci',qty:1,satuan:'kg',harga:7000,subtotal:7000}], total:7000 };
    const after = { ...before, nama:'Budi Santoso', diskon:1000, total:6000, items:[{nama:'Cuci',qty:1,satuan:'kg',harga:7000,subtotal:7000}] };
    const changes = diffTransactionFields(before, after);
    const fields = changes.map(c=>c.field);
    if (!fields.includes('nama') || !fields.includes('diskon') || !fields.includes('total')) throw new Error('expected nama/diskon/total to be reported as changed: ' + JSON.stringify(changes));
    if (fields.includes('hp') || fields.includes('tanggal') || fields.includes('items')) throw new Error('unchanged fields (hp/tanggal/items) should NOT appear in the diff: ' + JSON.stringify(changes));
    const namaChange = changes.find(c=>c.field==='nama');
    if (namaChange.from !== 'Budi' || namaChange.to !== 'Budi Santoso') throw new Error('nama diff should carry the old and new values: ' + JSON.stringify(namaChange));

    const noChanges = diffTransactionFields(before, { ...before });
    if (noChanges.length !== 0) throw new Error('identical before/after should produce an empty diff: ' + JSON.stringify(noChanges));

    const itemsChanged = diffTransactionFields(before, { ...before, items:[{nama:'Cuci Kilat',qty:1,satuan:'kg',harga:9000,subtotal:9000}], total:9000 });
    if (!itemsChanged.some(c=>c.field==='items')) throw new Error('a changed item list should be reported under field "items": ' + JSON.stringify(itemsChanged));
  });

  await step('diffSubscriptionFields() only reports identity/harga fields that actually changed, formatting rupiah fields for display', async () => {
    const before = { nama:'Ani', hp:'0813', paketNama:'Paket Reguler', hargaPaket:100000, hargaLebihKg:5000, kuotaKg:10, tanggalMulai:'2026-08-01', tanggalSelesai:'2026-09-01' };
    const after = { ...before, hargaPaket:120000, kuotaKg:12 };
    const changes = diffSubscriptionFields(before, after);
    const fields = changes.map(c=>c.field);
    if (!fields.includes('hargaPaket') || !fields.includes('kuotaKg')) throw new Error('expected hargaPaket/kuotaKg to be reported as changed: ' + JSON.stringify(changes));
    if (fields.includes('nama') || fields.includes('paketNama')) throw new Error('unchanged fields should NOT appear in the diff: ' + JSON.stringify(changes));
    const hargaChange = changes.find(c=>c.field==='hargaPaket');
    if (hargaChange.from !== 'Rp100.000' || hargaChange.to !== 'Rp120.000') throw new Error('hargaPaket diff should be formatted as rupiah: ' + JSON.stringify(hargaChange));

    const noChanges = diffSubscriptionFields(before, { ...before });
    if (noChanges.length !== 0) throw new Error('identical before/after should produce an empty diff: ' + JSON.stringify(noChanges));
  });

  await step('createSubscription() edit path writes a subscription edit-log entry reflecting the real before/after diff (harga & kuota changed)', async () => {
    const subId = 'sub-edit-test-1';
    const savedSubscriptions = subscriptions, savedCatalog = serviceCatalog, savedEditingId = editingSubscriptionId;
    try {
      subscriptions = [{ id:subId, nama:'Rina', hp:'0812', paketNama:'Paket Reguler', hargaPaket:100000, hargaLebihKg:5000, kuotaKg:10, tanggalMulai:'2026-08-01', tanggalSelesai:'2026-09-01', status:'aktif', statusBayar:'belum', dp:0, lunasAt:null, transactionId:null, terpakai:0, outletId:null }];
      editingSubscriptionId = subId;
      serviceCatalog = [{ id:'paket-reguler', type:'paket', nama:'Paket Reguler', harga:150000, hargaLebihKg:6000, kuotaKg:15 }];
      document.getElementById('subsNama').value = 'Rina';
      document.getElementById('subsHP').value = '0812';
      document.getElementById('subsTanggalMulai').value = '2026-08-01';
      document.getElementById('subsTipe').value = 'bulanan';
      populateSubsPaketSelect(); // isi <option> dari serviceCatalog & auto-pilih paket-nya + isi subsKuota (15), seperti UI aslinya

      // "subscriptions" tidak punya mock stateful (lihat catatan di test lain) — loadSubscriptionsFromDB()
      // dipanggil createSubscription() setelah update, jadi di sini di-stub supaya mengembalikan baris
      // hasil-edit yang sebenarnya, supaya alur logEditHistory()-nya jalan sungguhan, bukan cuma dilewati.
      const originalFrom = sb.from;
      sb.from = (table) => {
        if (table === 'subscriptions') {
          const q = {
            select: () => q, eq: () => q, order: () => q, update: () => q,
            then: (resolve) => resolve({ data: [{ id:subId, nama:'Rina', hp:'0812', paket_nama:'Paket Reguler', harga_paket:150000, harga_lebih_kg:6000, kuota_kg:15, tanggal_mulai:'2026-08-01', tanggal_selesai:'2026-09-01', status:'aktif', status_bayar:'belum', dp:0, lunas_at:null, transaction_id:null, outlet_id:null }], error: null }),
          };
          return q;
        }
        return originalFrom(table);
      };
      try {
        await createSubscription();
      } finally {
        sb.from = originalFrom;
      }

      await openEditHistory('subscription', subId, 'Riwayat Edit Pelanggan');
      const html = document.getElementById('editHistoryList').innerHTML;
      if (!html.includes('Harga Paket') || !html.includes('Rp100.000') || !html.includes('Rp150.000')) throw new Error('subscription edit history should show the real harga change from the DB round-trip: ' + html);
      if (!html.includes('Kuota')) throw new Error('subscription edit history should also show the kuota change: ' + html);
    } finally {
      // Beberapa test lain sesudah ini masih mengandalkan `subscriptions`/`serviceCatalog` bawaan suite
      // (mis. fixture "Sub Outlet A") — pulihkan supaya tidak ikut kepakai/ketiban step berikutnya.
      subscriptions = savedSubscriptions;
      serviceCatalog = savedCatalog;
      editingSubscriptionId = savedEditingId;
    }
  });

  await step('logEditHistory()/openEditHistory() write an edit-log row (skipping when there is nothing to log), scoped per entity_type+entity_id, and render it with editor name, timestamp, and from/to change lines', async () => {
    const savedRole = currentRole, savedEmployeeName = employeeName;
    try {
      currentRole = 'kasir';
      employeeName = 'Sari';
      await logEditHistory('transaction', 'trx-edit-test-1', []); // tidak ada perubahan -> tidak boleh menulis apa pun
      await logEditHistory('transaction', 'trx-edit-test-1', [{ field:'nama', label:'Nama Pelanggan', from:'Budi', to:'Budi Santoso' }]);
      await logEditHistory('subscription', 'trx-edit-test-1', [{ field:'hargaPaket', label:'Harga Paket', from:'Rp100.000', to:'Rp120.000' }]); // entity_type beda, id sama -> tidak boleh tercampur

      await openEditHistory('transaction', 'trx-edit-test-1', 'Riwayat Transaksi');
      let html = document.getElementById('editHistoryList').innerHTML;
      if (!html.includes('Sari')) throw new Error('edit history should show the kasir\'s employeeName as the editor: ' + html);
      if (!html.includes('Nama Pelanggan') || !html.includes('Budi') || !html.includes('Budi Santoso')) throw new Error('edit history should render the field label and from/to values: ' + html);
      if (html.includes('Harga Paket')) throw new Error('a "transaction" entity_type lookup should NOT include a "subscription" log row with the same entity_id: ' + html);
      if (document.getElementById('editHistoryModalTitle').textContent !== 'Riwayat Transaksi') throw new Error('the modal title should reflect the title passed to openEditHistory()');

      currentRole = 'owner';
      await logEditHistory('transaction', 'trx-edit-test-1', [{ field:'diskon', label:'Diskon', from:'0', to:'1000' }]);
      await openEditHistory('transaction', 'trx-edit-test-1', 'Riwayat Transaksi');
      html = document.getElementById('editHistoryList').innerHTML;
      if (!html.includes('Pemilik')) throw new Error('edit history should show "Pemilik" as the editor when currentRole is owner: ' + html);
      if ((html.match(/Diskon/g)||[]).length < 1) throw new Error('the second log entry should also be rendered: ' + html);

      await openEditHistory('transaction', 'trx-with-no-history-at-all', 'Riwayat Transaksi');
      html = document.getElementById('editHistoryList').innerHTML;
      if (!html.includes('Belum ada riwayat edit')) throw new Error('a transaction with no log rows should show the empty-state message: ' + html);
    } finally {
      currentRole = savedRole;
      employeeName = savedEmployeeName;
    }
  });

  await step('REGRESI (audit 9 Okt 2026): openEditHistory() HARUS filter owner_id (defense-in-depth) -- dulu cuma filter entity_type+entity_id, dan ID transaksi/pelanggan paket global bisa ditebak/diiterasi lintas toko', async () => {
    const savedOwner = shopOwnerId;
    try {
      await logEditHistory('transaction', 'trx-cross-tenant-1', [{ field:'nama', label:'Nama Pelanggan', from:'Toko A Lama', to:'Toko A Baru' }]);
      shopOwnerId = 'other-shop-owner';
      await openEditHistory('transaction', 'trx-cross-tenant-1', 'Riwayat Transaksi');
      const html = document.getElementById('editHistoryList').innerHTML;
      if (html.includes('Toko A Lama') || html.includes('Toko A Baru')) throw new Error('REGRESI kebocoran lintas-toko: openEditHistory() menampilkan riwayat edit milik owner lain: ' + html);
      if (!html.includes('Belum ada riwayat edit')) throw new Error('expected the empty-state message when the entity_id matches but owner_id does not: ' + html);
    } finally {
      shopOwnerId = savedOwner;
    }
  });

  await step('openEditHistory() shows a friendly fallback message (not a crash) when the edit_log table is not migrated yet', async () => {
    const originalFrom = sb.from;
    sb.from = (table) => {
      if (table === 'edit_log') {
        const q = { select:()=>q, eq:()=>q, order:()=>q, then:(resolve)=>resolve({ data:null, error:{ message:'relation "edit_log" does not exist' } }) };
        return q;
      }
      return originalFrom(table);
    };
    try {
      await openEditHistory('transaction', 'trx-any-id', 'Riwayat Transaksi');
      const html = document.getElementById('editHistoryList').innerHTML;
      if (!html.includes('belum dimigrasi')) throw new Error('should show a migration hint instead of crashing when the table is missing: ' + html);
    } finally {
      sb.from = originalFrom;
    }
  });

  await step('sanitizeForThermal()/escposBytesFromLines() turn nota lines into safe ESC/POS bytes: emoji/em-dash stripped, ESC @ init present, and align/bold/size commands emitted per line', async () => {
    const cleaned = sanitizeForThermal('🟢 WhatsApp — "Cepat" • Bersih ✓ 081293228520');
    if (/[\u{1F000}-\u{1FFFF}]/u.test(cleaned)) throw new Error('sanitizeForThermal() should strip emoji: ' + cleaned);
    if (cleaned.includes('—') || cleaned.includes('•')) throw new Error('sanitizeForThermal() should replace em-dash/bullet with ASCII: ' + cleaned);
    if (!cleaned.includes('WhatsApp') || !cleaned.includes('081293228520')) throw new Error('sanitizeForThermal() should keep plain ASCII content intact: ' + cleaned);

    const lines = [
      { t: 'Laundry Uji', c:true, b:true, s:12 },
      { t: 'Pelanggan  : Budi', s:9 },
    ];
    const bytes = escposBytesFromLines(lines);
    if (!(bytes instanceof Uint8Array)) throw new Error('escposBytesFromLines() should return a Uint8Array');
    if (bytes[0] !== 0x1B || bytes[1] !== 0x40) throw new Error('escposBytesFromLines() should start with ESC @ (init): ' + Array.from(bytes.slice(0,4)));
    const text = new TextDecoder().decode(bytes);
    if (!text.includes('Laundry Uji') || !text.includes('Pelanggan  : Budi')) throw new Error('escposBytesFromLines() should embed the line text: ' + text);
    // ESC a 1 (rata tengah) untuk baris pertama (c:true) harus muncul sebelum teksnya
    const centerCmdIdx = text.indexOf('\x1B\x61\x01');
    const firstTextIdx = text.indexOf('Laundry Uji');
    if (centerCmdIdx === -1 || centerCmdIdx > firstTextIdx) throw new Error('escposBytesFromLines() should emit ESC a 1 (center align) before a c:true line');
  });

  // REGRESI (21 Okt 2026): user melaporkan hasil cetak Bluetooth "ketebalan
  // font kurang kelihatan terlalu tipis" untuk baris b:true -- ESC E
  // (Emphasized) sendirian efeknya sangat halus di banyak printer thermal
  // clone murah. Ditambahkan GS G (Double-Strike Mode) BARENGAN ESC E setiap
  // kali bold, supaya hasil cetaknya jauh lebih tebal/kontras.
  await step('REGRESI (21 Okt 2026): escposBytesFromLines() mengirim ESC G (Double-Strike) BARENGAN ESC E setiap kali baris bold (b:true), bukan ESC E sendirian -- supaya hasil cetak lebih tebal, dan keduanya dimatikan lagi di akhir', () => {
    const lines = [
      { t: 'Baris Tebal', b:true, s:9 },
      { t: 'Baris Biasa', s:9 },
    ];
    const bytes = escposBytesFromLines(lines);
    const text = new TextDecoder().decode(bytes);
    const boldOnIdx = text.indexOf('\x1B\x45\x01');
    const strikeOnIdx = text.indexOf('\x1B\x47\x01');
    const tebalTextIdx = text.indexOf('Baris Tebal');
    if (boldOnIdx === -1) throw new Error('REGRESI: ESC E 1 (emphasized ON) tidak ditemukan');
    if (strikeOnIdx === -1) throw new Error('REGRESI: ESC G 1 (double-strike ON) tidak ditemukan -- harus dikirim BARENGAN ESC E supaya cetakan tidak tipis');
    if (boldOnIdx > tebalTextIdx || strikeOnIdx > tebalTextIdx) throw new Error('ESC E/ESC G ON harus tampil SEBELUM teks "Baris Tebal": ' + JSON.stringify({boldOnIdx, strikeOnIdx, tebalTextIdx}));
    const biasaTextIdx = text.indexOf('Baris Biasa');
    const boldOffIdx = text.indexOf('\x1B\x45\x00', tebalTextIdx);
    const strikeOffIdx = text.indexOf('\x1B\x47\x00', tebalTextIdx);
    if (boldOffIdx === -1 || boldOffIdx > biasaTextIdx) throw new Error('ESC E harus dimatikan lagi (ESC E 0) sebelum baris biasa (b tidak true)');
    if (strikeOffIdx === -1 || strikeOffIdx > biasaTextIdx) throw new Error('ESC G harus dimatikan lagi (ESC G 0) sebelum baris biasa (b tidak true)');
    // Akhir dokumen juga harus mematikan keduanya (jaga-jaga kalau baris terakhir bold).
    if (!text.endsWith('\x1B\x61\x00\n\n\n') ) throw new Error('urutan penutup (rata kiri + spasi sobek) berubah tak terduga: ' + JSON.stringify(text.slice(-20)));
    const lastBoldOff = text.lastIndexOf('\x1B\x45\x00');
    const lastStrikeOff = text.lastIndexOf('\x1B\x47\x00');
    if (lastBoldOff === -1 || lastStrikeOff === -1) throw new Error('ESC E/ESC G harus tetap dimatikan di akhir dokumen');
  });

  await step('printReceiptBluetooth()/printSubsInvoiceBluetooth()/printUsageNotaBluetooth() degrade gracefully (no throw, no printer connected) when Web Bluetooth is unsupported, as in this headless browser', async () => {
    if (isBluetoothPrintSupported()) throw new Error('test assumes navigator.bluetooth is unavailable in this headless environment');
    const s = subscriptions.find(x=>x.nama==='Sub Outlet A');
    currentSubscriptionId = s.id;
    currentUsageNotaId = null;
    currentBatchUsageIds = null;
    currentUsageList = [{ id:'u-bt-test', subscriptionId: s.id, tanggal:'2026-08-20', type:'layanan_tambahan', layananNama:'Cuci Kilat', qty:1, satuan:'kg', harga:9000, subtotal:9000 }];
    currentUsageNotaId = 'u-bt-test';
    await printReceiptBluetooth(); // baik lewat cabang "tidak ditemukan" maupun lanjut ke printLinesViaBluetooth(), tidak boleh throw
    await printSubsInvoiceBluetooth();
    await printUsageNotaBluetooth();
    if (btPrinterDevice || btPrinterChar) throw new Error('no printer should end up connected when Web Bluetooth is unsupported');
  });

  await step('connectBluetoothPrinter(): sambung ULANG ke device yang SAMA (gatt.connect(), tanpa requestDevice() lagi) kalau cuma BLE-nya sempat putus sendiri; tapi tetap minta pilih ulang lewat requestDevice() kalau device lama sudah tidak terjangkau atau user pakai "Putus Sambungan" manual', async () => {
    const savedDevice = btPrinterDevice, savedServer = btPrinterServer, savedChar = btPrinterChar;
    const originalBluetooth = navigator.bluetooth;
    let requestDeviceCalls = 0;
    let gattConnectFailuresRemaining = 0;
    const writes = [];
    const disconnectListeners = [];
    const char = {
      properties: { writeWithoutResponse: true, write: false },
      writeValueWithoutResponse: async (chunk) => { writes.push(chunk); },
    };
    const service = { getCharacteristics: async () => [char] };
    let connected = false;
    const gatt = {
      get connected() { return connected; },
      connect: async () => {
        if (gattConnectFailuresRemaining > 0) { gattConnectFailuresRemaining--; throw new Error('simulated: device out of range'); }
        connected = true;
        return gatt;
      },
      disconnect: () => { connected = false; },
      // Printer palsu ini cuma punya SATU dari service UUID yang didaftarkan app -- menguji
      // loop pencarian characteristic di connectBluetoothPrinter() ikut tereksekusi beneran.
      getPrimaryService: async (uuid) => {
        if (uuid !== BT_PRINTER_SERVICE_UUIDS[1]) throw new Error('printer palsu ini tidak punya service itu');
        return service;
      },
    };
    const fakeDevice = {
      name: 'Printer Uji',
      gatt,
      addEventListener: (type, cb) => { if (type === 'gattserverdisconnected') disconnectListeners.push(cb); },
    };
    navigator.bluetooth = { requestDevice: async () => { requestDeviceCalls++; return fakeDevice; } };
    btPrinterDevice = null; btPrinterServer = null; btPrinterChar = null;
    try {
      // 1) Sambungan PERTAMA -- belum ada device sebelumnya, harus lewat requestDevice()
      const ok1 = await connectBluetoothPrinter();
      if (!ok1) throw new Error('koneksi pertama ke printer palsu seharusnya berhasil');
      if (requestDeviceCalls !== 1) throw new Error('koneksi pertama harus memanggil requestDevice() tepat sekali, got ' + requestDeviceCalls);
      if (disconnectListeners.length !== 1) throw new Error('harus terpasang persis 1 listener gattserverdisconnected setelah koneksi pertama, got ' + disconnectListeners.length);
      if (btPrinterChar !== char) throw new Error('btPrinterChar harus terisi characteristic hasil penemuan service');

      // 2) Simulasikan printer auto-sleep/putus sendiri (BUKAN "Putus Sambungan" manual
      //    dari user -- itu diuji terpisah di langkah 5)
      connected = false;
      disconnectListeners.forEach(cb => cb());
      if (btPrinterServer !== null || btPrinterChar !== null) throw new Error('setelah gattserverdisconnected, btPrinterServer/btPrinterChar harus dikosongkan lagi');
      if (btPrinterDevice === null) throw new Error('REGRESI: btPrinterDevice TIDAK BOLEH ikut dikosongkan cuma karena BLE-nya putus sendiri (beda dari disconnect manual) -- kalau ikut null, sambung ulang di langkah 3 akan salah jatuh ke requestDevice() lagi');

      // 3) Coba sambung lagi -- harus REUSE device yang sama (device.gatt.connect()), TANPA requestDevice() lagi
      const ok2 = await connectBluetoothPrinter();
      if (!ok2) throw new Error('sambung ulang ke device yang sama seharusnya berhasil');
      if (requestDeviceCalls !== 1) throw new Error('REGRESI: sambung ulang setelah BLE putus sendiri TIDAK BOLEH memunculkan dialog pilih printer lagi (requestDevice()) -- total panggilan requestDevice() jadi ' + requestDeviceCalls + ', harus tetap 1');
      if (disconnectListeners.length !== 1) throw new Error('listener gattserverdisconnected TIDAK BOLEH dipasang dobel saat sambung ulang ke device yang sama (menumpuk jadi dipanggil berkali-kali tiap disconnect berikutnya), got ' + disconnectListeners.length);

      // 4) Simulasikan device lama BENAR-BENAR sudah tidak terjangkau (gatt.connect() gagal) --
      //    harus fallback ke requestDevice() lagi, bukan diam-diam menyerah
      connected = false;
      disconnectListeners.forEach(cb => cb());
      gattConnectFailuresRemaining = 1; // percobaan reconnect ke device LAMA gagal sekali ini saja
      const ok3 = await connectBluetoothPrinter();
      if (!ok3) throw new Error('kalau device lama tidak terjangkau, harus fallback ke requestDevice() dan tetap berhasil, bukan menyerah');
      if (requestDeviceCalls !== 2) throw new Error('kalau reconnect ke device lama gagal, HARUS fallback memanggil requestDevice() lagi, got total panggilan ' + requestDeviceCalls);

      // 5) "Putus Sambungan" manual (tombol di Pengaturan) -- device HARUS ikut dikosongkan,
      //    beda dari auto-sleep di langkah 2 -- connect berikutnya WAJIB lewat requestDevice() lagi
      disconnectBluetoothPrinter();
      if (btPrinterDevice !== null) throw new Error('disconnectBluetoothPrinter() (manual) harus ikut mengosongkan btPrinterDevice, beda dari gattserverdisconnected otomatis');
      const ok4 = await connectBluetoothPrinter();
      if (!ok4) throw new Error('connect lagi setelah "Putus Sambungan" manual seharusnya tetap berhasil');
      if (requestDeviceCalls !== 3) throw new Error('setelah "Putus Sambungan" manual, connect berikutnya HARUS lewat requestDevice() lagi (bukan diam-diam reuse), got total panggilan ' + requestDeviceCalls);

      // 6) Pastikan jalur cetak sungguhan (bukan cuma connect) benar-benar menulis byte ke printer palsu ini
      await printLinesViaBluetooth([{ t: 'Tes cetak', s:9 }]);
      if (writes.length === 0) throw new Error('printLinesViaBluetooth() harus menulis byte ke characteristic printer yang tersambung');
    } finally {
      navigator.bluetooth = originalBluetooth;
      disconnectBluetoothPrinter();
      btPrinterDevice = savedDevice; btPrinterServer = savedServer; btPrinterChar = savedChar;
    }
  });

  await step('REGRESI (audit lanjutan): connectBluetoothPrinter() tidak boleh memunculkan 2 dialog requestDevice() sekaligus kalau dipanggil dobel (tap ganda tombol "Sambungkan Printer"), dan printLinesViaBluetooth() tidak boleh menulis 2 nota BERSAMAAN ke characteristic yang sama (tap ganda "Cetak Bluetooth" sebelum nota pertama selesai terkirim)', async () => {
    const savedDevice = btPrinterDevice, savedServer = btPrinterServer, savedChar = btPrinterChar;
    const originalBluetooth = navigator.bluetooth;
    let requestDeviceCalls = 0;
    const writes = [];
    let writeDelayMs = 0;
    const char = {
      properties: { writeWithoutResponse: true, write: false },
      writeValueWithoutResponse: async (chunk) => {
        if (writeDelayMs) await new Promise(r => setTimeout(r, writeDelayMs));
        writes.push(chunk);
      },
    };
    const service = { getCharacteristics: async () => [char] };
    const gatt = {
      connected: true,
      connect: async () => gatt,
      disconnect: () => {},
      getPrimaryService: async (uuid) => {
        if (uuid !== BT_PRINTER_SERVICE_UUIDS[0]) throw new Error('printer palsu ini tidak punya service itu');
        return service;
      },
    };
    const fakeDevice = { name: 'Printer Uji 2', gatt, addEventListener: () => {} };
    navigator.bluetooth = { requestDevice: async () => { requestDeviceCalls++; return fakeDevice; } };
    try {
      // 1) connectBluetoothPrinter() dipanggil DUA KALI tanpa menunggu yang pertama
      //    (persis simulasi tap ganda) -- harus cuma 1 dialog requestDevice() yang
      //    benar-benar terjadi, panggilan kedua menumpang hasil yang pertama.
      btPrinterDevice = null; btPrinterServer = null; btPrinterChar = null;
      const p1 = connectBluetoothPrinter();
      const p2 = connectBluetoothPrinter();
      const [ok1, ok2] = await Promise.all([p1, p2]);
      if (!ok1 || !ok2) throw new Error('kedua panggilan connectBluetoothPrinter() yang ditumpuk seharusnya sama-sama berhasil');
      if (requestDeviceCalls !== 1) throw new Error('REGRESI: tap ganda tombol Sambungkan Printer TIDAK BOLEH memunculkan requestDevice() dua kali, got ' + requestDeviceCalls);

      // 2) printLinesViaBluetooth() dipanggil DUA KALI tanpa menunggu yang pertama,
      //    printer sudah tersambung -- panggilan kedua harus LANGSUNG ditolak
      //    (bukan ikut menulis byte-nya sendiri bercampur dengan yang pertama).
      writeDelayMs = 20; // beri jarak waktu nyata supaya panggilan kedua pasti masih "di tengah jalan" saat dicoba
      const r1 = printLinesViaBluetooth([{ t: 'Nota A', s:9 }]);
      const r2 = printLinesViaBluetooth([{ t: 'Nota B', s:9 }]);
      const [printOk1, printOk2] = await Promise.all([r1, r2]);
      if (!printOk1) throw new Error('panggilan PERTAMA printLinesViaBluetooth() seharusnya tetap berhasil mencetak');
      if (printOk2) throw new Error('REGRESI: panggilan KEDUA yang ditumpuk SEBELUM yang pertama selesai harus ditolak (return false), bukan ikut mencetak bersamaan -- berisiko nota tercampur di kertas');
      const textAfterFirstBatch = new TextDecoder().decode(concatBytes(writes));
      if (!textAfterFirstBatch.includes('Nota A')) throw new Error('byte yang tertulis seharusnya isi "Nota A" dari panggilan pertama: ' + textAfterFirstBatch);
      if (textAfterFirstBatch.includes('Nota B')) throw new Error('REGRESI: panggilan kedua yang seharusnya ditolak TIDAK BOLEH ikut menulis byte "Nota B" ke printer sama sekali: ' + textAfterFirstBatch);

      // 3) Setelah nota pertama selesai (guard terlepas lagi), cetak baru harus normal lagi
      writeDelayMs = 0;
      const okAfter = await printLinesViaBluetooth([{ t: 'Nota C', s:9 }]);
      if (!okAfter) throw new Error('setelah panggilan pertama selesai, printLinesViaBluetooth() berikutnya harus normal lagi (guard terlepas)');
    } finally {
      navigator.bluetooth = originalBluetooth;
      disconnectBluetoothPrinter();
      btPrinterDevice = savedDevice; btPrinterServer = savedServer; btPrinterChar = savedChar;
    }
  });

  await step('printReceiptViaBrowser()/printSubsInvoiceViaBrowser()/printUsageNotaViaBrowser() render the same nota lines into #printArea and call window.print() — the iPhone/AirPrint fallback since Web Bluetooth is unsupported on Safari', async () => {
    const originalPrint = window.print;
    let printCalls = 0;
    window.print = () => { printCalls++; };
    try {
      const s = subscriptions.find(x=>x.nama==='Sub Outlet A');
      currentSubscriptionId = s.id;
      currentBatchUsageIds = null;
      currentUsageList = [{ id:'u-print-test', subscriptionId: s.id, tanggal:'2026-08-20', type:'layanan_tambahan', layananNama:'Cuci Kilat', qty:1, satuan:'kg', harga:9000, subtotal:9000 }];
      currentUsageNotaId = 'u-print-test';

      printSubsInvoiceViaBrowser();
      let html = document.getElementById('printArea').innerHTML;
      if (!html.includes('Sub Outlet A')) throw new Error('printSubsInvoiceViaBrowser() should render the subscription nota into #printArea: ' + html);

      printUsageNotaViaBrowser();
      html = document.getElementById('printArea').innerHTML;
      if (!html.includes('Cuci Kilat')) throw new Error('printUsageNotaViaBrowser() should render the usage nota into #printArea: ' + html);

      const trxA = transactions.find(t=>t.nama==='Pelanggan Outlet A');
      notaShareTrxId = trxA.id;
      printReceiptViaBrowser();
      html = document.getElementById('printArea').innerHTML;
      if (!html.includes('Pelanggan Outlet A')) throw new Error('printReceiptViaBrowser() should render the regular transaction nota into #printArea: ' + html);

      if (printCalls !== 3) throw new Error('window.print() should be called once per print action, got ' + printCalls);

      // Nama pelanggan mengandung karakter HTML-sensitif harus di-escape, bukan disuntikkan mentah
      const originalNama = trxA.nama;
      trxA.nama = '<script>x</script> & Co';
      printReceiptViaBrowser();
      html = document.getElementById('printArea').innerHTML;
      if (html.includes('<script>x</script>')) throw new Error('printReceiptViaBrowser() must escape HTML in nota text, not inject it raw: ' + html);
      trxA.nama = originalNama;
    } finally {
      window.print = originalPrint;
    }
  });

  await step('toggleAutoNotifySelesai() persists settings.autoNotifySelesai via a settings upsert', async () => {
    await toggleAutoNotifySelesai(true);
    if (settings.autoNotifySelesai !== true) throw new Error('settings.autoNotifySelesai should be true after enabling');
    if (lastSettingsUpsert.auto_notify_selesai !== true) throw new Error('the upsert payload should carry auto_notify_selesai:true: ' + JSON.stringify(lastSettingsUpsert));
    await toggleAutoNotifySelesai(false);
    if (settings.autoNotifySelesai !== false) throw new Error('settings.autoNotifySelesai should be false after disabling');
    if (lastSettingsUpsert.auto_notify_selesai !== false) throw new Error('the upsert payload should carry auto_notify_selesai:false: ' + JSON.stringify(lastSettingsUpsert));
  });

  await step('workDoneNotifTextWA()/sendWorkDoneNotification() build an outlet-aware "sudah selesai" WA message and open it via openWA(), but skip (with a toast) when the customer has no phone on file', async () => {
    const trxA = transactions.find(t=>t.nama==='Pelanggan Outlet A'); // tagged with outletA = Cabang Fatmawati
    const originalHp = trxA.hp;
    const waCalls = [];
    const originalOpenWA = window.openWA;
    window.openWA = (...args) => waCalls.push(args);
    try {
      trxA.hp = '';
      sendWorkDoneNotification(trxA.id, 'trx');
      if (waCalls.length !== 0) throw new Error('sendWorkDoneNotification() should not open WA when the customer has no phone number');

      trxA.hp = '0812999999';
      sendWorkDoneNotification(trxA.id, 'trx');
      if (waCalls.length !== 1) throw new Error('sendWorkDoneNotification() should call openWA() once a phone number exists');
      const [, text, target] = waCalls[0];
      if (target !== 'wa') throw new Error('sendWorkDoneNotification() should default to the plain WhatsApp target, got ' + target);
      if (!text.includes('Pelanggan Outlet A') || !text.includes('SELESAI') || !text.includes('Cabang Fatmawati')) throw new Error('the WA notification text should mention the customer, the SELESAI status, and the outlet name: ' + text);
    } finally {
      window.openWA = originalOpenWA;
      trxA.hp = originalHp;
    }
  });

  await step('setWorkStatus() auto-sends the WA notification only when settings.autoNotifySelesai is on, and workBoardCardHTML() only shows the manual "Kirim Notifikasi" button when it is off', async () => {
    const trxA = transactions.find(t=>t.nama==='Pelanggan Outlet A');
    const originalHp = trxA.hp, originalWs = trxA.workStatus;
    trxA.hp = '0812999999';
    let waCalls = 0;
    const originalOpenWA = window.openWA;
    window.openWA = () => { waCalls++; };
    const cardBase = { id: trxA.id, source:'trx', nama: trxA.nama, layanan:'Cuci', tanggal: trxA.tanggal, estimasi: trxA.estimasi, lunas:false, harga:trxA.total };
    try {
      await toggleAutoNotifySelesai(false);
      trxA.workStatus = 'belum';
      await setWorkStatus(trxA.id, 'selesai', 'trx');
      if (waCalls !== 0) throw new Error('setWorkStatus() should NOT auto-notify when autoNotifySelesai is off');
      let html = workBoardCardHTML({ ...cardBase, workStatus:'selesai' });
      if (!html.includes('Kirim Notifikasi')) throw new Error('the manual "Kirim Notifikasi" button should show on a Selesai card when auto-notify is off: ' + html);

      await toggleAutoNotifySelesai(true);
      trxA.workStatus = 'belum';
      await setWorkStatus(trxA.id, 'selesai', 'trx');
      if (waCalls !== 1) throw new Error('setWorkStatus() should auto-notify exactly once when autoNotifySelesai is on, got ' + waCalls);
      html = workBoardCardHTML({ ...cardBase, workStatus:'selesai' });
      if (html.includes('Kirim Notifikasi')) throw new Error('the manual button should be hidden once auto-notify is on: ' + html);
    } finally {
      window.openWA = originalOpenWA;
      trxA.hp = originalHp;
      trxA.workStatus = originalWs;
      await toggleAutoNotifySelesai(false);
    }
  });

  await step('Pembayaran manual (transfer) selalu menyebut PAKET & JUMLAH transfer di pesan WA maupun catatan yang dilihat admin -- baik untuk perpanjangan (paywallModal/requestRenewal) maupun pendaftaran baru (paymentInfoModal/submitPaymentRequest), dan memakai nomor WA admin yang benar (regresi bug nyata)', async () => {
    const originalOpen = window.open;
    const originalFrom = sb.from;
    const originalShopOwnerId = shopOwnerId;
    const originalSettings = settings;
    const openedUrls = [];
    let capturedInsert = null;
    window.open = (url) => { openedUrls.push(url); return { closed: false }; };
    sb.from = (table) => {
      const q = originalFrom(table);
      if (table === 'payment_requests') {
        const origInsert = q.insert.bind(q);
        q.insert = (row) => { capturedInsert = row; return origInsert(row); };
      }
      return q;
    };
    try {
      // 1. Perpanjangan (sudah login): paywallModal harus punya 4 opsi paket, jumlah
      //    transfer ikut berubah sesuai paket dipilih, dan pesan WA + catatan admin
      //    menyebut paket & harganya -- SEBELUM perbaikan, pesan ini kosong info harga.
      shopOwnerId = 'owner-uji-bayar';
      settings = { shopName: 'Toko Uji Bayar' };
      showPaywallModal();
      if (document.getElementById('paywallPlan').options.length !== 5) throw new Error('dropdown paywallPlan harus berisi 5 pilihan paket (1/3/6/12 bulan + Seumur Hidup)');
      if (document.getElementById('paywallPlan').value !== '12bulan') throw new Error('paket 12 bulan harus tetap default (SENGAJA, lihat CLAUDE.md) -- jangan diubah tanpa diminta');
      document.getElementById('paywallPlan').value = '1bulan';
      updatePlanAmountDisplay('paywallPlan', 'paywallAmount');
      if (!document.getElementById('paywallAmount').textContent.includes('Rp50.000')) throw new Error('jumlah transfer tidak ikut update ke Rp50.000 saat paket diganti ke 1 Bulan: ' + document.getElementById('paywallAmount').textContent);

      await requestRenewal();
      const renewalUrl = decodeURIComponent(openedUrls[openedUrls.length - 1] || '');
      if (!renewalUrl.startsWith('https://wa.me/6285696487884')) throw new Error('link WA konfirmasi perpanjangan harus ke nomor admin 6285696487884, got: ' + renewalUrl);
      if (!renewalUrl.includes('1 Bulan') || !renewalUrl.includes('Rp50.000')) throw new Error('BUG: pesan WA konfirmasi perpanjangan tidak menyebut paket & jumlah transfer sama sekali: ' + renewalUrl);
      if (!capturedInsert || !capturedInsert.catatan.includes('1 Bulan') || !capturedInsert.catatan.includes('Rp50.000')) throw new Error('BUG: catatan payment_requests (perpanjangan) yang dilihat admin tidak menyebut paket & jumlah: ' + JSON.stringify(capturedInsert));
      if (capturedInsert.plan_days !== 30) throw new Error('REGRESI: requestRenewal() harus menyimpan plan_days sesuai paket dipilih (1 Bulan = 30 hari), supaya approveRenewalRequest() tidak salah aktifkan durasi: ' + JSON.stringify(capturedInsert));

      // 2. Pendaftaran baru (belum login): paymentInfoModal SEBELUMNYA tidak punya
      //    pilihan paket sama sekali (bug nyata) -- sekarang harus ada 4 opsi juga,
      //    dan submitPaymentRequest() harus menyebut paket & harga di catatan + WA.
      openedUrls.length = 0;
      capturedInsert = null;
      openPaymentInfo();
      if (document.getElementById('preqPlan').options.length !== 5) throw new Error('BUG: dropdown preqPlan (form Daftar) belum punya 5 pilihan paket (1/3/6/12 bulan + Seumur Hidup)');
      document.getElementById('preqPlan').value = '6bulan';
      updatePlanAmountDisplay('preqPlan', 'preqAmount');
      if (!document.getElementById('preqAmount').textContent.includes('Rp240.000')) throw new Error('jumlah transfer form Daftar tidak update ke Rp240.000 saat pilih 6 Bulan: ' + document.getElementById('preqAmount').textContent);

      document.getElementById('preqNama').value = 'Calon Pelanggan Uji';
      document.getElementById('preqWA').value = '081234500000';
      document.getElementById('preqCatatan').value = '';
      await submitPaymentRequest();
      if (!capturedInsert || !capturedInsert.catatan.includes('6 Bulan') || !capturedInsert.catatan.includes('Rp240.000')) throw new Error('BUG: catatan payment_requests (pendaftaran baru) tidak menyebut paket & jumlah transfer: ' + JSON.stringify(capturedInsert));
      document.getElementById('preqNotifBtn').onclick();
      const regUrl = decodeURIComponent(openedUrls[openedUrls.length - 1] || '');
      if (!regUrl.startsWith('https://wa.me/6285696487884')) throw new Error('link WA konfirmasi pendaftaran harus ke nomor admin 6285696487884, got: ' + regUrl);
      if (!regUrl.includes('6 Bulan') || !regUrl.includes('Rp240.000')) throw new Error('BUG: pesan WA konfirmasi pendaftaran tidak menyebut paket & jumlah transfer: ' + regUrl);
    } finally {
      window.open = originalOpen;
      sb.from = originalFrom;
      shopOwnerId = originalShopOwnerId;
      settings = originalSettings;
      closePaywallModal();
      closePaymentInfo();
    }
  });

  // Regression bug nyata dilaporkan user (screenshot Admin Platform): user mengajukan
  // perpanjangan Paket 12 Bulan, tapi tombol admin selalu berbunyi "Aktifkan 30 Hari"
  // dan approveRenewalRequest() SELALU memaksa 30 hari apa pun paketnya, karena dulu
  // requestRenewal() tidak menyimpan plan_days sama sekali. Sekarang plan_days dibaca
  // (renewalPlanDaysFor()), dengan fallback menebak dari teks catatan untuk baris LAMA
  // yang sudah masuk sebelum perbaikan ini (tidak punya plan_days sama sekali).
  await step('approveRenewalRequest()/renewalPlanDaysFor(): mengaktifkan sesuai plan_days paket yang diajukan (bukan selalu 30 hari), termasuk fallback tebak dari catatan untuk baris lama tanpa plan_days', async () => {
    const originalFrom = sb.from;
    const originalOpen = window.open;
    const originalPaymentReqCache = paymentReqCache;
    const openedUrls = [];
    window.open = (url) => { openedUrls.push(url); return { closed: false }; };
    let subUpdatePayload = null, subInsertPayload = null, reqUpdatePayload = null;
    let fakeSub = null; // belum ada app_subscriptions untuk owner ini
    sb.from = (table) => {
      if (table === 'app_subscriptions') {
        const q = {
          select: () => q, eq: () => q,
          maybeSingle: () => Promise.resolve({ data: fakeSub, error: null }),
          update: (payload) => { subUpdatePayload = payload; return q; },
          insert: (payload) => { subInsertPayload = payload; return q; },
          then: (resolve) => resolve({ data: null, error: null }),
        };
        return q;
      }
      if (table === 'payment_requests') {
        const q = {
          select: () => q, eq: () => q, order: () => q, limit: () => q, in: () => q,
          update: (payload) => { reqUpdatePayload = payload; return q; },
          // Array TIDAK kosong -- mewakili klaim atomik (update bersyarat
          // status='menunggu') yang "berhasil mengenai 1 baris". approveRenewalRequest()
          // sekarang berhenti lebih awal (tanpa menyentuh app_subscriptions) kalau array
          // ini kosong, sebagai pertahanan race condition dengan midtrans-webhook.js --
          // lihat README/komentar di js/05-admin.js.
          then: (resolve) => resolve({ data: [{ id: 1 }], error: null }),
        };
        return q;
      }
      return originalFrom(table);
    };
    try {
      // Kasus 1: baris BARU dengan plan_days tersimpan benar (12 Bulan = 365 hari).
      paymentReqCache = [{ id:'preq-365', nama:'Toko Baru', wa:'0812', owner_id:'owner-365', type:'perpanjangan', catatan:'Perpanjangan langganan aplikasi — Paket 12 Bulan (Rp420.000)', plan_days:365 }];
      if (renewalPlanDaysFor(paymentReqCache[0]) !== 365) throw new Error('renewalPlanDaysFor() harus baca plan_days=365 langsung, got ' + renewalPlanDaysFor(paymentReqCache[0]));
      renderPaymentReqList();
      let html = document.getElementById('paymentReqList').innerHTML;
      if (!html.includes('Aktifkan 365 Hari') && !html.includes('365')) throw new Error('REGRESI: tombol admin harus menyebut 365 Hari (paket 12 Bulan), bukan selalu "30 Hari": ' + html);

      fakeSub = null; subInsertPayload = null; subUpdatePayload = null; reqUpdatePayload = null;
      await approveRenewalRequest('preq-365');
      if (!subInsertPayload) throw new Error('belum ada app_subscriptions sebelumnya -- approveRenewalRequest() harus insert baris baru');
      const daysGranted365 = Math.round((new Date(subInsertPayload.paid_until) - new Date()) / (24*60*60*1000));
      if (daysGranted365 < 364 || daysGranted365 > 365) throw new Error('REGRESI: paket 12 Bulan (plan_days=365) harus mengaktifkan ~365 hari, bukan 30 hari: got ' + daysGranted365 + ' hari, payload=' + JSON.stringify(subInsertPayload));

      // Kasus 2: baris LAMA (sebelum perbaikan ini) tanpa plan_days sama sekali --
      // tetap harus benar 365 hari lewat tebakan dari teks catatan "Paket 12 Bulan".
      paymentReqCache = [{ id:'preq-legacy', nama:'Toko Lama', wa:'0813', owner_id:'owner-legacy', type:'perpanjangan', catatan:'Perpanjangan langganan aplikasi — Paket 12 Bulan (Rp420.000)' }];
      if (renewalPlanDaysFor(paymentReqCache[0]) !== 365) throw new Error('REGRESI: baris lama tanpa plan_days harus tetap ditebak 365 hari dari teks catatan "Paket 12 Bulan", got ' + renewalPlanDaysFor(paymentReqCache[0]));
      renderPaymentReqList();
      html = document.getElementById('paymentReqList').innerHTML;
      if (!html.includes('365')) throw new Error('REGRESI: baris lama tanpa plan_days harus tetap menampilkan 365 Hari di tombolnya (bukan 30): ' + html);

      fakeSub = null; subInsertPayload = null;
      await approveRenewalRequest('preq-legacy');
      const daysGrantedLegacy = Math.round((new Date(subInsertPayload.paid_until) - new Date()) / (24*60*60*1000));
      if (daysGrantedLegacy < 364 || daysGrantedLegacy > 365) throw new Error('REGRESI: baris lama (tebakan dari catatan) harus tetap mengaktifkan ~365 hari, got ' + daysGrantedLegacy);

      // Kasus 3: baris benar-benar tanpa plan_days DAN catatannya tidak menyebut paket
      // apa pun (tidak bisa ditebak) -- harus tetap fallback 30 hari, bukan error/NaN.
      if (renewalPlanDaysFor({ catatan: 'catatan bebas tanpa nama paket' }) !== 30) throw new Error('fallback terakhir harus tetap 30 hari kalau plan_days kosong dan catatan tidak bisa ditebak');

      // Kasus 4: paket BARU "Seumur Hidup" (plan_days=36500) -- tombolnya harus
      // menampilkan "Seumur Hidup", BUKAN angka mentah "36500 Hari" yang tidak
      // enak dibaca admin, dan pesan WA konfirmasi harus bilang SEUMUR HIDUP,
      // bukan tanggal ~100 tahun ke depan yang membingungkan.
      paymentReqCache = [{ id:'preq-lifetime', nama:'Toko Abadi', wa:'0814', owner_id:'owner-lifetime', type:'perpanjangan', catatan:'Perpanjangan langganan aplikasi — Paket Seumur Hidup (Rp1.500.000)', plan_days:36500 }];
      if (renewalPlanDaysFor(paymentReqCache[0]) !== 36500) throw new Error('renewalPlanDaysFor() harus baca plan_days=36500 untuk paket Seumur Hidup, got ' + renewalPlanDaysFor(paymentReqCache[0]));
      if (renewalDurationLabelFor(paymentReqCache[0]) !== 'Seumur Hidup') throw new Error('renewalDurationLabelFor() harus menampilkan "Seumur Hidup", bukan angka hari mentah: ' + renewalDurationLabelFor(paymentReqCache[0]));
      renderPaymentReqList();
      html = document.getElementById('paymentReqList').innerHTML;
      if (!html.includes('Aktifkan Seumur Hidup')) throw new Error('BUG: tombol admin untuk paket Seumur Hidup harus berbunyi "Aktifkan Seumur Hidup", bukan "Aktifkan 36500 Hari": ' + html);
      if (html.includes('36500')) throw new Error('BUG: tombol admin TIDAK BOLEH menampilkan angka mentah "36500" untuk paket Seumur Hidup: ' + html);

      fakeSub = null; subInsertPayload = null; openedUrls.length = 0;
      await approveRenewalRequest('preq-lifetime');
      const daysGrantedLifetime = Math.round((new Date(subInsertPayload.paid_until) - new Date()) / (24*60*60*1000));
      if (daysGrantedLifetime < 36499 || daysGrantedLifetime > 36500) throw new Error('paket Seumur Hidup harus mengaktifkan ~36500 hari, got ' + daysGrantedLifetime);
      const lifetimeWaMsg = decodeURIComponent(openedUrls[openedUrls.length - 1] || '');
      if (!lifetimeWaMsg.includes('SEUMUR HIDUP')) throw new Error('BUG: pesan WA konfirmasi paket Seumur Hidup harus bilang SEUMUR HIDUP, bukan tanggal jauh di masa depan: ' + lifetimeWaMsg);
    } finally {
      sb.from = originalFrom;
      window.open = originalOpen;
      paymentReqCache = originalPaymentReqCache;
      renderPaymentReqList();
    }
  });

  // Regresi bug nyata dilaporkan lewat screenshot: toko dengan paket Seumur Hidup
  // (paid_until ~100 tahun ke depan) menampilkan "Aktif s.d. 08 Okt 2127" di baris
  // "Langganan Aplikasi" (Pengaturan) -- tahun kadaluarsa yang aneh/membingungkan,
  // seharusnya bilang "Seumur Hidup" saja.
  await step('renderSubscriptionBadge(): baris "Langganan Aplikasi" di Pengaturan menampilkan "Seumur Hidup" untuk paket lifetime, bukan tanggal ~100 tahun ke depan', () => {
    const originalAppSubscription = appSubscription;
    try {
      const farFuture = new Date(Date.now() + 36500*24*60*60*1000).toISOString();
      appSubscription = { status:'aktif', paid_until: farFuture };
      renderSubscriptionBadge();
      const txt = document.getElementById('settingsSubStatus').textContent;
      if (!txt.includes('Seumur Hidup')) throw new Error('BUG: paket Seumur Hidup harus menampilkan teks "Seumur Hidup" di baris Langganan Aplikasi, got: ' + txt);
      if (/\d{4}/.test(txt)) throw new Error('BUG: baris Langganan Aplikasi TIDAK BOLEH menampilkan tahun kalender (mis. 2127) untuk paket Seumur Hidup: ' + txt);

      // Langganan aktif BIASA (bukan lifetime) harus tetap menampilkan tanggalnya seperti biasa.
      const normalFuture = new Date(Date.now() + 90*24*60*60*1000).toISOString();
      appSubscription = { status:'aktif', paid_until: normalFuture };
      renderSubscriptionBadge();
      const txtNormal = document.getElementById('settingsSubStatus').textContent;
      if (txtNormal.includes('Seumur Hidup')) throw new Error('BUG: langganan aktif biasa (90 hari) tidak boleh ikut dianggap Seumur Hidup: ' + txtNormal);
      if (!/\d{4}/.test(txtNormal)) throw new Error('langganan aktif biasa harus tetap menampilkan tanggal kalender: ' + txtNormal);
    } finally {
      appSubscription = originalAppSubscription;
      renderSubscriptionBadge();
    }
  });

  await step('computeSubStatusFor(): status aktif/trial/tidak-aktif dihitung sama persis dengan isSubscriptionActive() (aktif=paid_until belum lewat, trial=trial_ends_at belum lewat, selain itu tidak aktif)', () => {
    const future = new Date(Date.now() + 10*24*60*60*1000).toISOString();
    const past = new Date(Date.now() - 5*24*60*60*1000).toISOString();
    let r = computeSubStatusFor({ status:'aktif', paid_until: future });
    if (!r.active || r.statusLabel !== 'Aktif') throw new Error('status aktif dengan paid_until di masa depan harus active=true: ' + JSON.stringify(r));
    r = computeSubStatusFor({ status:'aktif', paid_until: past });
    if (r.active || r.statusLabel !== 'Tidak Aktif') throw new Error('status aktif dengan paid_until sudah lewat harus active=false ("Tidak Aktif"): ' + JSON.stringify(r));
    r = computeSubStatusFor({ status:'trial', trial_ends_at: future });
    if (!r.active || r.statusLabel !== 'Trial') throw new Error('status trial yang belum berakhir harus active=true: ' + JSON.stringify(r));
    r = computeSubStatusFor({ status:'trial', trial_ends_at: past });
    if (r.active || r.statusLabel !== 'Trial Berakhir') throw new Error('status trial yang sudah berakhir harus active=false ("Trial Berakhir"): ' + JSON.stringify(r));
    r = computeSubStatusFor(null);
    if (r.active) throw new Error('tidak ada data sama sekali harus active=false, bukan malah dianggap aktif');

    // Paket Seumur Hidup (plan_days=36500 -> paid_until ~100 tahun ke depan) harus
    // ke-flag isLifetime:true (dideteksi dari jaraknya ke sekarang, bukan dari kolom
    // paket -- app_subscriptions tidak menyimpan paket mana yang dibeli).
    const farFuture = new Date(Date.now() + 36500*24*60*60*1000).toISOString();
    r = computeSubStatusFor({ status:'aktif', paid_until: farFuture });
    if (!r.active || !r.isLifetime) throw new Error('paid_until ~100 tahun ke depan harus ke-flag isLifetime:true: ' + JSON.stringify(r));
    r = computeSubStatusFor({ status:'aktif', paid_until: future });
    if (r.isLifetime) throw new Error('langganan aktif biasa (10 hari lagi) TIDAK BOLEH ke-flag isLifetime:true: ' + JSON.stringify(r));
  });

  // Fitur baru diminta user: Admin Platform harus bisa lihat jumlah langganan aktif,
  // masa berlaku tiap toko, dan daftar toko aktif/tidak aktif -- bukan cuma antrean
  // permintaan pembayaran yang menunggu persetujuan.
  await step('loadAdminSubscriptionsOverview()/renderAdminSubscriptionsOverview(): menampilkan jumlah toko aktif/tidak-aktif/total, plus daftar nama toko + status + tanggal berlakunya masing-masing', async () => {
    const originalFrom = sb.from;
    const futurePaid = new Date(Date.now() + 200*24*60*60*1000).toISOString();
    const pastPaid = new Date(Date.now() - 3*24*60*60*1000).toISOString();
    const futureTrial = new Date(Date.now() + 10*24*60*60*1000).toISOString();
    const lifetimePaid = new Date(Date.now() + 36500*24*60*60*1000).toISOString();
    sb.from = (table) => {
      if (table === 'app_subscriptions') {
        return { select: () => Promise.resolve({ data: [
          { owner_id:'owner-A', status:'aktif', paid_until: futurePaid },
          { owner_id:'owner-B', status:'aktif', paid_until: pastPaid },
          { owner_id:'owner-C', status:'trial', trial_ends_at: futureTrial },
          { owner_id:'owner-D', status:'aktif', paid_until: lifetimePaid },
        ], error: null }) };
      }
      if (table === 'settings') {
        return { select: () => Promise.resolve({ data: [
          { user_id:'owner-A', shop_name:'Toko Aktif Jaya' },
          { user_id:'owner-B', shop_name:'Toko Kadaluarsa' },
          // owner-C SENGAJA tidak dikasih baris settings -- harus tetap tampil dengan nama fallback, bukan hilang dari daftar.
          { user_id:'owner-D', shop_name:'Toko Langganan Abadi' },
        ], error: null }) };
      }
      return originalFrom(table);
    };
    try {
      await loadAdminSubscriptionsOverview();
      if (document.getElementById('adminSubsStatTotal').textContent !== '4') throw new Error('total toko harus 4, got ' + document.getElementById('adminSubsStatTotal').textContent);
      if (document.getElementById('adminSubsStatAktif').textContent !== '3') throw new Error('jumlah aktif harus 3 (owner-A, owner-C trial, owner-D seumur hidup), got ' + document.getElementById('adminSubsStatAktif').textContent);
      if (document.getElementById('adminSubsStatTidakAktif').textContent !== '1') throw new Error('jumlah tidak aktif harus 1 (owner-B, paid_until sudah lewat), got ' + document.getElementById('adminSubsStatTidakAktif').textContent);

      const html = document.getElementById('adminSubsOverview').innerHTML;
      if (!html.includes('Toko Aktif Jaya')) throw new Error('daftar harus menyebut nama toko dari tabel settings: ' + html);
      if (!html.includes('Toko Kadaluarsa')) throw new Error('toko yang TIDAK aktif juga harus tetap muncul di daftar (bukan cuma yang aktif): ' + html);
      if (!html.includes('Toko tanpa nama')) throw new Error('toko tanpa baris settings (owner-C) harus tetap tampil dengan nama fallback, bukan hilang dari daftar: ' + html);
      if (!html.includes('Tidak Aktif')) throw new Error('label "Tidak Aktif" harus tampil untuk Toko Kadaluarsa: ' + html);
      if (!html.includes('Toko Langganan Abadi') || !html.includes('Seumur Hidup')) throw new Error('BUG: toko dengan paid_until ~100 tahun ke depan harus tampil dengan label "Seumur Hidup": ' + html);
      const abadiRowMatch = html.match(/Toko Langganan Abadi[\s\S]*?<\/div>/);
      if (abadiRowMatch && /\d{4}/.test(abadiRowMatch[0].split('Seumur Hidup')[1] || '')) throw new Error('BUG: baris Toko Langganan Abadi tidak boleh menampilkan tahun kalender (mis. 2126), harus "Seumur Hidup" saja: ' + abadiRowMatch[0]);
    } finally {
      sb.from = originalFrom;
    }
  });

  await step('Papan Hapus (bulk): mode "mulai X ke belakang"/"semua" menandai tugas yang cocok jadi "diambil" sekaligus, tanpa mengubah data transaksinya sama sekali', async () => {
    const savedTransactions = transactions;
    const savedOutlets = outlets;
    const savedOutletId = currentOutletId;
    outlets = []; currentOutletId = null;
    const today = todayISO();
    // toISODateLocal(), BUKAN toISOString().slice(0,10): yang terakhir konversi ke UTC dulu dan mundur 1 hari di zona waktu UTC+ (WIB/WITA/WIT) -- tes ini dulu gagal di mesin ber-zona WITA padahal lolos di UTC (lihat komentar toISODateLocal di js/09-utils.js).
    const daysAgo = (n) => { const d = new Date(today+'T00:00:00'); d.setDate(d.getDate()-n); return toISODateLocal(d); };
    transactions = [
      { id:'ph1', kode:'PH1', nama:'Hapus 3 Hari Lalu', hp:'', tanggal: daysAgo(3), estimasi:null, items:[], diskon:0, total:10000, dp:10000, status:'lunas', catatan:'', workStatus:'belum' },
      { id:'ph2', kode:'PH2', nama:'Hapus Kemarin', hp:'', tanggal: daysAgo(1), estimasi:null, items:[], diskon:0, total:10000, dp:10000, status:'lunas', catatan:'', workStatus:'belum' },
      { id:'ph3', kode:'PH3', nama:'Jangan Hapus Hari Ini', hp:'', tanggal: today, estimasi:null, items:[], diskon:0, total:10000, dp:10000, status:'lunas', catatan:'', workStatus:'belum' },
      { id:'ph4', kode:'PH4', nama:'Jangan Hapus Besok', hp:'', tanggal: daysAgo(-1), estimasi:null, items:[], diskon:0, total:10000, dp:10000, status:'lunas', catatan:'', workStatus:'belum' },
    ];
    const originalFrom = sb.from;
    const originalConfirm = window.confirm;
    sb.from = (table) => {
      if (table !== 'transactions') return originalFrom(table);
      const q = { select: () => q, update: () => q, eq: () => Promise.resolve({ error: null }) };
      return q;
    };
    try {
      // "kemarin ke belakang" harus mencakup ph1 (3 hari lalu) dan ph2 (kemarin), TIDAK ph3 (hari ini)/ph4 (besok).
      document.getElementById('papanHapusMode').value = 'kemarin';
      togglePapanHapusCustomFields();
      window.confirm = () => true;
      await confirmPapanHapus();
      if (transactions.find(x=>x.id==='ph1').workStatus !== 'diambil') throw new Error('BUG: 3 hari lalu harus ikut ditandai diambil oleh mode "kemarin ke belakang"');
      if (transactions.find(x=>x.id==='ph2').workStatus !== 'diambil') throw new Error('BUG: kemarin harus ikut ditandai diambil oleh mode "kemarin ke belakang"');
      if (transactions.find(x=>x.id==='ph3').workStatus === 'diambil') throw new Error('BUG: hari ini TIDAK boleh ikut ditandai diambil oleh mode "kemarin ke belakang"');
      if (transactions.find(x=>x.id==='ph4').workStatus === 'diambil') throw new Error('BUG: besok TIDAK boleh ikut ditandai diambil oleh mode "kemarin ke belakang"');
      // Cuma workStatus yang berubah -- status pembayaran/nota TIDAK ikut disentuh.
      if (transactions.find(x=>x.id==='ph1').status !== 'lunas' || transactions.find(x=>x.id==='ph1').total !== 10000) throw new Error('bulk hapus tidak boleh mengubah data transaksi selain workStatus');

      // Membatalkan dialog konfirmasi -- tidak ada apa pun yang berubah.
      document.getElementById('papanHapusMode').value = 'semua';
      window.confirm = () => false;
      await confirmPapanHapus();
      if (transactions.find(x=>x.id==='ph3').workStatus === 'diambil') throw new Error('membatalkan dialog konfirmasi tidak boleh ikut menandai apa pun');

      // "Semua" (dikonfirmasi) menandai sisa tugas yang masih ada di papan (ph3 & ph4; ph1/ph2 sudah "diambil" duluan).
      window.confirm = () => true;
      await confirmPapanHapus();
      if (transactions.find(x=>x.id==='ph3').workStatus !== 'diambil') throw new Error('mode "semua" harus menandai sisa tugas yang masih ada di papan');
      if (transactions.find(x=>x.id==='ph4').workStatus !== 'diambil') throw new Error('mode "semua" harus menandai sisa tugas yang masih ada di papan (termasuk yang estimasinya besok)');
    } finally {
      sb.from = originalFrom;
      window.confirm = originalConfirm;
      transactions = savedTransactions;
      outlets = savedOutlets;
      currentOutletId = savedOutletId;
      document.getElementById('papanHapusMode').value = 'semua';
      document.getElementById('papanHapusCustomFields').style.display = 'none';
    }
  });

  await step('a kasir restricted to one outlet (team_members.outlet_id) is locked to it: loadOutletsFromDB() forces currentOutletId there, switchOutlet() refuses other outlets, and the picker/switcher reflect the lock', async () => {
    const outletA = outlets[0].id, outletB = outlets[1].id;
    const savedRole = currentRole;
    try {
      currentRole = 'kasir';
      kasirOutletId = String(outletB);
      await loadOutletsFromDB();
      if (currentOutletId !== String(outletB)) throw new Error('loadOutletsFromDB() should force currentOutletId to the kasir\'s restricted outlet: ' + currentOutletId);

      switchOutlet(outletA);
      if (currentOutletId !== String(outletB)) throw new Error('switchOutlet() should refuse to move a restricted kasir to another outlet: ' + currentOutletId);

      switchOutlet(outletB);
      if (currentOutletId !== String(outletB)) throw new Error('switchOutlet() to the kasir\'s own restricted outlet should still work');

      renderOutletSwitcherLabel();
      const label = document.getElementById('outletSwitcherLabel').textContent;
      if (!label.includes('🔒')) throw new Error('outlet switcher label should show a lock indicator for a restricted kasir: ' + label);

      document.getElementById('outletPickerModal').classList.remove('show');
      openOutletPicker();
      if (document.getElementById('outletPickerModal').classList.contains('show')) throw new Error('openOutletPicker() should refuse to open the picker for a restricted kasir');
    } finally {
      currentRole = savedRole;
      kasirOutletId = null;
      await loadOutletsFromDB();
    }
  });

  await step('deleteOutlet() removes the outlet without deleting its transactions/expenses (they just become unlinked), and falls back to another outlet if the deleted one was active', async () => {
    const outletA = outlets[0].id, outletB = outlets[1].id;
    switchOutlet(outletA);
    const trxCountBefore = transactions.length;
    const originalConfirm = window.confirm;
    window.confirm = () => true;
    await deleteOutlet(outletA);
    window.confirm = originalConfirm;
    if (outlets.some(o=>String(o.id)===String(outletA))) throw new Error('deleted outlet should be removed from the outlets array');
    if (transactions.length !== trxCountBefore) throw new Error('deleteOutlet() should NOT delete the transactions that were tagged with it');
    if (currentOutletId !== String(outletB)) throw new Error('deleting the active outlet should fall back to another remaining outlet, got ' + currentOutletId);
  });

  await step('renderOmzetTrend() shows a 6-month bar chart ending at the selected reportMonth, using the same omset definition as the daily chart', () => {
    reportOutletFilter = '';
    transactions = [
      { id:'t1', kode:'T1', nama:'A', hp:'', tanggal:'2026-03-05', estimasi:null, items:[], diskon:0, total:1000, dp:1000, status:'lunas', catatan:'' },
      { id:'t2', kode:'T2', nama:'B', hp:'', tanggal:'2026-04-10', estimasi:null, items:[], diskon:0, total:2000, dp:2000, status:'lunas', catatan:'' },
      // 2026-05: sengaja kosong, harus tetap muncul sebagai bar bernilai 0
      { id:'t3', kode:'T3', nama:'C', hp:'', tanggal:'2026-06-01', estimasi:null, items:[], diskon:0, total:2500, dp:0, status:'belum', catatan:'' },
      { id:'t4', kode:'T4', nama:'D', hp:'', tanggal:'2026-06-20', estimasi:null, items:[], diskon:0, total:2500, dp:0, status:'belum', catatan:'' },
      { id:'t5', kode:'T5', nama:'E', hp:'', tanggal:'2026-07-15', estimasi:null, items:[], diskon:0, total:3000, dp:3000, status:'lunas', catatan:'' },
      { id:'t6', kode:'T6', nama:'F', hp:'', tanggal:'2026-08-02', estimasi:null, items:[], diskon:0, total:4000, dp:4000, status:'lunas', catatan:'' },
      { id:'t7', kode:'T7', nama:'G', hp:'', tanggal:'2026-02-28', estimasi:null, items:[], diskon:0, total:99999, dp:0, status:'belum', catatan:'' }, // di luar jendela 6 bulan, harus DIABAIKAN
    ];
    document.getElementById('reportMonth').value = '2026-08';
    renderReport();

    const bars = document.querySelectorAll('#trendChartBars .bar');
    const labels = document.querySelectorAll('#trendChartLabels span');
    if (bars.length !== 6) throw new Error('expected 6 bars (Mar-Agu 2026), got ' + bars.length);
    if (labels.length !== 6) throw new Error('expected 6 month labels, got ' + labels.length);

    const expected = [
      { label: "Mar'26", omzet: 'Rp1.000', compact: '1rb' },
      { label: "Apr'26", omzet: 'Rp2.000', compact: '2rb' },
      { label: "Mei'26", omzet: 'Rp0', compact: '0' },
      { label: "Jun'26", omzet: 'Rp5.000', compact: '5rb' }, // 2500+2500, termasuk transaksi 'belum lunas' -- sama seperti totalOmzet di chart harian
      { label: "Jul'26", omzet: 'Rp3.000', compact: '3rb' },
      { label: "Agu'26", omzet: 'Rp4.000', compact: '4rb' },
    ];
    expected.forEach((exp, i) => {
      if (labels[i].textContent !== exp.label) throw new Error(`bar ${i}: expected label ${exp.label}, got ${labels[i].textContent}`);
      const title = bars[i].getAttribute('title');
      if (!title.includes(exp.omzet)) throw new Error(`bar ${i} (${exp.label}): expected title to include ${exp.omzet}, got "${title}"`);
      // Nominal harus KELIHATAN langsung (bukan cuma di title/hover, yang tidak kepakai di HP).
      const valEl = bars[i].querySelector('.bar-val');
      if (!valEl || valEl.textContent !== exp.compact) throw new Error(`bar ${i} (${exp.label}): expected visible .bar-val "${exp.compact}", got ${valEl && valEl.textContent}`);
    });
    // Rp99.999 dari Feb 2026 (di luar jendela 6 bulan) tidak boleh nyelip ke bar manapun
    bars.forEach((b, i) => { if (b.getAttribute('title').includes('99.999')) throw new Error(`bar ${i} leaked the out-of-window Feb transaction: ${b.getAttribute('title')}`); });
  });

  await step('Appbar: tombol "Keluar" khusus kasir (owner tetap logout lewat Pengaturan -> Keamanan Akun)', () => {
    const appbarButtons = document.querySelectorAll('.appbar .icon-btn');
    const labels = Array.from(appbarButtons).map(b => b.querySelector('.icon-btn-label').textContent);
    if (!labels.includes('Catatan')) throw new Error('tombol Catatan seharusnya ada di appbar, got ' + labels.join(','));
    const catatanBtn = Array.from(appbarButtons).find(b => b.getAttribute('onclick') === 'openCatatan()' || b.querySelector('.icon-btn-label').textContent === 'Catatan');
    if (!catatanBtn) throw new Error('tombol Catatan tidak memanggil openCatatan()');

    const keamananPanel = document.getElementById('settingsSub-keamanan');
    const logoutBtn = keamananPanel.querySelector('button[onclick="handleLogout()"]');
    if (!logoutBtn) throw new Error('tombol handleLogout() seharusnya ada di dalam panel Keamanan Akun');

    const keluarBtn = document.querySelector('.appbar .icon-btn.kasir-only-logout');
    if (!keluarBtn) throw new Error('tombol Keluar khusus kasir seharusnya ada di appbar');
    if (keluarBtn.getAttribute('onclick') !== 'handleLogout()') throw new Error('tombol Keluar appbar seharusnya memanggil handleLogout()');

    currentRole = 'owner';
    applyRoleUI();
    if (getComputedStyle(keluarBtn).display !== 'none') throw new Error('tombol Keluar appbar seharusnya tersembunyi untuk owner (sudah ada di Pengaturan -> Keamanan Akun)');
    const pengaturanBtnOwner = document.querySelector('.appbar .icon-btn.owner-only');
    if (getComputedStyle(pengaturanBtnOwner).display === 'none') throw new Error('tombol Pengaturan seharusnya tampil untuk owner');

    currentRole = 'kasir';
    applyRoleUI();
    if (getComputedStyle(keluarBtn).display === 'none') throw new Error('tombol Keluar appbar seharusnya tampil untuk kasir supaya bisa logout (bug: kasir tidak bisa akses Pengaturan)');
    if (getComputedStyle(pengaturanBtnOwner).display !== 'none') throw new Error('tombol Pengaturan seharusnya tetap tersembunyi untuk kasir');

    currentRole = 'owner';
    applyRoleUI();
  });

  await step('Catatan: grid sampul buku menampilkan judul + tanggal dibuat/diedit, dan create/edit/delete+Urungkan berfungsi', async () => {
    notes = [];
    editingNoteId = null;

    openCatatan();
    if (!document.getElementById('catatanModal').classList.contains('show')) throw new Error('openCatatan() should show the modal');
    if (document.getElementById('catatanHome').style.display === 'none') throw new Error('openCatatan() should land on the grid (home) view');
    if (!document.getElementById('notesGrid').querySelector('.notes-empty')) throw new Error('empty notes should show the "Belum ada catatan" empty state');

    createNewNote();
    if (document.getElementById('catatanEditorView').style.display === 'none') throw new Error('createNewNote() should switch to the editor view');
    if (document.getElementById('noteJudul').value !== '' || document.getElementById('noteIsi').innerHTML !== '') throw new Error('createNewNote() should start with empty fields');

    document.getElementById('noteJudul').value = 'Stok Deterjen';
    document.getElementById('noteIsi').innerHTML = 'Beli deterjen 5kg minggu depan';
    await saveNote();
    if (notes.length !== 1) throw new Error('saveNote() (create) should add exactly one note, got ' + notes.length);
    if (notes[0].judul !== 'Stok Deterjen' || notes[0].isi !== 'Beli deterjen 5kg minggu depan') throw new Error('saveNote() did not persist judul/isi correctly: ' + JSON.stringify(notes[0]));
    if (!notes[0].createdAt || !notes[0].updatedAt) throw new Error('saveNote() should stamp createdAt/updatedAt from the DB round-trip');
    if (document.getElementById('catatanEditorView').style.display === '') throw new Error('saveNote() should close the editor and return to the grid');

    let gridHtml = document.getElementById('notesGrid').innerHTML;
    if (!gridHtml.includes('Stok Deterjen')) throw new Error('grid should show the new note title: ' + gridHtml);
    if (!gridHtml.includes('Dibuat:') || !gridHtml.includes('Diedit:')) throw new Error('each book cover should show Dibuat & Diedit dates: ' + gridHtml);
    const bookCount = document.querySelectorAll('#notesGrid .note-book').length;
    if (bookCount !== 1) throw new Error('expected 1 book cover in the grid, got ' + bookCount);

    const savedId = notes[0].id;
    openNote(savedId);
    if (document.getElementById('noteJudul').value !== 'Stok Deterjen') throw new Error('openNote() should populate the judul field');
    if (!document.getElementById('noteDatesInfo').textContent.includes('Terakhir diedit')) throw new Error('editor should show a "Terakhir diedit" hint when opening an existing note');

    document.getElementById('noteJudul').value = 'Stok Deterjen (revisi)';
    await saveNote();
    if (notes.length !== 1) throw new Error('editing an existing note should NOT create a second note, got ' + notes.length);
    if (notes[0].id !== savedId) throw new Error('editing an existing note should keep the same id, got ' + notes[0].id + ' vs ' + savedId);
    if (notes[0].judul !== 'Stok Deterjen (revisi)') throw new Error('edit should update judul, got ' + notes[0].judul);

    openNote(savedId);
    const originalConfirm = window.confirm;
    window.confirm = () => false;
    await deleteNote();
    if (notes.length !== 1) throw new Error('note should NOT be deleted when confirm() returns false');

    window.confirm = () => true;
    await deleteNote();
    window.confirm = originalConfirm;
    if (notes.length !== 0) throw new Error('note should be deleted after confirming');

    const toast = document.getElementById('toast');
    const undoBtn = toast.querySelector('.toast-action');
    if (!undoBtn || undoBtn.textContent !== 'Urungkan') throw new Error('deleteNote toast missing Urungkan action');
    undoBtn.onclick();
    await new Promise(r => setTimeout(r, 150));
    if (notes.length !== 1 || notes[0].judul !== 'Stok Deterjen (revisi)') throw new Error('Urungkan should restore the deleted note, got ' + JSON.stringify(notes));
  });

  await step('Catatan: format ala OneNote (bold/italic/underline, bullet, penomoran, kotak centang, stabilo) tersimpan sebagai HTML dan status centang ikut tersimpan', async () => {
    notes = [];
    editingNoteId = null;
    createNewNote();
    const ed = document.getElementById('noteIsi');
    ed.innerHTML = 'contoh teks';
    ed.focus();
    const range = document.createRange();
    range.selectNodeContents(ed);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);

    noteFormat('bold');
    if (!/<b>|<strong>/i.test(ed.innerHTML)) throw new Error('noteFormat(bold) should wrap the selection in <b>/<strong>, got: ' + ed.innerHTML);

    ed.innerHTML = 'stabilo ini';
    range.selectNodeContents(ed);
    sel.removeAllRanges();
    sel.addRange(range);
    noteHighlight('#FFF176');
    if (!/background-color/i.test(ed.innerHTML)) throw new Error('noteHighlight() should apply a background-color to the selection, got: ' + ed.innerHTML);

    ed.innerHTML = '';
    ed.focus();
    insertNoteChecklist();
    if (!ed.innerHTML.includes('note-check-line') || !/type="checkbox"/i.test(ed.innerHTML)) throw new Error('insertNoteChecklist() should insert a checkbox line, got: ' + ed.innerHTML);

    const checkbox = ed.querySelector('input[type=checkbox]');
    if (!checkbox) throw new Error('expected a checkbox element inside the editor');
    checkbox.checked = true;
    checkbox.dispatchEvent(new Event('change', { bubbles: true }));
    if (!checkbox.hasAttribute('checked')) throw new Error('handleNoteEditorChange() should sync the checked PROPERTY to the checked ATTRIBUTE (innerHTML serialization only reads the attribute)');

    document.getElementById('noteJudul').value = 'Catatan Format';
    await saveNote();
    if (!notes[0].isi.includes('checked')) throw new Error('saveNote() should persist the checked checkbox state in isi: ' + notes[0].isi);

    const dirty = sanitizeNoteHTML('<img src=x onerror="window.__noteXss=true"><script>window.__noteXss2=true</script><a href="javascript:alert(1)">tautan</a><b onclick="window.__noteXss3=true">tebal</b>');
    if (dirty.includes('onerror') || dirty.includes('<script') || dirty.includes('javascript:') || dirty.includes('onclick')) throw new Error('sanitizeNoteHTML() must strip script tags, on* handlers, and javascript: URLs: ' + dirty);
    if (!dirty.includes('<b') || !dirty.includes('tebal')) throw new Error('sanitizeNoteHTML() should keep allowed formatting tags/text intact: ' + dirty);
    window.__noteXss = false; window.__noteXss2 = false; window.__noteXss3 = false;
    const probe = document.createElement('div');
    probe.innerHTML = dirty;
    document.body.appendChild(probe);
    await new Promise(r => setTimeout(r, 30));
    document.body.removeChild(probe);
    if (window.__noteXss || window.__noteXss2 || window.__noteXss3) throw new Error('sanitized note HTML must not execute any injected script/handler when rendered');
  });

  await step('i18n: t() only translates when currentLang==="en", translateStaticDOM() swaps known text/attributes in place, and pluralization is count-aware', () => {
    const originalLang = currentLang;
    try {
      currentLang = 'id';
      if (t('Simpan') !== 'Simpan') throw new Error('t() should return the Indonesian source string unchanged when currentLang is "id"');

      currentLang = 'en';
      if (t('Simpan') !== 'Save') throw new Error('t("Simpan") should return "Save" when currentLang is "en", got ' + t('Simpan'));
      if (t('some unknown string not in the dictionary') !== 'some unknown string not in the dictionary') throw new Error('t() should fall back to the original string for an unmapped key');

      const probe = document.createElement('div');
      probe.innerHTML = '<label>  Simpan  </label><input placeholder="cth. Budi Santoso"><span>Untranslated Text</span>';
      translateStaticDOM(probe);
      if (probe.querySelector('label').textContent !== '  Save  ') throw new Error('translateStaticDOM() should replace only the trimmed text, preserving surrounding whitespace: ' + JSON.stringify(probe.querySelector('label').textContent));
      if (probe.querySelector('input').getAttribute('placeholder') !== 'e.g. Budi Santoso') throw new Error('translateStaticDOM() should translate the placeholder attribute too');
      if (probe.querySelector('span').textContent !== 'Untranslated Text') throw new Error('translateStaticDOM() must leave text with no dictionary match unchanged');

      // Pluralization: bare dictionary words ("service"/"visit"/"transaction") are singular-by-default in
      // I18N_EN, so count-aware call sites bypass t() with an inline ternary instead (see js/16-riwayat.js,
      // js/08-paket.js, js/18-laporan.js) -- assert the actual rendered output, not just the dictionary.
      outlets = []; currentOutletId = null;
      transactions = [
        { id:'p1', kode:'P1', nama:'Satu', hp:'', tanggal:'2026-08-20', estimasi:null, items:[{nama:'Cuci',qty:1,satuan:'kg',harga:5000,subtotal:5000}], diskon:0, total:5000, dp:5000, status:'lunas', catatan:'' },
        { id:'p2', kode:'P2', nama:'Dua', hp:'', tanggal:'2026-08-21', estimasi:null, items:[{nama:'Cuci',qty:1,satuan:'kg',harga:5000,subtotal:5000},{nama:'Setrika',qty:1,satuan:'kg',harga:3000,subtotal:3000}], diskon:0, total:8000, dp:8000, status:'lunas', catatan:'' },
      ];
      renderHistory();
      const html = document.getElementById('historyList').innerHTML;
      if (!html.includes('1 service') || html.includes('1 services')) throw new Error('a single-item transaction should say "1 service", not "1 services": ' + html);
      if (!html.includes('2 services')) throw new Error('a two-item transaction should say "2 services" (plural), got: ' + html);
    } finally {
      currentLang = originalLang;
    }
  });

  await step('initUserData() restores the tab the user actually ended up on, not a stale pre-load snapshot, when they switch tabs mid-load', async () => {
    switchTab('baru'); // seeds localStorage.nk_lastTab = 'baru' before the slow load starts
    let releaseTransactions;
    const pending = new Promise(resolve => { releaseTransactions = resolve; });
    const originalFrom = sb.from;
    sb.from = (table) => {
      if (table === 'transactions') {
        const q = {
          select: () => q, eq: () => q, in: () => q, order: () => q, update: () => q, insert: () => q, delete: () => q,
          gte: () => q, lt: () => q, range: () => q,
          then: (resolve) => pending.then(() => resolve({ data: [], error: null })),
        };
        return q;
      }
      return originalFrom(table);
    };
    const savedWindowStart = transactionsWindowStart;
    const savedFullyLoaded = transactionsFullyLoaded;
    const initPromise = initUserData();
    await new Promise(r => setTimeout(r, 30)); // let the other 10 parallel loads settle first
    switchTab('papan'); // user taps Daftar Tugas while transactions are still "loading"
    releaseTransactions();
    await initPromise;
    sb.from = originalFrom;
    transactionsWindowStart = savedWindowStart;
    transactionsFullyLoaded = savedFullyLoaded;
    if (currentTabName !== 'papan') throw new Error('initUserData() should not override a tab the user switched to during load, got currentTabName=' + currentTabName);
    if (!document.getElementById('view-papan').classList.contains('active')) throw new Error('view-papan should stay the active view after initUserData() resolves');
    const activeTabBtn = document.querySelector('.tab.active');
    if (!activeTabBtn || activeTabBtn.getAttribute('data-tab') !== 'papan') throw new Error('the Daftar Tugas tab button should stay marked active, got ' + (activeTabBtn && activeTabBtn.getAttribute('data-tab')));
  });

  await step('Rekap Transaksi Pelanggan: menjumlahkan seluruh transaksi reguler 1 nama lintas tanggal berbeda (cocok nama saja, tidak ikut nama lain)', async () => {
    const savedTransactions = transactions;
    const savedOutletId = currentOutletId;
    currentOutletId = null;
    transactions = [
      { id:'rk1', kode:'LND-1001', nama:'Budi Santoso', hp:'081200001111', tanggal:'2026-09-01', estimasi:'', items:[{nama:'Cuci Setrika',qty:3,satuan:'kg',harga:8000,subtotal:24000}], diskon:0, total:24000, dp:24000, status:'lunas', workStatus:'selesai', catatan:'', outletId:null },
      { id:'rk2', kode:'LND-1002', nama:'Budi Santoso', hp:'081200001111', tanggal:'2026-09-05', estimasi:'', items:[{nama:'Cuci Sepatu',qty:1,satuan:'pasang',harga:25000,subtotal:25000}], diskon:0, total:25000, dp:0, status:'belum', workStatus:'belum', catatan:'', outletId:null },
      { id:'rk3', kode:'LND-1003', nama:'Budi Santoso', hp:'081200001111', tanggal:'2026-09-10', estimasi:'', items:[{nama:'Cuci Kilat',qty:2,satuan:'kg',harga:12000,subtotal:24000}], diskon:0, total:24000, dp:10000, status:'belum', workStatus:'belum', catatan:'', outletId:null },
      { id:'rk4', kode:'LND-1004', nama:'Siti Aminah', hp:'081299998888', tanggal:'2026-09-03', estimasi:'', items:[{nama:'Cuci Reguler',qty:2,satuan:'kg',harga:7000,subtotal:14000}], diskon:0, total:14000, dp:14000, status:'lunas', workStatus:'selesai', catatan:'', outletId:null },
    ];
    try {
      // Cari lewat saran autocomplete (ketik sebagian nama -> pilih dari kotak saran)
      openRekapPelanggan();
      document.getElementById('rekapNamaInput').value = 'budi';
      showRekapNamaSuggest();
      const box = document.getElementById('rekapNamaSuggestBox');
      if (!box.classList.contains('show') || !box.innerHTML.includes('Budi Santoso')) throw new Error('saran nama tidak muncul untuk "budi": ' + box.innerHTML);
      selectRekapNamaSuggest(0);

      if (document.getElementById('rekapResultStep').style.display === 'none') throw new Error('hasil rekap seharusnya tampil setelah memilih saran');
      if (document.getElementById('rekapResultNama').textContent !== 'Budi Santoso') throw new Error('nama hasil rekap salah: ' + document.getElementById('rekapResultNama').textContent);
      if (document.getElementById('rekapStTrx').textContent !== '3') throw new Error('jumlah transaksi Budi seharusnya 3 (3 tanggal berbeda), got ' + document.getElementById('rekapStTrx').textContent);
      if (document.getElementById('rekapStTotal').textContent !== rupiah(73000)) throw new Error('Total Keseluruhan salah: ' + document.getElementById('rekapStTotal').textContent);
      if (document.getElementById('rekapStLunas').textContent !== rupiah(34000)) throw new Error('Sudah Dibayar salah (24000 lunas + 0 + 10000 dp): ' + document.getElementById('rekapStLunas').textContent);
      if (document.getElementById('rekapStBelum').textContent !== rupiah(39000)) throw new Error('Belum Dibayar salah: ' + document.getElementById('rekapStBelum').textContent);
      const cards = document.querySelectorAll('#rekapList .trx-card');
      if (cards.length !== 3) throw new Error('daftar rekap seharusnya berisi 3 kartu transaksi, got ' + cards.length);
      if (document.getElementById('rekapList').innerHTML.includes('Siti Aminah')) throw new Error('rekap Budi tidak boleh ikut mencampur transaksi Siti Aminah (nama beda)');
      // Urutan harus ascending by tanggal (01 -> 05 -> 10 Sep), bukan urutan insersi
      const names = Array.from(cards).map(c => c.querySelector('.trx-name').textContent);
      if (names[0] !== '01 Sep 2026' || names[1] !== '05 Sep 2026' || names[2] !== '10 Sep 2026') throw new Error('urutan tanggal di rekap salah: ' + names.join(', '));

      // Nota rekap (WA text) harus merinci tiap transaksi per tanggal + total keseluruhan
      const wa = rekapPelangganTextWA();
      if (!wa.includes('1. 01 Sep 2026') || !wa.includes('2. 05 Sep 2026') || !wa.includes('3. 10 Sep 2026')) throw new Error('teks WA rekap tidak merinci ketiga tanggal: ' + wa);
      if (!wa.includes('Cuci Sepatu') || !wa.includes('Cuci Kilat')) throw new Error('teks WA rekap tidak menyebut nama layanan tiap transaksi: ' + wa);
      if (!wa.includes(rupiah(73000))) throw new Error('teks WA rekap tidak menyebut Total Keseluruhan yang benar: ' + wa);

      // buildNotaCanvas() harus jalan tanpa throw untuk lines versi JPG/PDF-nya (pola sama dengan nota lain)
      const pdfLines = buildRekapPelangganPDFLines();
      const canvas = await buildNotaCanvas(pdfLines, 80);
      if (!canvas || !canvas.width || !canvas.height) throw new Error('buildNotaCanvas() tidak menghasilkan canvas valid untuk rekap pelanggan');

      // Kirim WA: nomor diambil dari transaksi (bukan tabel kontak terpisah)
      const waCalls = [];
      const originalOpenWA = window.openWA;
      window.openWA = (...args) => waCalls.push(args);
      try {
        openRekapPelangganShare();
        sendRekapPelangganWA('wa');
      } finally {
        window.openWA = originalOpenWA;
      }
      if (waCalls.length !== 1) throw new Error('sendRekapPelangganWA() seharusnya memanggil openWA() sekali, got ' + waCalls.length);
      if (waCalls[0][0] !== '6281200001111') throw new Error('nomor WA rekap salah, seharusnya diambil dari transaksi: ' + waCalls[0][0]);
      if (document.getElementById('rekapShareModal').classList.contains('show')) throw new Error('rekapShareModal seharusnya tertutup lagi setelah kirim WA');

      // Cari nama lain dengan 1 transaksi saja -- tidak boleh ikut tercampur Budi
      backToRekapSearch();
      document.getElementById('rekapNamaInput').value = 'Siti Aminah';
      searchRekapPelanggan();
      if (document.getElementById('rekapStTrx').textContent !== '1') throw new Error('Siti Aminah seharusnya cuma 1 transaksi, got ' + document.getElementById('rekapStTrx').textContent);
      if (document.getElementById('rekapStTotal').textContent !== rupiah(14000)) throw new Error('Total Siti Aminah salah: ' + document.getElementById('rekapStTotal').textContent);

      // Nama yang belum pernah bertransaksi -> TETAP tampil sebagai hasil (bukan cuma
      // toast lalu berhenti), dengan daftar kosong + ajakan tambah transaksi baru --
      // supaya nama yang datanya belum ada di database bisa langsung diisi dari sini.
      backToRekapSearch();
      document.getElementById('rekapNamaInput').value = 'Nama Tidak Pernah Ada';
      searchRekapPelanggan();
      if (document.getElementById('rekapResultStep').style.display === 'none') throw new Error('nama yang belum ada transaksinya seharusnya tetap masuk ke hasil (bukan berhenti di pencarian)');
      if (document.getElementById('rekapResultNama').textContent !== 'Nama Tidak Pernah Ada') throw new Error('nama hasil salah untuk pencarian kosong');
      if (document.getElementById('rekapStTrx').textContent !== '0') throw new Error('jumlah transaksi seharusnya 0 untuk nama yang belum ada datanya');
      if (document.getElementById('rekapStTotal').textContent !== rupiah(0)) throw new Error('Total Keseluruhan seharusnya Rp0 untuk nama yang belum ada datanya');
      if (!document.getElementById('rekapList').innerHTML.includes('Tambah Transaksi Baru')) throw new Error('daftar kosong seharusnya mengajak tambah transaksi baru: ' + document.getElementById('rekapList').innerHTML);
      if (document.getElementById('rekapSelectControls').style.display !== 'none') throw new Error('kontrol Semua/Kosongkan seharusnya tersembunyi kalau tidak ada transaksi sama sekali');
      const addBtn = document.querySelector('#rekapResultStep button[onclick="startRekapAddTransaction()"]');
      if (!addBtn) throw new Error('tombol Tambah Transaksi Baru seharusnya selalu ada di hasil rekap');

      closeRekapPelanggan();
    } finally {
      transactions = savedTransactions;
      currentOutletId = savedOutletId;
    }
  });

  await step('Rekap Transaksi Pelanggan: bisa pilih transaksi mana saja yang ikut direkap (centang per baris, Semua/Kosongkan)', async () => {
    const savedTransactions = transactions;
    const savedOutletId = currentOutletId;
    currentOutletId = null;
    transactions = [
      { id:'rs1', kode:'LND-2001', nama:'Dewi Lestari', hp:'081277776666', tanggal:'2026-09-02', estimasi:'', items:[{nama:'Cuci Reguler',qty:2,satuan:'kg',harga:7000,subtotal:14000}], diskon:0, total:14000, dp:14000, status:'lunas', workStatus:'selesai', catatan:'', outletId:null },
      { id:'rs2', kode:'LND-2002', nama:'Dewi Lestari', hp:'081277776666', tanggal:'2026-09-06', estimasi:'', items:[{nama:'Cuci Sepatu',qty:1,satuan:'pasang',harga:20000,subtotal:20000}], diskon:0, total:20000, dp:0, status:'belum', workStatus:'belum', catatan:'', outletId:null },
      { id:'rs3', kode:'LND-2003', nama:'Dewi Lestari', hp:'081277776666', tanggal:'2026-09-12', estimasi:'', items:[{nama:'Cuci Kilat',qty:1,satuan:'kg',harga:12000,subtotal:12000}], diskon:0, total:12000, dp:12000, status:'lunas', workStatus:'selesai', catatan:'', outletId:null },
    ];
    try {
      openRekapPelanggan();
      document.getElementById('rekapNamaInput').value = 'Dewi Lestari';
      searchRekapPelanggan();

      // Default: semua 3 transaksi tercentang
      if (document.getElementById('rekapStTrx').textContent !== '3') throw new Error('default seharusnya semua tercentang (3), got ' + document.getElementById('rekapStTrx').textContent);
      if (document.getElementById('rekapStTotal').textContent !== rupiah(46000)) throw new Error('Total Keseluruhan default (semua tercentang) salah: ' + document.getElementById('rekapStTotal').textContent);
      const checkboxesBefore = document.querySelectorAll('#rekapList input[type="checkbox"]');
      if (checkboxesBefore.length !== 3) throw new Error('seharusnya ada 3 checkbox, got ' + checkboxesBefore.length);
      if (!Array.from(checkboxesBefore).every(cb => cb.checked)) throw new Error('semua checkbox seharusnya tercentang secara default');
      if (document.getElementById('rekapSelectHint').textContent.trim() !== '3 dari 3 transaksi yang ditemukan dipilih') throw new Error('hint seleksi salah: ' + document.getElementById('rekapSelectHint').textContent);

      // Hilangkan centang transaksi ke-2 (LND-2002, belum lunas 20000) lewat toggleRekapTrxSelect()
      toggleRekapTrxSelect('rs2', false);
      if (document.getElementById('rekapStTrx').textContent !== '2') throw new Error('setelah uncheck 1, jumlah terpilih seharusnya 2, got ' + document.getElementById('rekapStTrx').textContent);
      if (document.getElementById('rekapStTotal').textContent !== rupiah(26000)) throw new Error('Total Keseluruhan setelah uncheck LND-2002 salah (14000+12000=26000): ' + document.getElementById('rekapStTotal').textContent);
      if (document.getElementById('rekapStLunas').textContent !== rupiah(26000)) throw new Error('Sudah Dibayar setelah uncheck salah (kedua transaksi terpilih lunas penuh): ' + document.getElementById('rekapStLunas').textContent);
      if (document.getElementById('rekapStBelum').textContent !== rupiah(0)) throw new Error('Belum Dibayar setelah uncheck salah, seharusnya 0: ' + document.getElementById('rekapStBelum').textContent);
      // Baris yang di-uncheck tetap tampil di daftar (bukan dihilangkan), tapi checkbox-nya kosong
      const checkboxesAfterUncheck = document.querySelectorAll('#rekapList input[type="checkbox"]');
      if (checkboxesAfterUncheck.length !== 3) throw new Error('baris yang di-uncheck seharusnya tetap tampil di daftar, bukan hilang');
      if (checkboxesAfterUncheck[1].checked) throw new Error('checkbox transaksi ke-2 seharusnya sudah tidak tercentang');

      // Nota rekap (WA/PDF) hanya berisi transaksi yang MASIH tercentang (LND-2001 & LND-2003), bukan LND-2002
      const wa = rekapPelangganTextWA();
      if (wa.includes('LND-2002') || wa.includes('Cuci Sepatu')) throw new Error('transaksi yang di-uncheck tidak boleh ikut masuk nota rekap: ' + wa);
      if (!wa.includes('LND-2001') || !wa.includes('LND-2003')) throw new Error('transaksi yang masih tercentang harus tetap masuk nota rekap: ' + wa);
      if (!wa.includes(rupiah(26000))) throw new Error('total di nota rekap tidak mengikuti transaksi yang tercentang saja: ' + wa);
      const pdfLines = buildRekapPelangganPDFLines().map(l => l.t).join(' | ');
      if (pdfLines.includes('LND-2002')) throw new Error('versi PDF/JPG rekap juga tidak boleh ikut transaksi yang di-uncheck: ' + pdfLines);

      // Kosongkan semua -> tombol kirim/cetak harus menolak dengan toast, bukan membuka modal share
      deselectAllRekapTrx();
      if (document.getElementById('rekapStTrx').textContent !== '0') throw new Error('setelah Kosongkan, jumlah terpilih seharusnya 0');
      if (document.getElementById('rekapStTotal').textContent !== rupiah(0)) throw new Error('Total Keseluruhan setelah Kosongkan seharusnya Rp0');
      const toastCalls = [];
      const originalShowToast = window.showToast;
      window.showToast = (msg) => toastCalls.push(msg);
      try {
        openRekapPelangganShare();
      } finally {
        window.showToast = originalShowToast;
      }
      if (document.getElementById('rekapShareModal').classList.contains('show')) throw new Error('modal kirim/cetak tidak boleh terbuka saat tidak ada transaksi tercentang');
      if (!toastCalls.some(m => m.includes('Centang minimal satu transaksi'))) throw new Error('seharusnya ada toast peringatan saat kirim tanpa centang apa pun: ' + JSON.stringify(toastCalls));

      // Pilih Semua lagi -> balik ke 3 tercentang, total penuh lagi
      selectAllRekapTrx();
      if (document.getElementById('rekapStTrx').textContent !== '3') throw new Error('setelah Semua, jumlah terpilih seharusnya kembali 3');
      if (document.getElementById('rekapStTotal').textContent !== rupiah(46000)) throw new Error('Total Keseluruhan setelah Semua seharusnya kembali penuh (46000)');

      closeRekapPelanggan();
    } finally {
      transactions = savedTransactions;
      currentOutletId = savedOutletId;
    }
  });

  await step('Rekap Transaksi Pelanggan: keterangan atas nota mencantumkan Pelanggan, Periode (dari transaksi tercentang), dan No. WhatsApp kalau ada', () => {
    const savedTransactions = transactions;
    const savedOutletId = currentOutletId;
    currentOutletId = null;
    try {
      // Kasus ada No. WA + lebih dari 1 tanggal -> Periode berupa rentang
      transactions = [
        { id:'rp1', kode:'LND-3001', nama:'Hendra', hp:'081255554444', tanggal:'2026-09-01', estimasi:'', items:[{nama:'Cuci',qty:1,satuan:'kg',harga:10000,subtotal:10000}], diskon:0, total:10000, dp:10000, status:'lunas', workStatus:'selesai', catatan:'', outletId:null },
        { id:'rp2', kode:'LND-3002', nama:'Hendra', hp:'081255554444', tanggal:'2026-09-08', estimasi:'', items:[{nama:'Setrika',qty:1,satuan:'kg',harga:9000,subtotal:9000}], diskon:0, total:9000, dp:9000, status:'lunas', workStatus:'selesai', catatan:'', outletId:null },
      ];
      openRekapPelanggan();
      document.getElementById('rekapNamaInput').value = 'Hendra';
      searchRekapPelanggan();
      const wa1 = rekapPelangganTextWA();
      if (!wa1.includes('Pelanggan') || !wa1.includes('Hendra')) throw new Error('nota rekap harus menyebut nama pelanggan: ' + wa1);
      if (!wa1.includes('Periode') || !wa1.includes('01 Sep 2026 - 08 Sep 2026')) throw new Error('nota rekap harus menyebut Periode sebagai rentang tanggal transaksi tercentang: ' + wa1);
      if (!wa1.includes('No. WhatsApp') || !wa1.includes('081255554444')) throw new Error('nota rekap harus menyebut No. WhatsApp kalau ada: ' + wa1);
      const pdf1 = buildRekapPelangganPDFLines().map(l => l.t).join(' | ');
      if (!pdf1.includes('Periode') || !pdf1.includes('01 Sep 2026 - 08 Sep 2026')) throw new Error('versi PDF/JPG juga harus menyebut Periode: ' + pdf1);
      if (!pdf1.includes('No. WhatsApp') || !pdf1.includes('081255554444')) throw new Error('versi PDF/JPG juga harus menyebut No. WhatsApp: ' + pdf1);
      closeRekapPelanggan();

      // Kasus TIDAK ada No. WA sama sekali -> baris No. WhatsApp tidak boleh ikut muncul
      transactions = [
        { id:'rp3', kode:'LND-3003', nama:'Wati', hp:'', tanggal:'2026-09-12', estimasi:'', items:[{nama:'Cuci',qty:1,satuan:'kg',harga:10000,subtotal:10000}], diskon:0, total:10000, dp:10000, status:'lunas', workStatus:'selesai', catatan:'', outletId:null },
      ];
      openRekapPelanggan();
      document.getElementById('rekapNamaInput').value = 'Wati';
      searchRekapPelanggan();
      const wa2 = rekapPelangganTextWA();
      if (wa2.includes('No. WhatsApp')) throw new Error('nota rekap TIDAK boleh menyebut No. WhatsApp kalau memang tidak ada nomornya di transaksi manapun: ' + wa2);
      // Cuma 1 tanggal -> Periode tampil sebagai satu tanggal, bukan rentang dengan tanda hubung
      if (!wa2.includes('Periode') || !wa2.includes('12 Sep 2026') || wa2.includes('12 Sep 2026 - 12 Sep 2026')) throw new Error('Periode untuk 1 transaksi seharusnya tanggal tunggal, bukan rentang: ' + wa2);
      closeRekapPelanggan();
    } finally {
      transactions = savedTransactions;
      currentOutletId = savedOutletId;
    }
  });

  await step('Rekap Transaksi Pelanggan: "+ Tambah Transaksi Baru" menyimpan lewat submitTransaction() asli (masuk ke transactions[] seperti transaksi normal), lalu otomatis kembali ke Rekap', async () => {
    const savedTransactions = transactions;
    const savedOutletId = currentOutletId;
    const savedDraftItems = draftItems;
    currentOutletId = null;
    transactions = [];
    try {
      openRekapPelanggan();
      document.getElementById('rekapNamaInput').value = 'Rina Baru';
      searchRekapPelanggan();
      if (document.getElementById('rekapStTrx').textContent !== '0') throw new Error('Rina Baru belum pernah bertransaksi, seharusnya 0');

      startRekapAddTransaction();
      if (rekapReturnPending !== true) throw new Error('rekapReturnPending seharusnya true setelah startRekapAddTransaction()');
      if (document.getElementById('rekapPelangganModal').classList.contains('show')) throw new Error('modal Rekap seharusnya tertutup dulu saat mulai tambah transaksi baru');
      if (currentTabName !== 'baru') throw new Error('startRekapAddTransaction() seharusnya pindah ke tab Transaksi Baru, got ' + currentTabName);
      if (document.getElementById('inNama').value !== 'Rina Baru') throw new Error('nama pelanggan seharusnya sudah terisi otomatis di form Transaksi Baru: ' + document.getElementById('inNama').value);

      // Isi seperti transaksi normal biasa, lalu simpan lewat submitTransaction() ASLI (bukan tiruan)
      document.getElementById('inTanggal').value = '2026-09-15';
      draftItems = [{ nama:'Cuci Setrika', qty:2, satuan:'kg', harga:8000, subtotal:16000 }];
      document.getElementById('inDiskon').value = '0';
      document.getElementById('inDP').value = '16000';
      document.getElementById('inStatus').value = 'lunas';
      await submitTransaction();

      const newTrx = transactions.find(x => x.nama === 'Rina Baru');
      if (!newTrx) throw new Error('transaksi yang ditambahkan dari Rekap seharusnya masuk ke transactions[] persis seperti transaksi normal (ikut Riwayat/Laporan)');
      if (newTrx.total !== 16000) throw new Error('total transaksi baru salah: ' + newTrx.total);
      if (newTrx.tanggal !== '2026-09-15') throw new Error('tanggal transaksi baru salah: ' + newTrx.tanggal);

      if (rekapReturnPending !== false) throw new Error('rekapReturnPending seharusnya sudah dikonsumsi (false) setelah tersimpan');
      if (!document.getElementById('rekapPelangganModal').classList.contains('show')) throw new Error('modal Rekap seharusnya otomatis terbuka lagi setelah transaksi baru tersimpan');
      if (document.getElementById('rekapStTrx').textContent !== '1') throw new Error('Rekap seharusnya langsung menampilkan transaksi yang baru ditambahkan: ' + document.getElementById('rekapStTrx').textContent);
      if (document.getElementById('rekapStTotal').textContent !== rupiah(16000)) throw new Error('Total Rekap setelah tambah transaksi baru salah: ' + document.getElementById('rekapStTotal').textContent);

      closeRekapPelanggan();
    } finally {
      transactions = savedTransactions;
      currentOutletId = savedOutletId;
      draftItems = savedDraftItems;
      rekapReturnPending = false;
    }
  });

  await step('Rekap Transaksi Pelanggan: kelebihan bayar (dp > total) di satu transaksi TIDAK BOLEH menutupi tagihan transaksi lain yang benar-benar belum dibayar (regresi bug nyata)', () => {
    // Skenario asli yang dilaporkan: 1 transaksi belum lunas TANPA dp sama sekali
    // (LND-0067 di dunia nyata), dan 1 transaksi lain yang dp-nya jauh melebihi
    // totalnya sendiri (kelebihan bayar besar). Rumus agregat lama
    // (totalKeseluruhan - sudahDibayar) membuat kelebihan bayar itu "menutupi"
    // tagihan yang sama sekali belum dibayar pada transaksi lain -- Belum Dibayar
    // tampil jauh lebih kecil dari kenyataan. Rumus yang benar (per-transaksi,
    // hanya yang statusnya "belum") tidak boleh ikut kena pengaruh itu.
    const savedTransactions = transactions;
    const savedOutletId = currentOutletId;
    currentOutletId = null;
    transactions = [
      { id:'bug1', kode:'LND-9001', nama:'Abid', hp:'083869942788', tanggal:'2026-09-11', estimasi:'', items:[{nama:'Bed cover',qty:1,satuan:'pcs',harga:81000,subtotal:81000}], diskon:0, total:81000, dp:70500, status:'belum', workStatus:'belum', catatan:'', outletId:null },
      { id:'bug2', kode:'LND-9002', nama:'Abid', hp:'083869942788', tanggal:'2026-09-14', estimasi:'', items:[{nama:'Cuci Sepatu',qty:1,satuan:'pasang',harga:88480,subtotal:88480}], diskon:0, total:88480, dp:0, status:'belum', workStatus:'belum', catatan:'', outletId:null },
      { id:'bug3', kode:'LND-9003', nama:'Abid', hp:'083869942788', tanggal:'2026-09-17', estimasi:'', items:[{nama:'Setrika',qty:1,satuan:'kg',harga:44000,subtotal:44000}], diskon:0, total:44000, dp:132480, status:'lunas', workStatus:'selesai', catatan:'', outletId:null },
    ];
    try {
      openRekapPelanggan();
      document.getElementById('rekapNamaInput').value = 'Abid';
      searchRekapPelanggan();
      // Semua 3 tercentang (default) -- total 81000+88480+44000 = 213480
      if (document.getElementById('rekapStTotal').textContent !== rupiah(213480)) throw new Error('Total Keseluruhan salah: ' + document.getElementById('rekapStTotal').textContent);
      // Sudah Dibayar = jumlah SEMUA dp apa adanya (70500+0+132480=202980) -- ini benar & tidak berubah
      if (document.getElementById('rekapStLunas').textContent !== rupiah(202980)) throw new Error('Sudah Dibayar salah: ' + document.getElementById('rekapStLunas').textContent);
      // Belum Dibayar HARUS dihitung dari LND-9001 (81000-70500=10500) + LND-9002 (88480-0=88480) = 98980,
      // BUKAN cuma 10500 (yang berarti kelebihan bayar LND-9003 salah menutupi tagihan LND-9002)
      if (document.getElementById('rekapStBelum').textContent !== rupiah(98980)) throw new Error('BUG: Belum Dibayar seharusnya Rp98.980 (tagihan LND-9002 yang sama sekali belum dibayar harus tetap kelihatan, tidak boleh tertutupi kelebihan bayar LND-9003 yang tidak berhubungan), got ' + document.getElementById('rekapStBelum').textContent);

      // Nota rekap juga harus konsisten dengan angka yang benar ini
      const wa = rekapPelangganTextWA();
      if (!wa.includes(rupiah(98980))) throw new Error('teks WA rekap tidak menyebut Belum Dibayar yang benar (98980): ' + wa);

      closeRekapPelanggan();
    } finally {
      transactions = savedTransactions;
      currentOutletId = savedOutletId;
    }
  });

  await step('Unduhan: saveToDownloadsGallery()/loadUnduhanList() menyimpan & membaca balik file dari IndexedDB, openUnduhanModal() menampilkannya, deleteUnduhanEntry() menghapusnya', async () => {
    const blob = new Blob(['isi tes'], { type: 'text/plain' });
    await saveToDownloadsGallery(blob, 'tes-unduhan-otomatis.txt');
    const items = await loadUnduhanList();
    if (items.length < 1 || items[0].filename !== 'tes-unduhan-otomatis.txt') throw new Error('saveToDownloadsGallery()/loadUnduhanList() tidak menyimpan entry dengan benar');
    if (!(items[0].blob instanceof Blob)) throw new Error('entry tersimpan tidak membawa blob asli');

    await openUnduhanModal();
    const list = document.getElementById('unduhanList');
    if (!list.querySelector('.item-line')) throw new Error('renderUnduhanList() tidak menampilkan entry yang baru disimpan');
    if (!list.textContent.includes('tes-unduhan-otomatis.txt')) throw new Error('nama file tidak muncul di daftar Unduhan');
    closeUnduhanModal();

    await deleteUnduhanEntry(items[0].id);
    const afterDelete = await loadUnduhanList();
    if (afterDelete.some(it => it.id === items[0].id)) throw new Error('deleteUnduhanEntry() tidak menghapus entry dari IndexedDB');
  });

  await step('Unduhan: arsip backup nota disimpan di perangkat dan dipisahkan per toko', async () => {
    const blobA = new Blob(['nota backup A'], { type:'image/jpeg' });
    const blobB = new Blob(['nota backup B'], { type:'image/jpeg' });
    const ownerA = 'tes-arsip-' + Date.now();
    const ownerB = ownerA + '-lain';
    let idA = '', idB = '';
    const previousOwner = shopOwnerId;
    try{
      const savedA = await saveToDownloadsGallery(blobA, 'nota-arsip-a.jpg', { category:'backup_nota', ownerId:ownerA });
      const savedB = await saveToDownloadsGallery(blobB, 'nota-arsip-b.jpg', { category:'backup_nota', ownerId:ownerB });
      if(!savedA || !savedB) throw new Error('JPG harus tersimpan di galeri lokal');
      const archiveA = await loadUnduhanList('backup_nota', ownerA);
      const archiveB = await loadUnduhanList('backup_nota', ownerB);
      if(archiveA.length !== 1 || archiveA[0].filename !== 'nota-arsip-a.jpg') throw new Error('arsip hanya menampilkan backup toko yang diminta');
      if(archiveB.length !== 1 || archiveB[0].filename !== 'nota-arsip-b.jpg') throw new Error('arsip toko lain harus terpisah');
      idA = archiveA[0].id;
      idB = archiveB[0].id;
      shopOwnerId = ownerA;
      await openUnduhanModal('backup_nota');
      const list = document.getElementById('unduhanList');
      if(!list.textContent.includes('nota-arsip-a.jpg') || list.textContent.includes('nota-arsip-b.jpg')) throw new Error('filter arsip app harus membatasi hasil ke toko aktif');
      await openUnduhanEntry(idA);
      const preview = document.getElementById('unduhanPreview');
      if(!preview || !preview.querySelector('img') || !preview.querySelector('img').src.startsWith('blob:')) throw new Error('JPG backup harus dapat dibuka langsung dalam app');
      closeUnduhanPreview();
    }finally{
      closeUnduhanPreview();
      shopOwnerId = previousOwner;
      closeUnduhanModal();
      if(idA) await deleteUnduhanEntry(idA);
      if(idB) await deleteUnduhanEntry(idB);
    }
  });

  await step('Backup beberapa nota: semua JPG disiapkan dan penulisan folder menyimpan tiap file', async () => {
    const previousFiles = pendingHistoryBackupJPGs;
    const files = [
      { filename:'nota-a.jpg', blob:new Blob(['gambar a'], { type:'image/jpeg' }) },
      { filename:'nota-b.jpg', blob:new Blob(['gambar b'], { type:'image/jpeg' }) }
    ];
    const writes = [];
    try{
      pendingHistoryBackupJPGs = files;
      renderHistoryBackupResult(files);
      const select = document.getElementById('historyBackupFileSelect');
      if(!select || select.options.length !== 2) throw new Error('daftar unduh satu per satu harus memuat semua JPG');
      const directory = {
        async getFileHandle(filename, options){
          if(!options || options.create !== true) throw new Error('file harus dibuat di folder pilihan');
          return {
            async createWritable(){
              return {
                async write(blob){ writes.push({ filename, blob }); },
                async close(){}
              };
            }
          };
        }
      };
      const result = await writeHistoryBackupFilesToFolder(directory, files);
      if(result.saved !== 2 || result.failed !== 0 || writes.length !== 2) throw new Error('semua nota harus ditulis ke folder yang dipilih');
      if(writes[0].filename !== 'nota-a.jpg' || writes[1].filename !== 'nota-b.jpg') throw new Error('nama JPG harus dipertahankan');
    }finally{
      pendingHistoryBackupJPGs = previousFiles;
      renderHistoryBackupResult(previousFiles);
    }
  });

  await step('Unduhan: tombol "Bagikan" ada di tiap baris, dan shareUnduhanEntry() memakai navigator.share() di HP MAUPUN desktop kalau didukung (TIDAK di-gate isMobileDevice() seperti shareOrDownloadNotaImage() -- filenya sudah tersimpan di galeri, jadi tidak butuh fallback simpan), baru unduh biasa kalau Web Share benar-benar tidak didukung', async () => {
    const blob = new Blob(['isi tes share'], { type: 'text/plain' });
    await saveToDownloadsGallery(blob, 'tes-share-unduhan.txt');
    const items = await loadUnduhanList();
    const entryId = items[0].id;

    await openUnduhanModal();
    const list = document.getElementById('unduhanList');
    if (!list.innerHTML.includes(`shareUnduhanEntry('${entryId}')`)) throw new Error('tombol Bagikan (shareUnduhanEntry) tidak ada di baris entry: ' + list.innerHTML);
    closeUnduhanModal();

    const originalCanShare = navigator.canShare;
    const originalShare = navigator.share;
    const originalCreateElement = document.createElement.bind(document);
    let shareCalls = 0;
    let clickedDownloads = [];
    document.createElement = (tag) => {
      const el = originalCreateElement(tag);
      if (tag === 'a') {
        const originalClick = el.click.bind(el);
        el.click = () => { clickedDownloads.push(el.download); originalClick(); };
      }
      return el;
    };
    const setUA = (ua) => Object.defineProperty(navigator, 'userAgent', { value: ua, configurable: true });
    try {
      // HP: Web Share didukung -> harus pakai navigator.share(), TIDAK unduh
      setUA('Mozilla/5.0 (Linux; Android 13; SM-A125F) AppleWebKit/537.36 Chrome/120.0 Mobile Safari/537.36');
      navigator.canShare = () => true;
      navigator.share = async () => { shareCalls++; };
      shareCalls = 0; clickedDownloads = [];
      await shareUnduhanEntry(entryId);
      if (shareCalls !== 1) throw new Error('HP seharusnya memakai navigator.share(), got shareCalls=' + shareCalls);
      if (clickedDownloads.length !== 0) throw new Error('HP seharusnya TIDAK ikut memicu <a download>.click() kalau navigator.share() jalan');

      // Desktop TAPI Web Share didukung (Chrome/Edge Windows modern) -> harus TETAP
      // pakai navigator.share() juga, BUKAN unduh biasa -- ini bug nyata yang dilaporkan
      // user (tombol "Bagikan" di desktop cuma mengunduh ulang, tidak benar-benar share).
      setUA('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36');
      shareCalls = 0; clickedDownloads = [];
      await shareUnduhanEntry(entryId);
      if (shareCalls !== 1) throw new Error('BUG: desktop yang mendukung Web Share API harus tetap pakai navigator.share(), bukan cuma unduh ulang, got shareCalls=' + shareCalls);
      if (clickedDownloads.length !== 0) throw new Error('desktop yang mendukung Web Share seharusnya TIDAK ikut mengunduh ulang: ' + JSON.stringify(clickedDownloads));

      // Desktop DAN Web Share TIDAK didukung sama sekali -> baru fallback unduh biasa
      navigator.canShare = undefined;
      navigator.share = undefined;
      shareCalls = 0; clickedDownloads = [];
      await shareUnduhanEntry(entryId);
      if (clickedDownloads.length !== 1 || clickedDownloads[0] !== 'tes-share-unduhan.txt') throw new Error('kalau Web Share benar-benar tidak didukung, seharusnya fallback unduh biasa dengan nama file asli, got ' + JSON.stringify(clickedDownloads));
    } finally {
      navigator.canShare = originalCanShare;
      navigator.share = originalShare;
      document.createElement = originalCreateElement;
      delete navigator.userAgent;
      await deleteUnduhanEntry(entryId);
    }
  });

  // Fitur baru diminta user: tombol "Unduh Tutorial sebagai PDF" di modal Tutorial.
  // Isinya SENGAJA diambil langsung dari DOM #tutorialModal .tut-item (bukan ditulis
  // ulang di JS) supaya cuma ada 1 sumber teks -- test ini verifikasi jumlah bagian,
  // penomoran otomatis, dan bahwa bagian owner-only ikut disembunyikan untuk kasir.
  await step('downloadTutorialPDF(): isi PDF diambil dari #tutorialModal .tut-item apa adanya, emoji di judul dibersihkan, dan bagian owner-only ikut disembunyikan untuk akun kasir', async () => {
    const originalJspdf = window.jspdf;
    const originalSave = document.body.classList.contains('role-kasir');
    const calls = { texts: [], saved: [] };
    class FakeJsPDF {
      constructor(){ }
      setFont(){ } setFontSize(){ } setTextColor(){ }
      text(str){ calls.texts.push(str); }
      splitTextToSize(str){ return [str]; }
      addPage(){ }
      output(){ return new Blob(['%PDF-fake'], { type:'application/pdf' }); }
      save(filename){ calls.saved.push(filename); }
    }
    window.jspdf = { jsPDF: FakeJsPDF };
    document.body.classList.remove('role-kasir');
    try {
      const totalItemsNormal = document.querySelectorAll('#tutorialModal .tut-item').length;
      const ownerOnlyCount = document.querySelectorAll('#tutorialModal .tut-item.owner-only').length;
      if (ownerOnlyCount === 0) throw new Error('test ini butuh minimal 1 bagian tutorial owner-only untuk diverifikasi -- markup tutorialModal mungkin berubah');

      downloadTutorialPDF();
      if (calls.saved.length !== 1) throw new Error('doc.save() harus dipanggil tepat sekali, got ' + calls.saved.length);
      if (!calls.saved[0].includes('Tutorial')) throw new Error('nama file PDF harus menyebut Tutorial: ' + calls.saved[0]);
      const joined = calls.texts.join(' | ');
      if (/[\u{1F000}-\u{1FFFF}\u{2600}-\u{27BF}]/u.test(joined)) throw new Error('BUG: judul di PDF tidak boleh mengandung emoji mentah (jsPDF helvetica tidak punya glyph-nya): ' + joined);
      const firstHeading = calls.texts.find(s => /^1\. /.test(s));
      if (!firstHeading) throw new Error('bagian tutorial pertama harus diberi nomor urut "1. " dari index loop, bukan dari emoji di teks aslinya: ' + JSON.stringify(calls.texts));
      const normalCallCount = calls.texts.length;

      // Ulang sebagai akun kasir -- bagian owner-only harus ikut dilewati.
      calls.texts.length = 0; calls.saved.length = 0;
      document.body.classList.add('role-kasir');
      downloadTutorialPDF();
      if (calls.saved.length !== 1) throw new Error('doc.save() untuk akun kasir harus tetap dipanggil tepat sekali');
      if (calls.texts.length >= normalCallCount) throw new Error('BUG: PDF untuk akun kasir harus lebih sedikit isinya (bagian owner-only dilewati), got ' + calls.texts.length + ' vs ' + normalCallCount + ' (owner)');
      const totalItemsKasir = totalItemsNormal - ownerOnlyCount;
      if (totalItemsKasir <= 0) throw new Error('skenario test tidak valid -- semua bagian tutorial kebetulan owner-only');
    } finally {
      if (originalJspdf === undefined) delete window.jspdf; else window.jspdf = originalJspdf;
      document.body.classList.toggle('role-kasir', originalSave);
    }
  });

  await step('Autofill: semua input punya autocomplete; kolom cari bukan type text; input dinamis ikut off', async () => {
    const tanpa = [...document.querySelectorAll('input')].filter(i => !i.hasAttribute('autocomplete'));
    if (tanpa.length) throw new Error('BUG: input tanpa autocomplete: ' + tanpa.map(i => i.id || i.placeholder).join(', '));
    const exp = { authEmail:'username', authPassword:'current-password', setPasswordBaru:'new-password', forgotEmail:'email' };
    for (const id in exp) if (document.getElementById(id).getAttribute('autocomplete') !== exp[id]) throw new Error('BUG: autocomplete salah di #' + id);
    for (const id of ['searchInput','subsSearchInput']) if (document.getElementById(id).type !== 'search') throw new Error('#' + id + ' harus type=search');
    const box = document.createElement('div');
    box.innerHTML = '<input id="__dinamis">';
    document.body.appendChild(box);
    await new Promise(r => setTimeout(r, 50));
    const v = document.getElementById('__dinamis').getAttribute('autocomplete');
    box.remove();
    if (v !== 'off') throw new Error('BUG: input dinamis harus otomatis autocomplete=off, dapat: ' + v);
  });

  return out;
});

console.log('--- feature smoke test steps ---');
result.steps.forEach(s => console.log(s));
if (result.errors.length) {
  console.log('--- feature smoke test FAILURES ---');
  result.errors.forEach(e => console.log(e));
}

console.log('--- console/page errors captured throughout ---');
console.log(errors.length ? errors.join('\n') : '(none)');

await browser.close();
process.exit(result.errors.length || 0);
