/* ===================== TAB SWITCH ===================== */
var currentTabName = 'baru';
function switchTab(name){
  currentTabName = name;
  document.querySelectorAll('.view').forEach(v=>v.classList.remove('active'));
  document.querySelectorAll('.tab').forEach(t=>t.classList.remove('active'));
  const map = { baru:'view-baru', riwayat:'view-riwayat', laporan:'view-laporan', nota:'view-nota', paket:'view-paket', pengeluaran:'view-pengeluaran', papan:'view-papan' };
  document.getElementById(map[name]).classList.add('active');
  const tabBtn = document.querySelector('.tab[data-tab="'+name+'"]');
  if(tabBtn){
    tabBtn.classList.add('active');
    // Tab bawah bisa digeser: bawa tab aktif ke tengah supaya selalu terlihat.
    // Dihitung manual (bukan scrollIntoView) agar halaman utama tidak ikut bergulir.
    const bar = tabBtn.parentElement;
    if(bar && bar.scrollWidth > bar.clientWidth){
      try{ bar.scrollTo({ left: tabBtn.offsetLeft - (bar.clientWidth - tabBtn.offsetWidth)/2, behavior:'smooth' }); }catch(e){}
    }
  }
  // Tombol + melayang: hijau (Transaksi Baru) hanya di tab Transaksi & Riwayat,
  // biru muda (Catat Pengeluaran) hanya di tab Pengeluaran. Tab lain tanpa tombol.
  const fabNew = document.getElementById('fabNewTrx');
  const fabExp = document.getElementById('fabNewExp');
  const fabOn = (name==='baru' || name==='riwayat');
  const fabExpOn = (name==='pengeluaran');
  if(fabNew) fabNew.classList.toggle('show', fabOn);
  if(fabExp) fabExp.classList.toggle('show', fabExpOn);
  document.body.classList.toggle('fab-on', fabOn || fabExpOn);
  if(name==='riwayat') renderHistory();
  if(name==='laporan'){ renderReport(); renderLabaRugi(); renderPeringkatPelanggan(); }
  if(name==='paket') renderSubscriptions();
  if(name==='pengeluaran') renderExpenseList();
  if(name==='papan') renderWorkBoard();
  if(['baru','riwayat','paket','laporan','pengeluaran','papan'].includes(name)){
    try{ localStorage.setItem('nk_lastTab', name); }catch(e){}
  }
  if(name==='baru'){
    // Buka tab Transaksi selalu dari atas & siap diketik langsung -- dipanggil
    // baik dari klik tab maupun dari initUserData() saat app baru dibuka.
    window.scrollTo(0,0);
    const inNamaEl = document.getElementById('inNama');
    if(inNamaEl) inNamaEl.focus();
  }
}
/* Tombol + melayang di tab Transaksi & Riwayat: mulai transaksi baru. Dari Riwayat -> pindah
   ke tab Transaksi (switchTab('baru') sudah menggulir ke atas), lalu fokus ke kolom pertama,
   Nama Pelanggan (kolom teks -> keyboard HP muncul sendiri; focusFieldAndOpen() harus
   dipanggil langsung dari ketukan, tanpa await/setTimeout). Kalau form sedang mode Edit,
   keluar dari mode edit dulu supaya yang terbuka formulir kosong -- bukan data transaksi
   lama. Draf biasa (belum disimpan) TIDAK dihapus. */
function fabNewTransaction(){
  if(editingTransactionId){
    resetTransactionForm();
    showToast(t('Edit dibatalkan'));
  }
  switchTab('baru');
  focusFieldAndOpen(document.getElementById('inNama'));
}
/* Navigasi form transaksi baru pakai tombol Enter (keyboard HP/eksternal)
   supaya kasir bisa isi berurutan tanpa ketuk tiap kolom satu-satu. */
function focusOnEnter(currentId, nextId){
  const el = document.getElementById(currentId);
  if(!el) return;
  el.addEventListener('keydown', function(e){
    if(e.key !== 'Enter') return;
    e.preventDefault();
    const nextEl = document.getElementById(nextId);
    if(nextEl) nextEl.focus();
  });
}
focusOnEnter('inNama','inHP');
focusOnEnter('inHP','inTanggal');
focusOnEnter('inTanggal','inEstimasi');
focusOnEnter('inEstimasi','itNama');
focusOnEnter('itNama','itQty');
focusOnEnter('itQty','itSatuan');
focusOnEnter('itSatuan','itHarga');
focusOnEnter('inDiskon','inDP');
focusOnEnter('inDP','inStatus');
focusOnEnter('inStatus','inCatatan');
// Kolom harga adalah yang terakhir di satu baris layanan -- Enter di sini
// langsung menambahkan layanannya (sama seperti klik "+ Tambah Layanan")
// lalu fokus balik ke kolom nama layanan supaya bisa lanjut input baris
// berikutnya tanpa ketuk apa pun.
document.getElementById('itHarga').addEventListener('keydown', function(e){
  if(e.key !== 'Enter') return;
  e.preventDefault();
  addItem();
  document.getElementById('itNama').focus();
});

/* Navigasi PageUp/PageDown (atas-bawah) & Home/End (kanan-kiri) antar kolom
   form Transaksi Baru -- tambahan di luar Enter di atas, buat kasir yang
   pakai keyboard eksternal/numpad supaya bisa lompat ke kolom mana pun
   tanpa harus urut lewat Enter satu-satu. Petanya mengikuti TATA LETAK
   VISUAL form (lihat .row2/.item-row di index.html) -- kalau tata letak
   form berubah, petanya di bawah ini harus ikut disesuaikan manual.
   Home/End SELALU pindah fokus (tidak dicek posisi kursor teks dulu),
   jadi di kolom Catatan (textarea) kedua tombol ini tidak lagi bisa
   dipakai menggeser kursor ke awal/akhir teks -- disengaja, demi
   konsistensi (supaya perilakunya sama di semua kolom, tidak ada kolom
   yang "kadang jadi navigasi, kadang tidak"). */
const TRX_FORM_GRID = [
  ['inNama'],
  ['inHP'],
  ['inTanggal','inEstimasi'],
  ['itNama','itQty','itSatuan','itHarga'],
  ['inDiskon','inDP'],
  ['inStatus'],
  ['inCatatan'],
];
function trxGridPos(id){
  for(let r=0;r<TRX_FORM_GRID.length;r++){
    const c = TRX_FORM_GRID[r].indexOf(id);
    if(c!==-1) return { r, c };
  }
  return null;
}
function trxFocusAt(r, c){
  const row = TRX_FORM_GRID[r];
  if(!row) return;
  const el = document.getElementById(row[Math.min(c, row.length-1)]);
  if(el) el.focus();
}
function trxGridKeyNav(e){
  const pos = trxGridPos(e.target.id);
  if(!pos) return;
  if(e.key==='Home' && pos.c>0){ e.preventDefault(); trxFocusAt(pos.r, pos.c-1); }
  else if(e.key==='End' && pos.c<TRX_FORM_GRID[pos.r].length-1){ e.preventDefault(); trxFocusAt(pos.r, pos.c+1); }
  else if(e.key==='PageUp' && pos.r>0){ e.preventDefault(); trxFocusAt(pos.r-1, pos.c); }
  else if(e.key==='PageDown' && pos.r<TRX_FORM_GRID.length-1){ e.preventDefault(); trxFocusAt(pos.r+1, pos.c); }
}
TRX_FORM_GRID.flat().forEach(id=>{
  const el = document.getElementById(id);
  if(el) el.addEventListener('keydown', trxGridKeyNav);
});

/* ===================== ITEM FORM (transaksi baru) ===================== */
function addItem(){
  const nama = document.getElementById('itNama').value.trim();
  const qty = parseFloat(document.getElementById('itQty').value) || 0;
  const satuan = document.getElementById('itSatuan').value;
  const harga = parseFloat(document.getElementById('itHarga').value) || 0;
  if(!nama || qty<=0 || harga<=0){
    showToast(t('Lengkapi nama, qty, dan harga layanan'));
    return;
  }
  draftItems.push({ nama, qty, satuan, harga, subtotal: qty*harga });
  document.getElementById('itNama').value='';
  document.getElementById('itQty').value='1';
  document.getElementById('itHarga').value='';
  renderDraftItems();
}
function removeItem(idx){
  draftItems.splice(idx,1);
  renderDraftItems();
}
function renderDraftItems(){
  const el = document.getElementById('itemsList');
  if(draftItems.length===0){
    el.innerHTML = `<div style="font-size:12.5px;color:var(--ink-soft);text-align:center;padding:8px 0;">${t('Belum ada layanan ditambahkan')}</div>`;
  } else {
    el.innerHTML = draftItems.map((it,i)=>`
      <div class="item-line">
        <span>${escapeHTML(it.nama)} — ${it.qty} ${escapeHTML(it.satuan)} × ${rupiah(it.harga)}</span>
        <span style="display:flex;align-items:center;gap:8px;">${rupiah(it.subtotal)}
          <button onclick="removeItem(${i})" style="background:none;border:none;color:var(--danger);font-size:15px;cursor:pointer;">✕</button>
        </span>
      </div>`).join('');
  }
  updateTotalPreview();
}
function updateTotalPreview(){
  const subtotal = draftItems.reduce((s,it)=>s+it.subtotal,0);
  const diskon = parseFloat(document.getElementById('inDiskon').value) || 0;
  const total = Math.max(subtotal - diskon, 0);
  document.getElementById('totalPreview').textContent = rupiah(total);
}
document.getElementById('inDiskon').addEventListener('input', updateTotalPreview);
/* Kalau kasir mengedit transaksi yang sebelumnya "Lunas" (dp dipaksa = total
   saat itu) lalu mengganti dropdown Status balik ke "Belum Lunas", field DP
   di form TETAP menunjukkan angka lama itu (editTransaction() memuatnya apa
   adanya) -- kasir yang cuma mengganti status tanpa menghapus DP jadi
   menyimpan kombinasi status=belum + dp=total yang membingungkan. Kalau
   dibiarkan, ini juga bikin auto-promote di submitTransaction() (dp>=total
   -> otomatis Lunas lagi) membalikkan pilihan "Belum Lunas" yang baru saja
   sengaja dipilih. Deteksi & bersihkan DP-nya di sini, sebelum sempat
   tersimpan. */
document.getElementById('inStatus').addEventListener('change', function(){
  if(this.value !== 'belum') return;
  const subtotal = draftItems.reduce((s,it)=>s+it.subtotal,0);
  const diskon = parseFloat(document.getElementById('inDiskon').value) || 0;
  const total = Math.max(subtotal - diskon, 0);
  const dpEl = document.getElementById('inDP');
  const dp = parseFloat(dpEl.value) || 0;
  // Math.round() di kedua sisi -- total/dp bisa punya residu floating-point kecil
  // (mis. dari qty kg desimal berulang: 2.33*8500 = 19805.00000000002) yang bikin
  // perbandingan persis (===) gagal mendeteksi "sebenarnya sama", padahal submitTransaction()
  // (dp>=total di bawah) sudah dibulatkan juga -- harus konsisten, kalau tidak listener ini
  // gagal membersihkan DP padahal auto-promote tetap jalan, membalikkan pilihan "Belum Lunas".
  if(total>0 && Math.round(dp)===Math.round(total)) dpEl.value = '0';
});

/* ===================== SUBMIT TRANSAKSI (tambah / edit) ===================== */
async function submitTransaction(){
  if(!isSubscriptionActive()){ showPaywallModal(); return; }
  const nama = document.getElementById('inNama').value.trim();
  const hp = document.getElementById('inHP').value.trim();
  const tanggal = document.getElementById('inTanggal').value || todayISO();
  const estimasi = document.getElementById('inEstimasi').value || '';
  const diskon = parseFloat(document.getElementById('inDiskon').value) || 0;
  const dp = parseFloat(document.getElementById('inDP').value) || 0;
  let status = document.getElementById('inStatus').value;
  const catatan = document.getElementById('inCatatan').value.trim();

  if(!nama){ showToast(t('Nama pelanggan wajib diisi')); return; }
  if(draftItems.length===0){ showToast(t('Tambahkan minimal satu layanan')); return; }

  /* Kalau transaksi ini dimulai dari "+ Tambah Transaksi Baru" di Rekap
     Transaksi Pelanggan (lihat 22-rekap-pelanggan.js), tandai balik ke sana
     begitu tersimpan -- dibaca di bawah SETELAH validasi lolos (bukan di
     atas) supaya gagal validasi pertama (mis. belum isi layanan) tidak
     langsung membatalkan niat balik ke Rekap begitu user coba simpan lagi.
     Cuma berlaku untuk transaksi BARU, bukan mode edit. */
  const rekapReturnAfterSave = (typeof rekapReturnPending!=='undefined' && rekapReturnPending && !editingTransactionId);
  if(typeof rekapReturnPending!=='undefined') rekapReturnPending = false;

  const subtotal = draftItems.reduce((s,it)=>s+it.subtotal,0);
  const total = Math.max(subtotal - diskon, 0);
  /* Kalau status masih dipilih "Belum Lunas" tapi DP yang diisi sudah menutupi
     (atau melebihi) total tagihan, otomatis tandai Lunas -- supaya tidak ada
     transaksi yang uangnya sudah 100% diterima tapi status-nya "nyangkut" di
     Belum Lunas hanya karena dropdown-nya lupa diganti. Sebelum ini ada, kasus
     itu bikin Laporan/Rekap Transaksi Pelanggan kelihatan aneh: nota bilang
     "Belum Lunas" tapi Sudah Dibayar-nya sudah pas dengan totalnya -- padahal
     keduanya sama-sama benar, cuma status-nya yang ketinggalan. */
  let autoPromotedToLunas = false;
  if(status==='belum' && total>0 && Math.round(dp)>=Math.round(total)){
    status = 'lunas';
    autoPromotedToLunas = true;
  }
  /* DP di sini HANYA uang muka sungguhan yang diketik kasir -- disimpan apa
     adanya, TIDAK dipaksa/disamakan dengan total cuma karena status "Lunas"
     dipilih. Kalau dipaksa (perilaku lama), field DP di form Edit jadi
     menampilkan angka yang kasir tidak pernah ketik sendiri untuk transaksi
     yang cuma dibayar tunai penuh biasa -- membingungkan. "Kas yang diterima"
     untuk transaksi Lunas dihitung nanti di trxCashReceived() (Math.max(dp,
     total)) saat menampilkan Laporan, bukan dipaksakan ke data tersimpan. */

  if(editingTransactionId){
    const before = transactions.find(t=>t.id===editingTransactionId);
    const beforeSnapshot = before ? {...before} : null;
    /* lunas_at (lihat README, Laporan "Kas Masuk Bulan Ini") -- HANYA diisi
       tanggal HARI INI kalau status BARU jadi 'lunas' sementara sebelumnya
       BUKAN (transisi belum->lunas lewat form Edit, sama seperti toggleLunas()).
       Kalau sudah lunas sebelum & tetap lunas, lunasAt lama dipertahankan
       APA ADANYA (tidak boleh ikut ketimpa tanggal hari ini tiap kali nota
       diedit). Kalau statusnya balik jadi 'belum' lewat Edit, lunas_at
       dikosongkan lagi -- nota itu dianggap belum pernah benar-benar lunas. */
    const lunasAt = status==='lunas'
      ? (before && before.status==='lunas' ? before.lunasAt : todayISO())
      : null;
    const { data, error } = await sb.from('transactions').update({
      nama, hp, tanggal, estimasi: estimasi || null,
      items: draftItems.slice(), diskon, total, dp, status, catatan, lunas_at: lunasAt
    }).eq('id', editingTransactionId).select().single();
    if(error){ showToast(t('Gagal memperbarui transaksi')); return; }
    const idx = transactions.findIndex(t=>t.id===editingTransactionId);
    const trx = {
      id: data.id, kode: data.kode, nama: data.nama, hp: data.hp,
      tanggal: data.tanggal, estimasi: data.estimasi, items: data.items,
      diskon: Number(data.diskon), total: Number(data.total), dp: Number(data.dp),
      status: data.status, catatan: data.catatan, lunasAt: data.lunas_at||null,
      workStatus: data.work_status || (idx>-1 ? transactions[idx].workStatus : 'belum') || 'belum',
      outletId: data.outlet_id!=null ? String(data.outlet_id) : (idx>-1 ? transactions[idx].outletId : null)
    };
    if(idx>-1) transactions[idx] = trx;
    if(beforeSnapshot) await logEditHistory('transaction', trx.id, diffTransactionFields(beforeSnapshot, trx));
    resetTransactionForm();
    showToast(autoPromotedToLunas ? t('Transaksi diperbarui — DP sudah menutupi total, otomatis ditandai Lunas') : t('Transaksi diperbarui'));
    openReceipt(trx.id);
    return;
  }

  /* created_by/created_by_nama (lihat README) -- dulu baris transaksi ASLI
     (insert pertama) tidak pernah menyimpan siapa yang membuatnya sama
     sekali; edit_log cuma mencatat editor untuk jalur EDIT, jadi pemilik
     toko dengan >1 kasir tidak bisa tahu siapa input nota tertentu kalau
     belum pernah diedit. Sama seperti editorNama di logEditHistory(). */
  const createdByNama = currentRole==='owner' ? t('Pemilik') : (employeeName || t('Kasir'));
  /* lunas_at -- nota BARU yang langsung dibuat status 'lunas' dianggap
     dibayar persis di tanggal nota itu sendiri (lihat README, Laporan
     "Kas Masuk Bulan Ini"). Nota yang dibuat 'belum' dulu lunas_at-nya
     null, baru diisi nanti kalau ditandai lunas via toggleLunas()/Edit. */
  const lunasAt = status==='lunas' ? tanggal : null;
  const kode = await nextKode();
  const insertPayload = {
    user_id: shopOwnerId,
    kode, nama, hp, tanggal,
    estimasi: estimasi || null,
    items: draftItems.slice(),
    diskon, total, dp,
    status, catatan, lunas_at: lunasAt,
    created_by: currentUser ? currentUser.id : null,
    created_by_nama: createdByNama,
    ...(currentOutletId ? { outlet_id: currentOutletId } : {})
  };

  if(offlineMode || navigator.onLine === false){
    const offTrxId = 'off_trx_' + Date.now() + '_' + Math.random().toString(36).slice(2,8);
    const trx = {
      id: offTrxId, kode, nama, hp, tanggal, estimasi: estimasi || null,
      items: draftItems.slice(), diskon: Number(diskon), total: Number(total), dp: Number(dp),
      status, catatan, lunasAt, workStatus: 'belum',
      outletId: currentOutletId ? String(currentOutletId) : null
    };
    transactions.push(trx);
    await offlineEnqueue('ADD_TRANSACTION', insertPayload, offTrxId);
    await offlineSaveSnapshot();
    resetTransactionForm();
    showToast(autoPromotedToLunas ? t('Transaksi tersimpan (offline) — DP menutupi total') : t('Transaksi tersimpan secara offline. Akan disinkronkan saat online.'));
    openReceipt(trx.id);
    saveContactIfNew(nama, hp);
    if(rekapReturnAfterSave) reopenRekapPelangganAfterAdd();
    return;
  }

  const { data, error } = await sb.from('transactions').insert(insertPayload).select().single();

  if(error){
    if(offlineIsNetworkError(error)){
      const offTrxId = 'off_trx_' + Date.now() + '_' + Math.random().toString(36).slice(2,8);
      const trx = {
        id: offTrxId, kode, nama, hp, tanggal, estimasi: estimasi || null,
        items: draftItems.slice(), diskon: Number(diskon), total: Number(total), dp: Number(dp),
        status, catatan, lunasAt, workStatus: 'belum',
        outletId: currentOutletId ? String(currentOutletId) : null
      };
      transactions.push(trx);
      await offlineEnqueue('ADD_TRANSACTION', insertPayload, offTrxId);
      await offlineSaveSnapshot();
      resetTransactionForm();
      showToast(t('Sinyal putus. Transaksi tersimpan secara offline.'));
      openReceipt(trx.id);
      saveContactIfNew(nama, hp);
      if(rekapReturnAfterSave) reopenRekapPelangganAfterAdd();
      return;
    }
    showToast(t('Gagal menyimpan transaksi'));
    return;
  }

  const trx = {
    id: data.id, kode: data.kode, nama: data.nama, hp: data.hp,
    tanggal: data.tanggal, estimasi: data.estimasi, items: data.items,
    diskon: Number(data.diskon), total: Number(data.total), dp: Number(data.dp),
    status: data.status, catatan: data.catatan, lunasAt: data.lunas_at||null, workStatus: data.work_status || 'belum',
    outletId: data.outlet_id!=null ? String(data.outlet_id) : null
  };
  transactions.push(trx);
  resetTransactionForm();
  showToast(autoPromotedToLunas ? t('Transaksi tersimpan — DP sudah menutupi total, otomatis ditandai Lunas') : t('Transaksi tersimpan'));
  openReceipt(trx.id);
  saveContactIfNew(nama, hp);
  if(rekapReturnAfterSave) reopenRekapPelangganAfterAdd();
}
function resetTransactionForm(){
  document.getElementById('inNama').value='';
  document.getElementById('inHP').value='';
  document.getElementById('inTanggal').value=todayISO();
  document.getElementById('inEstimasi').value='';
  document.getElementById('inDiskon').value='0';
  document.getElementById('inDP').value='0';
  document.getElementById('inStatus').value='belum';
  document.getElementById('inCatatan').value='';
  draftItems = [];
  renderDraftItems();
  editingTransactionId = null;
  document.getElementById('submitTrxBtn').textContent = t('Simpan & Buat Nota');
  document.getElementById('cancelEditTrxBtn').style.display = 'none';
}
function editTransaction(id){
  const trx = transactions.find(x=>x.id===id);
  if(!trx) return;
  editingTransactionId = id;
  document.getElementById('inNama').value = trx.nama;
  document.getElementById('inHP').value = trx.hp||'';
  document.getElementById('inTanggal').value = trx.tanggal||'';
  document.getElementById('inEstimasi').value = trx.estimasi||'';
  document.getElementById('inDiskon').value = trx.diskon||0;
  /* Transaksi lama yang dibuat sebelum DP berhenti dipaksa = total saat Lunas
     (lihat submitTransaction()) masih punya dp tersimpan = total di database
     -- kalau ditampilkan mentah-mentah di sini, form Edit kelihatan seperti
     "DP terisi sendiri" padahal kasir tidak pernah mengetiknya. Untuk
     transaksi Lunas, sembunyikan/nolkan tampilannya KECUALI kalau dp jelas
     lebih besar dari total (kelebihan bayar sungguhan yang sengaja dicatat)
     -- itu tetap ditampilkan apa adanya supaya tidak hilang. Begitu form ini
     disimpan lagi (Update Transaksi), data lama itu otomatis ikut terbenahi
     jadi 0 tanpa perlu migrasi data manual. */
  document.getElementById('inDP').value = (trx.status==='lunas' && (trx.dp||0)<=trx.total) ? 0 : (trx.dp||0);
  document.getElementById('inStatus').value = trx.status;
  document.getElementById('inCatatan').value = trx.catatan||'';
  draftItems = (trx.items||[]).map(it=>({...it}));
  renderDraftItems();
  document.getElementById('submitTrxBtn').textContent = t('Update Transaksi');
  document.getElementById('cancelEditTrxBtn').style.display = 'block';
  switchTab('baru');
  showToast(t('Mode edit — ubah data lalu tekan Update Transaksi'));
}
function cancelEditTransaction(){
  resetTransactionForm();
  showToast(t('Edit dibatalkan'));
}
