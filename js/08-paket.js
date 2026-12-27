/* ===================== PAKET BULANAN ===================== */
function addOneMonthClamped(dateStr){
  const d = new Date(dateStr+'T00:00:00');
  const day = d.getDate();
  const totalMonth = d.getMonth() + 1; // add 1 month
  const targetYear = d.getFullYear() + Math.floor(totalMonth/12);
  const targetMonth = totalMonth % 12;
  const daysInTargetMonth = new Date(targetYear, targetMonth+1, 0).getDate();
  const finalDay = Math.min(day, daysInTargetMonth);
  const result = new Date(targetYear, targetMonth, finalDay);
  return toISODateLocal(result);
}
function updateSubsEndPreview(){
  const start = document.getElementById('subsTanggalMulai').value;
  const el = document.getElementById('subsEndPreview');
  if(!start){ el.textContent = '-'; return; }
  el.textContent = fmtDate(addOneMonthClamped(start));
}
/* Pelanggan Tempo (bayar nanti) ditandai dengan kuota_kg = 0 — validasi Paket Bulanan
   selalu mewajibkan kuota > 0, jadi 0 hanya mungkin berasal dari alur Tempo. */
function isTempo(s){ return Number(s.kuotaKg) === 0; }
function onSubsTipeChange(){
  const tipe = document.getElementById('subsTipe').value;
  const tempo = tipe === 'tempo';
  document.getElementById('subsPaketField').style.display = tempo ? 'none' : 'block';
  document.getElementById('subsKuotaField').style.display = tempo ? 'none' : 'block';
  document.getElementById('subsRow2').style.gridTemplateColumns = tempo ? '1fr' : '1fr 1fr';
  document.getElementById('subsRowTipe').style.gridTemplateColumns = tempo ? '1fr' : '1fr 1fr';
  document.getElementById('subsEndPreviewRow').style.display = tempo ? 'none' : 'block';
  document.getElementById('subsTempoHint').style.display = tempo ? 'block' : 'none';
}
async function loadSubscriptionsFromDB(){
  const { data, error } = await sb.from('subscriptions').select('*').eq('user_id', shopOwnerId).order('tanggal_mulai', { ascending:false });
  if(error){ return; }
  subscriptions = (data||[]).map(r => ({
    id:r.id, nama:r.nama, hp:r.hp, paketNama:r.paket_nama, hargaPaket:Number(r.harga_paket)||0,
    hargaLebihKg:Number(r.harga_lebih_kg)||0,
    kuotaKg:Number(r.kuota_kg)||0, tanggalMulai:r.tanggal_mulai, tanggalSelesai:r.tanggal_selesai,
    status:r.status||'aktif', statusBayar:r.status_bayar||'belum', dp:Number(r.dp)||0,
    saldoSebelumnya:Number(r.saldo_sebelumnya)||0,
    lunasAt:r.lunas_at||null, transactionId:r.transaction_id||null, terpakai:0,
    outletId: r.outlet_id!=null ? String(r.outlet_id) : null
  }));
  await loadAllUsageTotals();
}
/* Semua catatan subscription_usage bertipe layanan_tambahan (Paket Bulanan
   "layanan lain" + seluruh kunjungan Tempo) lintas SEMUA pelanggan paket —
   dipakai Daftar Tugas supaya kerjaan Paket Bulanan/Tempo ikut muncul di
   papan, bukan cuma transaksi reguler. Timbangan kg polos (type "pemakaian")
   tidak diikutkan karena tidak punya harga per-baris yang jelas untuk
   ditampilkan di kartu Daftar Tugas. */
var allWorkUsage = [];
/* REGRESI BUG NYATA: mapping di sini dulu TIDAK menyertakan batch_id sama
   sekali, padahal groupUsageRowsByBatch() (js/17-papan-laundry.js) butuh
   field batchId itu untuk menggabungkan beberapa baris subscription_usage
   yang ditambahkan sekaligus (Tempo maupun Paket Bulanan biasa) jadi SATU
   kartu Daftar Tugas. Begitu ditambah lewat submitExtraServiceBatch(),
   baris-baris itu memang langsung digabung benar di SESI yang sama (karena
   push manual ke allWorkUsage sudah menyertakan batchId) -- tapi begitu
   loadAllWorkUsage() dipanggil ulang (reload halaman, login ulang, buka
   lagi besoknya), batchId-nya hilang lagi karena TIDAK IKUT DIMUAT DARI DB
   di sini, dan kartunya pecah lagi jadi terpisah satu-satu. Ini akar
   masalah kenapa perbaikan grouping Tempo sebelumnya (PR #23) kelihatan
   "belum berhasil" -- bukan logic groupUsageRowsByBatch()-nya yang salah,
   tapi data batchId-nya yang tidak pernah sampai ke sana lagi setelah reload. */
async function loadAllWorkUsage(){
  // fetchAllRows() (js/09-utils.js) WAJIB di sini -- ini query subscription_usage
  // PALING CEPAT tumbuh di app (tiap pemakaian Paket Bulanan/Tempo nambah baris),
  // paling cepat kena potongan ~1000 baris default Supabase dibanding tabel lain.
  const { data, error } = await fetchAllRows(() => sb.from('subscription_usage').select('*').eq('user_id', shopOwnerId).order('id', { ascending:true }));
  if(error){ allWorkUsage = []; return; }
  allWorkUsage = (data||[]).map(r=>({
    id:r.id, subscriptionId:r.subscription_id, tanggal:r.tanggal, estimasi:r.estimasi||null,
    type:r.type||'pemakaian', layananNama:r.layanan_nama||'', qty:Number(r.qty)||0,
    satuan:r.satuan||'', harga:Number(r.harga)||0, subtotal:Number(r.subtotal)||0,
    berat:Number(r.berat_kg)||0, catatan:r.catatan||'',
    workStatus:r.work_status||'belum', batchId:r.batch_id||null
  }));
}
async function loadAllUsageTotals(){
  if(subscriptions.length===0) return;
  const ids = subscriptions.map(s=>s.id);
  const { data, error } = await sb.from('subscription_usage').select('id, subscription_id, berat_kg, type, subtotal, batch_id').in('subscription_id', ids);
  if(error) return;
  const totals = {}, tempoTotals = {}, tempoGroupKeys = {};
  (data||[]).forEach(row=>{
    if(row.type === 'layanan_tambahan'){
      tempoTotals[row.subscription_id] = (tempoTotals[row.subscription_id]||0) + Number(row.subtotal||0);
      if(!tempoGroupKeys[row.subscription_id]) tempoGroupKeys[row.subscription_id] = new Set();
      tempoGroupKeys[row.subscription_id].add(row.batch_id || row.id);
      return;
    }
    totals[row.subscription_id] = (totals[row.subscription_id]||0) + Number(row.berat_kg||0);
  });
  subscriptions.forEach(s=>{
    s.terpakai = totals[s.id] || 0;
    s.tempoTotal = (tempoTotals[s.id] || 0) + (s.saldoSebelumnya || 0); // termasuk sisa tagihan periode lalu yang dipindahkan
    s.tempoCount = tempoGroupKeys[s.id] ? tempoGroupKeys[s.id].size : 0;
  });
}
/* Sisa hari masa aktif Paket Bulanan, dihitung dari tanggal (bukan jam) supaya
   tidak meleset karena zona waktu: selisih hari kalender antara `tanggalSelesai`
   dan `hariIni` (keduanya 'YYYY-MM-DD'). Hari terakhir (selesai = hari ini) = 0
   dan paket masih aktif; negatif = sudah lewat. `urgent` = tinggal <=3 hari
   (atau sudah lewat) supaya teksnya bisa disorot. */
/* Tanggal awal siklus Tempo yang sedang berjalan: kalau siklus sebelumnya sudah
   ditutup/dilunasi, siklus baru dihitung sejak tanggal penutupan itu (lunas_at
   di-set saat "Tandai Lunas & Mulai Baru" / "Tutup & Pindahkan Sisa"), bukan
   sejak pertama kali pelanggan terdaftar. Belum pernah ditutup -> tanggal daftar. */
function tempoSejakTanggal(s){ return s.lunasAt || s.tanggalMulai; }
function subsSisaHariInfo(tanggalSelesai, hariIni){
  const ms = iso => Date.parse(String(iso).slice(0,10) + 'T00:00:00Z');
  const n = Math.round((ms(tanggalSelesai) - ms(hariIni)) / 86400000);
  if(!isFinite(n)) return { n:null, text:'', urgent:false };
  const en = currentLang==='en';
  let text;
  if(n>1) text = en ? `${n} days left` : `Sisa ${n} hari`;
  else if(n===1) text = en ? '1 day left' : 'Sisa 1 hari';
  else if(n===0) text = en ? 'Last day' : 'Hari terakhir';
  else text = en ? `${-n} days overdue` : `Lewat ${-n} hari`;
  return { n, text, urgent: n<=3 };
}
function renderSubscriptions(){
  const filterEl = document.getElementById('subsFilterStatus');
  const filter = filterEl ? filterEl.value : 'aktif';
  const filterTipeEl = document.getElementById('subsFilterTipe');
  const filterTipe = filterTipeEl ? filterTipeEl.value : 'semua';
  const searchEl = document.getElementById('subsSearchInput');
  const q = searchEl ? (searchEl.value||'').toLowerCase() : '';
  const today = todayISO();
  const el = document.getElementById('subscriptionList');
  let list = visibleSubscriptions().slice();
  if(q) list = list.filter(s=>s.nama.toLowerCase().includes(q));
  if(filterTipe==='bulanan') list = list.filter(s=>!isTempo(s));
  else if(filterTipe==='tempo') list = list.filter(s=>isTempo(s));
  if(filter==='aktif'){
    // Tempo tidak punya batas periode, jadi selalu dianggap aktif selama belum dihapus.
    // Paket Bulanan yang sudah ditutup manual ("Tutup Paket", status 'selesai') tidak ikut daftar Aktif.
    list = list.filter(s => isTempo(s) || (s.status!=='selesai' && s.tanggalMulai <= today && today <= s.tanggalSelesai));
  }
  /* Urut ABJAD menurut nama pelanggan (tidak peduli huruf besar/kecil, angka
     diurutkan secara numerik: "Toko 2" sebelum "Toko 10"); kalau namanya sama,
     yang periodenya paling baru di depan. */
  list.sort((a,b)=> (a.nama||'').localeCompare(b.nama||'', 'id', { sensitivity:'base', numeric:true })
    || (b.tanggalMulai||'').localeCompare(a.tanggalMulai||''));

  if(list.length===0){
    el.innerHTML = q
      ? `<div class="empty">
        <svg class="bubble-icon" viewBox="0 0 48 48" fill="none"><circle cx="24" cy="24" r="21" stroke="#146C8E" stroke-width="2" opacity="0.4"/></svg>
        <h3>${t('Tidak ada pelanggan yang cocok')}</h3>
        <p>${t('Coba kata kunci lain, atau cek filter Jenis/Tampilkan di atas.')}</p>
      </div>`
      : `<div class="empty">
        <svg class="bubble-icon" viewBox="0 0 48 48" fill="none"><circle cx="24" cy="24" r="21" stroke="#146C8E" stroke-width="2" opacity="0.4"/></svg>
        <h3>${t('Belum ada pelanggan')} ${filter==='aktif' ? t('yang sedang aktif') : ''}</h3>
        <p>${t('Klik "+ Pelanggan" untuk mendaftarkan pelanggan paket atau tempo baru.')}</p>
      </div>`;
    return;
  }
  /* Tampilan GRID: tiap pelanggan satu kotak kecil supaya gampang dipindai.
     Isi: nama, jenis paket, baterai kuota horizontal (persen di dalamnya,
     seperti baterai HP), nominal tagihan, dan sisa bayar. Warna kotak:
     biru langit = sudah lunas, biru cerah = belum lunas. Tempo tidak punya
     kuota, jadi tempat baterainya diisi tanggal mulai ("Sejak 16 Des 2026"). */
  el.innerHTML = list.map(s=>{
    const tempo = isTempo(s);
    let total, sisaBayar, lunas, statusText, batteryHTML, metaHTML, hariHTML = '';
    if(tempo){
      total = s.tempoTotal||0;
      sisaBayar = Math.max(total - (s.dp||0), 0);
      lunas = total>0 && sisaBayar<=0;
      statusText = total<=0 ? t('Belum Ada Transaksi') : (lunas ? t('Lunas') : t('Belum Lunas'));
      batteryHTML = `<div class="subs-battery none">${t('Sejak')} ${fmtDate(tempoSejakTanggal(s))}</div>`;
      metaHTML = `${s.tempoCount||0} ${currentLang==='en' ? (s.tempoCount===1?'visit':'visits') : t('kunjungan')}`;
    } else {
      total = subscriptionTotalTagihan(s);
      sisaBayar = Math.max(total - (s.dp||0), 0);
      lunas = s.statusBayar==='lunas';
      const pctRaw = s.kuotaKg>0 ? (s.terpakai/s.kuotaKg)*100 : 0;
      const pct = Math.min(Math.round(pctRaw), 100);
      const overKuota = s.terpakai > s.kuotaKg;
      const expired = s.tanggalSelesai < today;
      statusText = s.status==='selesai' ? t('Ditutup') : (expired ? t('Berakhir') : (overKuota ? t('Lebih Kuota') : t('Aktif')));
      const level = overKuota ? 'over' : (pctRaw>=80 ? 'high' : 'ok');
      batteryHTML = `<div class="subs-battery" role="img" aria-label="${t('Kuota terpakai')} ${Math.round(pctRaw)}%">
        <div class="subs-battery-body"><div class="subs-battery-fill ${level}" style="width:${pct}%"></div><span class="subs-battery-pct">${Math.round(pctRaw)}%</span></div><div class="subs-battery-nub"></div>
      </div>`;
      const hari = subsSisaHariInfo(s.tanggalSelesai, today);
      metaHTML = `${fmtKg(s.terpakai)}/${fmtKg(s.kuotaKg)} kg`;
      hariHTML = hari.text ? `<span class="subs-tile-days${hari.urgent?' urgent':''}">${hari.text}</span>` : '';
    }
    return `
    <div class="subs-tile ${lunas?'lunas':'belum'}" role="button" tabindex="0" onclick="openSubsDetail('${s.id}')" onkeydown="if(event.key==='Enter'||event.key===' '){event.preventDefault();openSubsDetail('${s.id}');}">
      <div class="subs-tile-name">${escapeHTML(s.nama)}</div>
      <div class="subs-tile-paket">${tempo ? t('Tempo — Bayar Nanti') : escapeHTML(s.paketNama)}</div>
      ${batteryHTML}
      <div class="subs-tile-meta"><span>${metaHTML}</span><span class="subs-tile-status">${statusText}</span>${hariHTML}</div>
      <div class="subs-tile-money">${rupiah(total)}</div>
      <div class="subs-tile-sisa">${lunas || sisaBayar<=0 ? t('Lunas') + ' ✓' : t('Sisa') + ' ' + rupiah(sisaBayar)}</div>
    </div>`;
  }).join('');
}
function openNewSubscription(){
  editingSubscriptionId = null;
  document.getElementById('subsModalTitle').textContent = t('Pelanggan Paket Baru');
  document.getElementById('subsSubmitBtn').textContent = t('Simpan Pelanggan Paket');
  document.getElementById('subsNama').value = '';
  document.getElementById('subsHP').value = '';
  document.getElementById('subsKuota').value = '';
  document.getElementById('subsTanggalMulai').value = todayISO();
  const filterTipe = document.getElementById('subsFilterTipe');
  document.getElementById('subsTipe').value = (filterTipe && filterTipe.value === 'tempo') ? 'tempo' : 'bulanan';
  onSubsTipeChange();
  updateSubsEndPreview();
  populateSubsPaketSelect();
  document.getElementById('subsModal').classList.add('show');
}
function closeNewSubscription(){ document.getElementById('subsModal').classList.remove('show'); }
function populateSubsPaketSelect(){
  const sel = document.getElementById('subsPaket');
  const paketList = serviceCatalog.filter(s=>s.type==='paket');
  if(paketList.length===0){
    sel.innerHTML = `<option value="">${t('Belum ada paket di katalog')}</option>`;
    return;
  }
  sel.innerHTML = paketList.map(p=>`<option value="${p.id}">${escapeHTML(p.nama)} — ${rupiah(p.harga)}/${t('bln')} (${p.kuotaKg}kg)</option>`).join('');
  fillSubsFromPaket();
}
function fillSubsFromPaket(){
  const id = document.getElementById('subsPaket').value;
  const paket = serviceCatalog.find(p=>p.id===id);
  if(paket) document.getElementById('subsKuota').value = paket.kuotaKg||0;
}
async function createSubscription(){
  const nama = document.getElementById('subsNama').value.trim();
  const hp = document.getElementById('subsHP').value.trim();
  const tanggalMulai = document.getElementById('subsTanggalMulai').value;
  const tempo = document.getElementById('subsTipe').value === 'tempo';

  if(!nama){ showToast(t('Nama pelanggan wajib diisi')); return; }
  if(!tanggalMulai){ showToast(t('Pilih tanggal mulai')); return; }

  let payload;
  if(tempo){
    payload = {
      nama, hp, paket_nama: t('Tempo (Bayar Nanti)'), harga_paket: 0, harga_lebih_kg: 0,
      kuota_kg: 0, tanggal_mulai: tanggalMulai, tanggal_selesai: tanggalMulai
    };
  } else {
    const paketId = document.getElementById('subsPaket').value;
    const kuota = parseFloat(document.getElementById('subsKuota').value) || 0;
    const paket = serviceCatalog.find(p=>p.id===paketId);
    if(!paket){ showToast(t('Pilih paket dari katalog dulu (tambahkan di Kelola Katalog jika belum ada)')); return; }
    if(kuota<=0){ showToast(t('Kuota harus lebih dari 0')); return; }
    payload = {
      nama, hp, paket_nama: paket.nama, harga_paket: paket.harga, harga_lebih_kg: paket.hargaLebihKg||0,
      kuota_kg: kuota, tanggal_mulai: tanggalMulai, tanggal_selesai: addOneMonthClamped(tanggalMulai)
    };
  }

  let beforeSnapshot = null;
  if(editingSubscriptionId){
    const before = subscriptions.find(s=>s.id===editingSubscriptionId);
    beforeSnapshot = before ? {...before} : null;
    const { error } = await sb.from('subscriptions').update(payload).eq('id', editingSubscriptionId);
    if(error){ showToast(t('Gagal menyimpan perubahan')); return; }
    showToast(t('Data pelanggan paket diperbarui'));
  } else {
    const { error } = await sb.from('subscriptions').insert({
      user_id: shopOwnerId, ...payload, status:'aktif', status_bayar:'belum', dp:0,
      ...(currentOutletId ? { outlet_id: currentOutletId } : {})
    });
    if(error){ showToast(t('Gagal menyimpan pelanggan paket')); return; }
    showToast(tempo ? t('Pelanggan tempo ditambahkan') : t('Pelanggan paket ditambahkan'));
    saveContactIfNew(nama, hp);
  }
  const editedId = editingSubscriptionId;
  editingSubscriptionId = null;
  closeNewSubscription();
  await loadSubscriptionsFromDB();
  if(beforeSnapshot){
    const after = subscriptions.find(s=>s.id===editedId);
    if(after) await logEditHistory('subscription', editedId, diffSubscriptionFields(beforeSnapshot, after));
  }
  renderSubscriptions();
}
async function openSubsDetail(id){
  currentSubscriptionId = id;
  const s = subscriptions.find(x=>x.id===id);
  if(!s) return;
  document.getElementById('subsDetailTitle').textContent = isTempo(s) ? `${s.nama} — ${t('Tempo (Bayar Nanti)')}` : `${s.nama} — ${s.paketNama}`;
  document.getElementById('usageTanggal').value = todayISO();
  document.getElementById('usageEstimasi').value = '';
  document.getElementById('usageBerat').value = '';
  document.getElementById('usageCatatan').value = '';
  document.getElementById('extraTanggal').value = todayISO();
  document.getElementById('extraEstimasi').value = '';
  document.getElementById('extraQty').value = '1';
  draftExtraItems = [];
  renderExtraDraftList();
  resetExtraServiceEditUI();
  await refreshSubsDetail();
  document.getElementById('subsDetailModal').classList.add('show');
}
function closeSubsDetail(){ document.getElementById('subsDetailModal').classList.remove('show'); }
/* Tombol + melayang di Detail Paket: lompat ke formulir pencatatan laundry masuk lalu
   langsung ke kolom pertamanya, yaitu TANGGAL -> kalender pilih tanggal langsung terbuka
   (focusFieldAndOpen(), js/09-utils.js). Paket Bulanan -> Tanggal di form "Catat Laundry Masuk
   (kg)"; Tempo (bagian kg disembunyikan) -> Tanggal di form "Catat Laundry Masuk". Menggulirnya
   sengaja INSTAN (bukan smooth): kalender di desktop menempel di posisi kolom saat dibuka,
   jadi kolomnya tidak boleh masih bergeser. Cuma menggulir & fokus, tidak menyimpan apa pun. */
function scrollToUsageEntry(){
  const kgSection = document.getElementById('subsUsageKgSection');
  const isTempo = !kgSection || kgSection.style.display === 'none';
  const section = isTempo ? document.getElementById('extraSectionHeading') : kgSection;
  const field = document.getElementById(isTempo ? 'extraTanggal' : 'usageTanggal');
  if(section) section.scrollIntoView({ behavior:'auto', block:'start' });
  focusFieldAndOpen(field);
}
async function refreshSubsDetail(){
  const s = subscriptions.find(x=>x.id===currentSubscriptionId);
  if(!s) return;
  const { data, error } = await sb.from('subscription_usage').select('*').eq('subscription_id', s.id).order('tanggal', { ascending:false });
  currentUsageList = error ? [] : (data||[]).map(r=>({
    id:r.id, tanggal:r.tanggal, estimasi:r.estimasi||null, berat:Number(r.berat_kg)||0, catatan:r.catatan||'',
    type: r.type || 'pemakaian', layananNama:r.layanan_nama||'', qty:Number(r.qty)||0,
    satuan:r.satuan||'', harga:Number(r.harga)||0, subtotal:Number(r.subtotal)||0,
    workStatus: r.work_status || 'belum', batchId: r.batch_id || null
  }));

  const tempo = isTempo(s);
  const terpakai = currentUsageList.filter(u=>u.type==='pemakaian').reduce((sum,u)=>sum+u.berat,0);
  s.terpakai = terpakai;
  const sisaKg = Math.max(s.kuotaKg - terpakai, 0);
  const excessKg = Math.max(terpakai - s.kuotaKg, 0);
  const excessRate = s.hargaLebihKg>0 ? s.hargaLebihKg : (s.kuotaKg>0 ? s.hargaPaket/s.kuotaKg : 0);
  const excessCost = Math.round(excessKg * excessRate); // bulatkan ke rupiah -- excessRate (hargaPaket/kuotaKg) bisa desimal berulang, residu floating-point bisa bikin perbandingan/total meleset sedikit
  const extraList = currentUsageList.filter(u=>u.type==='layanan_tambahan');
  const extraTotal = extraList.reduce((sum,u)=>sum+u.subtotal,0);
  const saldo = tempo ? (s.saldoSebelumnya||0) : 0; // sisa tagihan periode Tempo sebelumnya yang dipindahkan ke siklus ini
  const totalTagihan = s.hargaPaket + excessCost + extraTotal + saldo;
  const sisaBayar = Math.max(totalTagihan - (s.dp||0), 0);
  const lebihBayar = Math.max((s.dp||0) - totalTagihan, 0);
  const lunasNow = tempo ? (totalTagihan>0 && sisaBayar<=0) : s.statusBayar==='lunas';
  s._calc = { excessKg, excessCost, extraTotal, saldo, totalTagihan, sisaBayar, lebihBayar, excessRate, lunasNow };

  document.getElementById('subsKuotaCard').style.display = tempo ? 'none' : 'block';
  document.getElementById('subsTempoCard').style.display = tempo ? 'block' : 'none';
  document.getElementById('subsUsageKgSection').style.display = tempo ? 'none' : 'block';
  document.getElementById('extraSectionHeading').textContent = tempo ? t('Catat Laundry Masuk') : t('Tambah Layanan Lain (di luar paket)');
  document.getElementById('extraSectionHint').textContent = tempo
    ? t('Pilih dari saran katalog atau ketik nama layanan sendiri — bisa tambah beberapa layanan sekaligus sebelum disimpan jadi satu nota.')
    : t('cth. ekspres — pilih dari saran katalog atau ketik manual. Bisa tambah beberapa layanan sekaligus sebelum disimpan jadi satu nota, ditagih bersama saat lunas.');
  document.getElementById('extraSectionSubmitBtn').textContent = tempo ? t('+ Tambah Layanan') : t('+ Tambah Layanan Ini');
  document.getElementById('usageListHeading').textContent = tempo ? t('Rekap Riwayat Transaksi (Belum Ditagih)') : t('Riwayat Periode Ini');
  document.getElementById('sumHargaPaketRow').style.display = tempo ? 'none' : 'flex';
  document.getElementById('sumExtraLabel').textContent = tempo ? t('Total Kunjungan') : t('Layanan Tambahan');
  document.getElementById('btnMarkLunas').textContent = tempo ? t('✅ Tandai Lunas & Mulai Baru') : t('✅ Tandai Lunas');

  if(tempo){
    const kunjunganCount = groupExtrasIntoTransactions(extraList).length;
    document.getElementById('subsTempoKunjungan').textContent = kunjunganCount;
    document.getElementById('subsTempoBelum').textContent = rupiah(sisaBayar);
    document.getElementById('subsDetailPeriode').textContent = `${s.lunasAt ? t('Siklus ini sejak') : t('Terdaftar sejak')} ${fmtDate(tempoSejakTanggal(s))} · ${kunjunganCount} ${t('kunjungan tercatat')}`;
  } else {
    document.getElementById('subsDetailPeriode').textContent = `${t('Periode:')} ${fmtDate(s.tanggalMulai)} – ${fmtDate(s.tanggalSelesai)}`;
    document.getElementById('subsDetailKuota').textContent = `${fmtKg(s.kuotaKg)} kg`;
    document.getElementById('subsDetailSisa').textContent = excessKg>0 ? `${t('Lebih')} ${fmtKg(excessKg)} kg` : `${fmtKg(sisaKg)} kg`;
  }

  document.getElementById('sumHargaPaket').textContent = rupiah(s.hargaPaket);
  document.getElementById('sumKelebihanRow').style.display = excessCost>0 ? 'flex' : 'none';
  document.getElementById('sumKelebihan').textContent = `${fmtKg(excessKg)} kg × ${rupiah(excessRate)} = ${rupiah(excessCost)}`;
  document.getElementById('sumExtraRow').style.display = extraTotal>0 ? 'flex' : 'none';
  document.getElementById('sumExtra').textContent = rupiah(extraTotal);
  document.getElementById('sumSaldoRow').style.display = saldo>0 ? 'flex' : 'none';
  document.getElementById('sumSaldo').textContent = rupiah(saldo);
  document.getElementById('sumTotal').textContent = rupiah(totalTagihan);
  document.getElementById('sumDP').textContent = rupiah(s.dp||0);
  document.getElementById('sumSisa').textContent = rupiah(sisaBayar);
  document.getElementById('sumLebihBayarRow').style.display = lebihBayar>0 ? 'flex' : 'none';
  document.getElementById('sumLebihBayar').textContent = rupiah(lebihBayar);
  document.getElementById('subsDPInput').value = s.dp||0;
  document.getElementById('subsTambahDPInput').value = '';

  document.getElementById('subsPayBadge').innerHTML = `<span class="badge ${lunasNow?'badge-lunas':'badge-belum'}">${lunasNow?t('LUNAS'):t('BELUM LUNAS')}</span>`;
  document.getElementById('btnMarkLunas').style.display = (tempo ? totalTagihan<=0 : s.statusBayar==='lunas') ? 'none' : 'flex';
  // Tombol pindah-sisa: hanya Tempo yang sudah ada pembayaran tapi belum menutup seluruh tagihan.
  // Tutup Paket: khusus Paket Bulanan yang sudah LUNAS dan belum ditutup (mis. kuota habis padahal tanggal belum lewat).
  document.getElementById('btnTutupPaket').style.display = (!tempo && s.statusBayar==='lunas' && s.status!=='selesai') ? 'flex' : 'none';
  document.getElementById('btnBukaPaket').style.display = (!tempo && s.status==='selesai') ? 'flex' : 'none';
  document.getElementById('btnTutupPindahSisa').style.display = (tempo && sisaBayar>0 && (s.dp||0)>0) ? 'flex' : 'none';

  renderUsageList();
  renderTempoCycleHistory(s);
}
/* Daftar "Siklus Sebelumnya" di detail pelanggan Tempo: transaksi penutup
   siklus (markSubsLunas()/tutupTempoPindahSisa()) milik pelanggan ini, dikenali
   dari nama + HP yang sama dan catatan berawalan "Pembayaran Tempo (Bayar
   Nanti) - rekap". Catatan kunjungan lama sengaja direset saat siklus ditutup,
   jadi rinciannya hanya ada di transaksi ini (tombol Nota membukanya).
   Transaksi lama dimuat dulu kalau belum (ensureAllTransactionsLoaded). */
var TEMPO_CYCLE_CATATAN_PREFIX = 'Pembayaran Tempo (Bayar Nanti) - rekap';
function tempoCycleTransactions(s){
  const pref = TEMPO_CYCLE_CATATAN_PREFIX;
  const prefLocal = t(pref);
  return visibleTransactions()
    .filter(x=> x.nama===s.nama && (x.hp||'')===(s.hp||'') && typeof x.catatan==='string' && (x.catatan.startsWith(pref) || x.catatan.startsWith(prefLocal)))
    .slice()
    .sort((a,b)=> (b.lunasAt||b.tanggal||'').localeCompare(a.lunasAt||a.tanggal||'') || String(b.kode).localeCompare(String(a.kode)));
}
function renderTempoCycleHistory(s){
  const sec = document.getElementById('tempoCycleSection');
  const el = document.getElementById('tempoCycleList');
  if(!sec || !el) return;
  if(!isTempo(s)){ sec.style.display = 'none'; return; }
  if(!transactionsFullyLoaded){
    ensureAllTransactionsLoaded().then(()=>{
      if(currentSubscriptionId===s.id) renderTempoCycleHistory(s);
    });
  }
  const list = tempoCycleTransactions(s);
  if(list.length===0){ sec.style.display = 'none'; return; }
  sec.style.display = 'block';
  const MAX = 12;
  el.innerHTML = list.slice(0, MAX).map(x=>{
    const moved = x.items.filter(it=>it.subtotal<0).reduce((sum,it)=>sum-it.subtotal,0);
    const layanan = x.items.filter(it=>it.subtotal>=0).length;
    return `<div class="trx-card" style="padding:12px;margin-bottom:8px;">
      <div class="trx-top">
        <div>
          <div class="trx-name" style="font-size:14px;">${fmtDate(x.lunasAt||x.tanggal)}</div>
          <div class="kode">${escapeHTML(x.kode)}</div>
        </div>
        <span class="badge badge-lunas">${t('Lunas')}</span>
      </div>
      <div class="trx-meta">${layanan} ${currentLang==='en' ? (layanan===1?'service':'services') : t('layanan')}${moved>0 ? ` · ${t('sisa')} ${rupiah(moved)} ${t('dipindahkan ke Tempo baru')}` : ''}</div>
      <div class="trx-total">${rupiah(x.total)}</div>
      <div class="trx-actions">
        <button class="btn btn-outline btn-sm" onclick="closeSubsDetail();openReceipt('${x.id}')">${t('Nota')}</button>
      </div>
    </div>`;
  }).join('') + (list.length>MAX ? `<p style="font-size:12px;color:var(--ink-soft);margin:4px 0 0;">${t('Menampilkan')} ${MAX} ${t('siklus terbaru. Selebihnya ada di Riwayat Transaksi.')}</p>` : '');
}
/* Nomor urut 2 digit (01, 02, ...) dari tanggal tertua ke termuda. */
function padNo(n){ return String(n).padStart(2,'0'); }
/* Hitung sisa tagihan (belum lunas) satu pelanggan Paket Bulanan/Tempo SAAT
   INI JUGA, dari allWorkUsage yang sudah selalu sinkron di seluruh app (di-
   push/filter tiap kali ada aksi tambah/hapus pemakaian) -- tanpa perlu query
   database baru. Rumusnya sama persis dengan _calc di refreshSubsDetail(),
   supaya angkanya selalu cocok dengan yang tampil di halaman detail pelanggan
   itu sendiri. Dipakai Laporan supaya tagihan yang masih berjalan (belum
   ditandai lunas, jadi belum pernah masuk tabel transactions) ikut kehitung
   di kartu "Belum Lunas". */
function subscriptionTotalTagihan(s){
  const usage = allWorkUsage.filter(u=>u.subscriptionId===s.id);
  const terpakai = usage.filter(u=>u.type==='pemakaian').reduce((sum,u)=>sum+u.berat,0);
  const extraTotal = usage.filter(u=>u.type==='layanan_tambahan').reduce((sum,u)=>sum+u.subtotal,0);
  const excessKg = Math.max(terpakai - s.kuotaKg, 0);
  const excessRate = s.hargaLebihKg>0 ? s.hargaLebihKg : (s.kuotaKg>0 ? s.hargaPaket/s.kuotaKg : 0);
  const excessCost = Math.round(excessKg * excessRate); // bulatkan ke rupiah -- excessRate (hargaPaket/kuotaKg) bisa desimal berulang, residu floating-point bisa bikin perbandingan/total meleset sedikit
  return s.hargaPaket + excessCost + extraTotal + (s.saldoSebelumnya||0);
}
function subscriptionOutstanding(s){
  return Math.max(subscriptionTotalTagihan(s) - (s.dp||0), 0);
}
/* Rincian tagihan berjalan satu pelanggan (dipakai Laporan Per Pelanggan) --
   sama seperti subscriptionOutstanding() tapi juga mengembalikan detail per
   baris (kelompok layanan tambahan + kelebihan kuota) untuk ditampilkan,
   bukan cuma total akhirnya. */
function subscriptionOutstandingBreakdown(s){
  const usage = allWorkUsage.filter(u=>u.subscriptionId===s.id);
  const extras = usage.filter(u=>u.type==='layanan_tambahan');
  const terpakai = usage.filter(u=>u.type==='pemakaian').reduce((sum,u)=>sum+u.berat,0);
  const excessKg = Math.max(terpakai - s.kuotaKg, 0);
  const excessRate = s.hargaLebihKg>0 ? s.hargaLebihKg : (s.kuotaKg>0 ? s.hargaPaket/s.kuotaKg : 0);
  const excessCost = Math.round(excessKg * excessRate); // bulatkan ke rupiah -- excessRate (hargaPaket/kuotaKg) bisa desimal berulang, residu floating-point bisa bikin perbandingan/total meleset sedikit
  return { groups: groupExtrasIntoTransactions(extras), excessKg, excessCost, saldo: s.saldoSebelumnya||0, dp: s.dp||0, outstanding: subscriptionOutstanding(s) };
}
/* Kelompokkan baris layanan_tambahan (Tempo) yang dicatat SEKALIGUS dalam satu
   kunjungan (batch_id sama, dari submitExtraServiceBatch()) jadi satu
   "transaksi" — dipakai baik oleh tampilan Rekap Riwayat Transaksi di layar
   maupun teks WA/PDF notanya, supaya nomor urutnya konsisten (1 kunjungan =
   1 nomor, dirinci per-layanan, bukan 1 baris layanan = 1 nomor terpisah).
   Item lama tanpa batch_id (dari sebelum kolom ini ada) tetap dianggap
   transaksi tersendiri satu per satu, tidak digabung sembarangan. */
function groupExtrasIntoTransactions(extras){
  const groups = [];
  const indexByKey = new Map();
  extras.forEach(u=>{
    const key = u.batchId || `single-${u.id}`;
    if(!indexByKey.has(key)){
      indexByKey.set(key, groups.length);
      groups.push({ tanggal:u.tanggal, items:[] });
    }
    const g = groups[indexByKey.get(key)];
    g.items.push(u);
    if(u.tanggal > g.tanggal) g.tanggal = u.tanggal;
  });
  groups.forEach(g=>{ g.total = g.items.reduce((sum,u)=>sum+u.subtotal,0); });
  return groups;
}
/* ID acak untuk menandai satu kelompok layanan tambahan yang disimpan
   sekaligus lewat submitExtraServiceBatch() (lihat groupExtrasIntoTransactions
   di atas) — cukup unik, tidak perlu format UUID resmi. */
function newBatchId(){
  return (crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`);
}
/* Baris teks WA untuk blok "Rekap Riwayat Transaksi (Belum Ditagih)" — dipakai
   di semua nota Tempo (invoice rekap, nota per-kunjungan, nota batch) supaya
   penomoran & bullet rinciannya selalu konsisten satu sama lain. */
function extraGroupLinesWA(extras){
  const out = [];
  groupExtrasIntoTransactions(extras).forEach((g,i)=>{
    if(g.items.length===1){
      const u = g.items[0];
      out.push(`${padNo(i+1)}. ${fmtDate(u.tanggal)} — ${u.layananNama} : ${fmtKg(u.qty)} ${u.satuan} x ${rupiah(u.harga)} = ${rupiah(u.subtotal)}`);
      return;
    }
    const label = currentLang==='en' ? 'services' : t('layanan');
    out.push(`${padNo(i+1)}. ${fmtDate(g.tanggal)} — ${t('Transaksi')} (${g.items.length} ${label}) : ${rupiah(g.total)}`);
    g.items.forEach(u=>{
      out.push(`    • ${u.layananNama} : ${fmtKg(u.qty)} ${u.satuan} x ${rupiah(u.harga)} = ${rupiah(u.subtotal)}`);
    });
  });
  return out;
}
/* Versi PDF/JPG/Bluetooth (array `{t,s,indent}`) dari extraGroupLinesWA(). */
function extraGroupLinesPDF(extras){
  const out = [];
  groupExtrasIntoTransactions(extras).forEach((g,i)=>{
    if(g.items.length===1){
      // REGRESI (21 Okt 2026): dulu satu baris raksasa (tanggal+layanan+qty x
      // harga=subtotal digabung) -- lihat komentar sama di buildTempoUsageNotaPDFLines()
      // (js/10-nota-cetak.js). Dipecah 2 baris, sama seperti cabang multi-layanan
      // di bawah (bullet "- ...") supaya konsisten.
      const u = g.items[0];
      out.push({t:`${padNo(i+1)}. ${fmtDate(u.tanggal)} — ${u.layananNama}`, s:8, indent:4});
      out.push({t:`    ${fmtKg(u.qty)} ${u.satuan} x ${rupiah(u.harga)} = ${rupiah(u.subtotal)}`, s:8, indent:8});
      return;
    }
    const label = currentLang==='en' ? 'services' : t('layanan');
    out.push({t:`${padNo(i+1)}. ${fmtDate(g.tanggal)} — ${t('Transaksi')} (${g.items.length} ${label}) : ${rupiah(g.total)}`, s:8, indent:4});
    g.items.forEach(u=>{
      out.push({t:`    - ${u.layananNama} : ${fmtKg(u.qty)} ${u.satuan} x ${rupiah(u.harga)} = ${rupiah(u.subtotal)}`, s:8, indent:6});
    });
  });
  return out;
}
function renderUsageList(){
  const el = document.getElementById('usageList');
  if(currentUsageList.length===0){
    el.innerHTML = `<div style="font-size:12.5px;color:var(--ink-soft);text-align:center;padding:10px 0;">${t('Belum ada catatan di periode ini.')}</div>`;
    return;
  }
  const byDateAsc = (a,b)=> a.tanggal<b.tanggal?-1:(a.tanggal>b.tanggal?1:0);
  const pemakaianList = currentUsageList.filter(u=>u.type!=='layanan_tambahan').slice().sort(byDateAsc);
  const extraList = currentUsageList.filter(u=>u.type==='layanan_tambahan').slice().sort(byDateAsc);

  /* Nomor urut ditaruh di kolom sendiri (lebar tetap) supaya baris lanjutan saat teks
     membungkus rata di bawah teksnya (menjorok), bukan mepet balik ke bawah angkanya. */
  const numberedLabel = (no, text)=> `<span style="display:flex;gap:4px;flex:1;min-width:0;">
        <span style="flex:none;">${padNo(no)}.</span>
        <span style="min-width:0;">${text}</span>
      </span>`;
  const pemakaianHTML = pemakaianList.map((u,i)=>`<div class="item-line" style="align-items:center;">
      ${numberedLabel(i+1, `${fmtDate(u.tanggal)} — ${t('Laundry masuk')} ${u.catatan ? '('+escapeHTML(u.catatan)+')' : ''}`)}
      <span style="display:flex;align-items:center;gap:8px;flex:none;">${fmtKg(u.berat)} kg
        <button onclick="openUsageNotaOptions('${u.id}')" style="background:none;border:none;color:var(--suds);font-size:13px;cursor:pointer;display:flex;align-items:center;gap:2px;white-space:nowrap;" title="${t('Kirim nota')}">🧾 ${t('Nota')}</button>
        <button onclick="deleteUsage('${u.id}')" style="background:none;border:none;color:var(--danger);font-size:15px;cursor:pointer;">✕</button>
      </span>
    </div>`).join('');
  const extraGroups = groupExtrasIntoTransactions(extraList);
  const extraHTML = extraGroups.map((g,i)=>{
    if(g.items.length===1){
      const u = g.items[0];
      return `<div class="item-line" style="align-items:center;">
        ${numberedLabel(i+1, `${fmtDate(u.tanggal)} — ${escapeHTML(u.layananNama)} (${u.qty} ${u.satuan})`)}
        <span style="display:flex;align-items:center;gap:8px;flex:none;">${rupiah(u.subtotal)}
          <button onclick="editUsageGroup(['${u.id}'])" style="background:none;border:none;color:var(--ink-soft);font-size:14px;cursor:pointer;" title="${t('Edit')}">✏️</button>
          <button onclick="openBatchUsageNotaOptions(['${u.id}'])" style="background:none;border:none;color:var(--suds);font-size:13px;cursor:pointer;display:flex;align-items:center;gap:2px;white-space:nowrap;" title="${t('Kirim nota')}">🧾 ${t('Nota')}</button>
          <button onclick="deleteUsage('${u.id}')" style="background:none;border:none;color:var(--danger);font-size:15px;cursor:pointer;">✕</button>
        </span>
      </div>`;
    }
    const bulletsHTML = g.items.map(u=>`<div style="display:flex;justify-content:space-between;align-items:center;gap:8px;padding:3px 0 3px 20px;font-size:12.5px;color:var(--ink-soft);">
        <span>• ${escapeHTML(u.layananNama)} (${u.qty} ${u.satuan})</span>
        <span style="display:flex;align-items:center;gap:6px;flex:none;">${rupiah(u.subtotal)}
          <button onclick="deleteUsage('${u.id}')" style="background:none;border:none;color:var(--danger);font-size:13px;cursor:pointer;">✕</button>
        </span>
      </div>`).join('');
    const ids = g.items.map(u=>`'${u.id}'`).join(',');
    return `<div>
      <div class="item-line" style="align-items:center;">
        ${numberedLabel(i+1, `${fmtDate(g.tanggal)} — ${t('Transaksi')} (${g.items.length} ${currentLang==='en' ? 'services' : t('layanan')})`)}
        <span style="display:flex;align-items:center;gap:8px;flex:none;">${rupiah(g.total)}
          <button onclick="editUsageGroup([${ids}])" style="background:none;border:none;color:var(--ink-soft);font-size:14px;cursor:pointer;" title="${t('Edit')}">✏️</button>
          <button onclick="openBatchUsageNotaOptions([${ids}])" style="background:none;border:none;color:var(--suds);font-size:13px;cursor:pointer;display:flex;align-items:center;gap:2px;white-space:nowrap;" title="${t('Kirim nota')}">🧾 ${t('Nota')}</button>
        </span>
      </div>
      ${bulletsHTML}
    </div>`;
  }).join('');
  const sectionLabel = (text)=> `<div class="section-title" style="margin:0 0 6px;">${text}</div>`;

  /* Kalau dua-duanya ada (Paket Bulanan dengan layanan tambahan), pisahkan jadi dua
     blok — paket di atas, layanan tambahan di bawah — biar tidak tercampur jadi satu
     daftar kronologis yang membingungkan (nomor urut loncat antar jenis). */
  if(pemakaianList.length>0 && extraList.length>0){
    el.innerHTML = sectionLabel(t('Timbangan Paket')) + pemakaianHTML
      + `<div style="border-top:3px solid #000;margin:14px 0;"></div>`
      + sectionLabel(t('Layanan Tambahan')) + extraHTML;
  } else if(pemakaianList.length>0){
    el.innerHTML = pemakaianHTML;
  } else {
    el.innerHTML = extraHTML;
  }
}
async function addUsage(){
  const s = subscriptions.find(x=>x.id===currentSubscriptionId);
  if(!s) return;
  const tanggal = document.getElementById('usageTanggal').value || todayISO();
  const estimasi = document.getElementById('usageEstimasi').value || null;
  const berat = parseFloat(document.getElementById('usageBerat').value) || 0;
  const catatan = document.getElementById('usageCatatan').value.trim();
  if(berat<=0){ showToast(t('Isi berat laundry (kg)')); return; }

  const insertPayload = {
    subscription_id: s.id, user_id: shopOwnerId, tanggal, estimasi, berat_kg: berat, catatan, type:'pemakaian'
  };

  if(offlineMode || navigator.onLine === false){
    const offUsgId = 'off_usg_' + Date.now() + '_' + Math.random().toString(36).slice(2,8);
    allWorkUsage.push({
      id: offUsgId, subscriptionId: s.id, tanggal, estimasi,
      type: 'pemakaian', layananNama: '', qty: 0, satuan: '', harga: 0, subtotal: 0,
      berat: Number(berat)||0, catatan, workStatus: 'belum'
    });
    await offlineEnqueue('ADD_USAGE', insertPayload, offUsgId);
    await offlineSaveSnapshot();
    document.getElementById('usageEstimasi').value = '';
    document.getElementById('usageBerat').value = '';
    document.getElementById('usageCatatan').value = '';
    await refreshSubsDetail();
    showToast(t('Laundry masuk tercatat (offline)'));
    openUsageNotaOptions(offUsgId);
    return;
  }

  const { data: inserted, error } = await sb.from('subscription_usage').insert(insertPayload).select().single();
  if(error){
    if(offlineIsNetworkError(error)){
      const offUsgId = 'off_usg_' + Date.now() + '_' + Math.random().toString(36).slice(2,8);
      allWorkUsage.push({
        id: offUsgId, subscriptionId: s.id, tanggal, estimasi,
        type: 'pemakaian', layananNama: '', qty: 0, satuan: '', harga: 0, subtotal: 0,
        berat: Number(berat)||0, catatan, workStatus: 'belum'
      });
      await offlineEnqueue('ADD_USAGE', insertPayload, offUsgId);
      await offlineSaveSnapshot();
      document.getElementById('usageEstimasi').value = '';
      document.getElementById('usageBerat').value = '';
      document.getElementById('usageCatatan').value = '';
      await refreshSubsDetail();
      showToast(t('Sinyal putus. Laundry masuk tercatat (offline)'));
      openUsageNotaOptions(offUsgId);
      return;
    }
    showToast(t('Gagal mencatat laundry masuk'));
    return;
  }
  document.getElementById('usageEstimasi').value = '';
  document.getElementById('usageBerat').value = '';
  document.getElementById('usageCatatan').value = '';
  if(inserted){
    allWorkUsage.push({
      id:inserted.id, subscriptionId:s.id, tanggal:inserted.tanggal, estimasi:inserted.estimasi||null,
      type:'pemakaian', layananNama:'', qty:0, satuan:'', harga:0, subtotal:0,
      berat:Number(inserted.berat_kg)||0, catatan:inserted.catatan||'', workStatus:'belum'
    });
  }
  await refreshSubsDetail();
  showToast(t('Laundry masuk tercatat'));
  if(inserted) openUsageNotaOptions(inserted.id);
}
/* Layanan boleh dipilih dari katalog (autocomplete) ATAU diketik manual bebas —
   tidak wajib ada di katalog, beda dari <select> lama yang memaksa pilih katalog. */
function showExtraLayananSuggest(){
  const val = document.getElementById('extraLayanan').value.trim().toLowerCase();
  const box = document.getElementById('extraLayananSuggestBox');
  const options = serviceCatalog.filter(s=>s.type!=='paket' && (!val || s.nama.toLowerCase().includes(val)));
  if(options.length===0){ box.classList.remove('show'); box.innerHTML=''; return; }
  box.innerHTML = options.map(s=>`
    <div class="suggest-item" onmousedown="event.preventDefault();selectExtraLayananSuggest('${s.id}')">
      ${escapeHTML(s.nama)}<small>${s.satuan} · ${rupiah(s.harga)}</small>
    </div>`).join('');
  box.classList.add('show');
}
function hideExtraLayananSuggestDelayed(){
  setTimeout(()=>{ const box=document.getElementById('extraLayananSuggestBox'); if(box) box.classList.remove('show'); }, 150);
}
function selectExtraLayananSuggest(id){
  const match = serviceCatalog.find(s=>String(s.id)===String(id));
  if(!match) return;
  document.getElementById('extraLayanan').value = match.nama;
  document.getElementById('extraHarga').value = match.harga;
  document.getElementById('extraSatuan').value = match.satuan;
  document.getElementById('extraLayananSuggestBox').classList.remove('show');
}
attachSuggestKeyNav('extraLayanan','extraLayananSuggestBox');
/* Navigasi keyboard form Layanan Tambahan (Tempo & Paket Bulanan) -- sama
   seperti form Layanan di Transaksi Baru: Enter = kolom berikutnya (di Harga
   = tambahkan layanan lalu fokus balik ke Nama Layanan), Home/End = kiri/
   kanan, PageUp/PageDown = atas/bawah. Dipasang SETELAH attachSuggestKeyNav()
   supaya Enter saat memilih saran tidak ikut pindah kolom. */
attachFormGridNav([
  ['extraTanggal','extraEstimasi'],
  ['extraLayanan'],
  ['extraQty','extraSatuan'],
  ['extraHarga'],
], function(){
  Promise.resolve(addExtraService()).then(()=>{ const n = document.getElementById('extraLayanan'); if(n) n.focus(); });
});
/* Untuk Tempo: "+ Tambah Layanan Ini" hanya menambah ke daftar draft (belum
   tersimpan ke database) supaya bisa input banyak layanan sekaligus dalam satu
   kunjungan, persis seperti Layanan di Transaksi Baru — baru benar-benar
   tersimpan + jadi satu nota gabungan saat "Simpan & Buat Nota" ditekan.
   Untuk Paket Bulanan, perilaku lama dipertahankan: tersimpan langsung sekali
   tambah, tanpa nota otomatis. */
async function addExtraService(){
  const s = subscriptions.find(x=>x.id===currentSubscriptionId);
  if(!s) return;
  const nama = document.getElementById('extraLayanan').value.trim();
  const satuan = document.getElementById('extraSatuan').value;
  const qty = parseFloat(document.getElementById('extraQty').value) || 0;
  const harga = parseFloat(document.getElementById('extraHarga').value) || 0;
  if(!nama){ showToast(t('Isi nama layanan dulu')); return; }
  if(qty<=0 || harga<=0){ showToast(t('Isi qty dan harga layanan')); return; }
  const subtotal = qty*harga;
  const tanggal = document.getElementById('extraTanggal').value || todayISO();
  const estimasi = document.getElementById('extraEstimasi').value || null;

  /* Dulu Paket Bulanan biasa (non-Tempo) langsung insert satu-satu di sini
     TANPA batch_id begitu tombol ditekan -- beda dari Tempo yang sudah lebih
     dulu antre ke draftExtraItems lalu disimpan sekaligus lewat
     submitExtraServiceBatch() (dapat batch_id yang sama). Akibatnya kalau
     kasir menambah beberapa layanan tambahan Paket Bulanan sekaligus untuk
     satu pelanggan (mis. Handuk + Selimut + Sajadah dalam satu kunjungan),
     tiap baris jadi kartu Daftar Tugas sendiri-sendiri (regresi bug nyata,
     dilaporkan lewat screenshot: nama pelanggan & tanggal sama tapi kartu
     terpisah-pisah). Sekarang SEMUA tipe paket (Tempo maupun biasa) antre
     dulu ke draftExtraItems dengan cara yang sama, supaya submitExtraServiceBatch()
     selalu membubuhkan satu batch_id yang sama untuk seluruh layanan yang
     ditambahkan dalam satu sesi -- groupUsageRowsByBatch() (js/17-papan-laundry.js)
     lalu menggabungkannya jadi SATU kartu Daftar Tugas, apa pun jenis paketnya. */
  draftExtraItems.push({ tanggal, estimasi, nama, qty, satuan, harga, subtotal });
  document.getElementById('extraLayanan').value = '';
  document.getElementById('extraQty').value = '1';
  document.getElementById('extraHarga').value = '';
  renderExtraDraftList();
}
function renderExtraDraftList(){
  const wrap = document.getElementById('extraDraftListWrap');
  const el = document.getElementById('extraDraftList');
  if(draftExtraItems.length===0){ wrap.style.display = 'none'; el.innerHTML=''; return; }
  wrap.style.display = 'block';
  el.innerHTML = draftExtraItems.map((it,i)=>`
    <div class="item-line" style="align-items:center;">
      <span>${escapeHTML(it.nama)} (${it.qty} ${escapeHTML(it.satuan)})</span>
      <span style="display:flex;align-items:center;gap:8px;">
        ${rupiah(it.subtotal)}
        <button onclick="removeExtraDraftItem(${i})" style="background:none;border:none;color:var(--danger);font-size:15px;cursor:pointer;">✕</button>
      </span>
    </div>`).join('');
}
function removeExtraDraftItem(idx){
  draftExtraItems.splice(idx,1);
  renderExtraDraftList();
}
/* Edit transaksi per nota Tempo yang sudah tersimpan -- satu nota = satu
   kelompok baris subscription_usage (batch_id sama, atau satu baris lepas
   tanpa batch_id, lihat groupExtrasIntoTransactions()). Dipanggil dari tombol
   ✏️ di renderUsageList(). Memuat isinya ke draftExtraItems/form "Tambah
   Layanan Lain" yang SAMA dengan alur tambah baru -- persis seperti
   editTransaction() memuat nota reguler ke form Transaksi Baru -- supaya
   submitExtraServiceBatch() di bawah tinggal tahu ini mode edit (lewat
   editingUsageIds) dan mengganti baris lama dengan isi draft yang baru. */
function editUsageGroup(ids){
  const items = currentUsageList.filter(u=>ids.includes(u.id));
  if(items.length===0) return;
  editingUsageIds = ids.slice();
  editingUsageBatchId = items[0].batchId || null;
  draftExtraItems = items.map(u=>({ tanggal:u.tanggal, estimasi:u.estimasi||null, nama:u.layananNama, qty:u.qty, satuan:u.satuan, harga:u.harga, subtotal:u.subtotal }));
  const lastDate = items.reduce((max,u)=> u.tanggal>max?u.tanggal:max, items[0].tanggal);
  document.getElementById('extraTanggal').value = lastDate;
  document.getElementById('extraEstimasi').value = items[0].estimasi || '';
  renderExtraDraftList();
  const submitBtn = document.getElementById('extraBatchSubmitBtn');
  if(submitBtn) submitBtn.textContent = '💾 ' + t('Update Transaksi');
  const cancelBtn = document.getElementById('cancelEditUsageBtn');
  if(cancelBtn) cancelBtn.style.display = 'block';
  document.getElementById('extraLayanan').focus();
  showToast(t('Mode edit — ubah data lalu tekan Update Transaksi'));
}
function resetExtraServiceEditUI(){
  editingUsageIds = null;
  editingUsageBatchId = null;
  const submitBtn = document.getElementById('extraBatchSubmitBtn');
  if(submitBtn) submitBtn.textContent = '💾 ' + t('Simpan & Buat Nota');
  const cancelBtn = document.getElementById('cancelEditUsageBtn');
  if(cancelBtn) cancelBtn.style.display = 'none';
}
function cancelEditUsageGroup(){
  draftExtraItems = [];
  renderExtraDraftList();
  resetExtraServiceEditUI();
  showToast(t('Edit dibatalkan'));
}
async function submitExtraServiceBatch(){
  const s = subscriptions.find(x=>x.id===currentSubscriptionId);
  if(!s || draftExtraItems.length===0){ showToast(t('Tambahkan minimal 1 layanan dulu')); return; }
  const isEdit = !!(editingUsageIds && editingUsageIds.length>0);
  // Mode edit: pertahankan batch_id lama (kalau ada) supaya nota ini tetap
  // dikenali sebagai "transaksi yang sama" di Daftar Tugas/riwayat, bukan
  // dianggap kunjungan baru yang terpisah.
  const batchId = (isEdit && editingUsageBatchId) ? editingUsageBatchId : newBatchId();
  const insertedIds = [];
  const insertedRows = [];

  if(offlineMode || navigator.onLine === false){
    for(const it of draftExtraItems){
      const offUsgId = 'off_usg_' + Date.now() + '_' + Math.random().toString(36).slice(2,8);
      const payload = {
        subscription_id: s.id, user_id: shopOwnerId, tanggal: it.tanggal, estimasi: it.estimasi,
        type:'layanan_tambahan', layanan_nama: it.nama, qty: it.qty, satuan: it.satuan, harga: it.harga, subtotal: it.subtotal,
        batch_id: batchId
      };
      insertedIds.push(offUsgId);
      insertedRows.push({ id: offUsgId, subscriptionId: s.id, tanggal: it.tanggal, estimasi: it.estimasi, type: 'layanan_tambahan', layananNama: it.nama, qty: Number(it.qty)||0, satuan: it.satuan||'', harga: Number(it.harga)||0, subtotal: Number(it.subtotal)||0, workStatus: 'belum', batchId });
      await offlineEnqueue('ADD_USAGE', payload, offUsgId);
    }
    insertedRows.forEach(r => allWorkUsage.push(r));
    await offlineSaveSnapshot();
    draftExtraItems = [];
    renderExtraDraftList();
    resetExtraServiceEditUI();
    await refreshSubsDetail();
    showToast(t('Layanan tercatat (offline)'));
    openBatchUsageNotaOptions(insertedIds);
    return;
  }

  for(const it of draftExtraItems){
    const { data, error } = await sb.from('subscription_usage').insert({
      subscription_id: s.id, user_id: shopOwnerId, tanggal: it.tanggal, estimasi: it.estimasi,
      type:'layanan_tambahan', layanan_nama: it.nama, qty: it.qty, satuan: it.satuan, harga: it.harga, subtotal: it.subtotal,
      batch_id: batchId
    }).select().single();
    if(error){
      showToast(t('Gagal menyimpan salah satu layanan, coba lagi'));
      // Rollback baris baru yang sudah sempat masuk sebelum gagal di tengah --
      // data LAMA (kalau mode edit) belum disentuh sama sekali di titik ini
      // (insert selalu didahulukan, baris lama baru dihapus SETELAH semua
      // baris baru sukses, lihat di bawah), jadi tidak ada data yang hilang.
      // Dihapus satu per satu (bukan .in()) -- sama seperti deleteUsage(),
      // supaya konsisten dengan pola filter .eq('id', ..) yang sudah dipakai
      // di seluruh app ini untuk tabel subscription_usage.
      await Promise.all(insertedIds.map(id=> sb.from('subscription_usage').delete().eq('id', id)));
      return;
    }
    insertedIds.push(data.id);
    insertedRows.push({ id:data.id, subscriptionId:s.id, tanggal:data.tanggal, estimasi:data.estimasi||null, type:'layanan_tambahan', layananNama:data.layanan_nama, qty:Number(data.qty)||0, satuan:data.satuan||'', harga:Number(data.harga)||0, subtotal:Number(data.subtotal)||0, workStatus:'belum', batchId });
  }
  if(isEdit){
    const delResults = await Promise.all(editingUsageIds.map(id=> sb.from('subscription_usage').delete().eq('id', id)));
    const delErr = delResults.find(r=>r && r.error);
    if(delErr){
      showToast(t('Transaksi baru tersimpan, tapi gagal menghapus data lama -- muat ulang sebelum mengubah apa pun lagi'));
    } else {
      allWorkUsage = allWorkUsage.filter(u=>!editingUsageIds.includes(u.id));
    }
  }
  insertedRows.forEach(r=> allWorkUsage.push(r));
  draftExtraItems = [];
  renderExtraDraftList();
  resetExtraServiceEditUI();
  await refreshSubsDetail();
  showToast(isEdit ? t('Transaksi diperbarui') : t('Layanan tercatat'));
  openBatchUsageNotaOptions(insertedIds);
}
async function deleteUsage(id){
  const item = currentUsageList.find(u=>u.id===id);
  if(!item) return;
  const label = item.type==='layanan_tambahan' ? `${t('layanan')} "${item.layananNama}"` : t('catatan laundry masuk');
  if(!confirm(`${t('Hapus')} ${label} ${t('tanggal')} ${fmtDate(item.tanggal)}?`)) return;
  const { error } = await sb.from('subscription_usage').delete().eq('id', id);
  if(error){ showToast(t('Gagal menghapus catatan')); return; }
  allWorkUsage = allWorkUsage.filter(u=>u.id!==id);
  const subId = currentSubscriptionId;
  await refreshSubsDetail();
  showToast(t('Catatan dihapus'), {
    label: t('Urungkan'),
    onClick: async ()=>{
      const payload = item.type==='layanan_tambahan'
        ? { subscription_id: subId, user_id: shopOwnerId, tanggal: item.tanggal, estimasi: item.estimasi, type:'layanan_tambahan', layanan_nama: item.layananNama, qty: item.qty, satuan: item.satuan, harga: item.harga, subtotal: item.subtotal, batch_id: item.batchId||null }
        : { subscription_id: subId, user_id: shopOwnerId, tanggal: item.tanggal, estimasi: item.estimasi, berat_kg: item.berat, catatan: item.catatan, type:'pemakaian' };
      const { data, error: err2 } = await sb.from('subscription_usage').insert(payload).select().single();
      if(err2){ showToast(t('Gagal mengembalikan catatan')); return; }
      if(data && data.type==='layanan_tambahan'){
        // batch_id ikut dipulihkan (bukan sekadar isi lain) -- kalau item ini
        // aslinya bagian dari satu nota gabungan (lihat komentar loadAllWorkUsage()),
        // "Urungkan" tidak boleh diam-diam melepaskannya jadi kartu terpisah sendiri.
        allWorkUsage.push({ id:data.id, subscriptionId:subId, tanggal:data.tanggal, estimasi:data.estimasi||null, type:'layanan_tambahan', layananNama:data.layanan_nama, qty:Number(data.qty)||0, satuan:data.satuan||'', harga:Number(data.harga)||0, subtotal:Number(data.subtotal)||0, workStatus:'belum', batchId:data.batch_id||null });
      } else if(data){
        allWorkUsage.push({ id:data.id, subscriptionId:subId, tanggal:data.tanggal, estimasi:data.estimasi||null, type:'pemakaian', layananNama:'', qty:0, satuan:'', harga:0, subtotal:0, berat:Number(data.berat_kg)||0, catatan:data.catatan||'', workStatus:'belum' });
      }
      if(currentSubscriptionId===subId) await refreshSubsDetail();
      showToast(t('Catatan dikembalikan'));
    }
  });
}
/* Pembayaran bisa dicicil beberapa kali: angka yang diketik DITAMBAHKAN ke DP
   yang sudah ada (bukan menimpa), jadi tidak perlu menjumlah manual. Untuk
   membetulkan salah input, pakai "Koreksi total DP" (saveSubsDP). Batas atas
   per input dan total dijaga supaya angka tidak meledak. */
var DP_MAX = 10000000000;
async function tambahSubsDP(){
  const s = subscriptions.find(x=>x.id===currentSubscriptionId);
  if(!s) return;
  const input = document.getElementById('subsTambahDPInput');
  const tambah = Math.round(parseFloat(input.value) || 0);
  if(!(tambah>0)){ showToast(t('Isi jumlah pembayaran yang mau ditambahkan')); return; }
  const dpBaru = (s.dp||0) + tambah;
  if(dpBaru>DP_MAX){ showToast(t('Jumlah DP terlalu besar')); return; }
  const { error } = await sb.from('subscriptions').update({ dp: dpBaru }).eq('id', s.id);
  if(error){ showToast(t('Gagal menyimpan DP')); return; }
  const sebelum = s.dp||0;
  s.dp = dpBaru;
  input.value = '';
  showToast(`${t('DP ditambah')} ${rupiah(tambah)}: ${rupiah(sebelum)} → ${rupiah(dpBaru)}`);
  await refreshSubsDetail();
}
async function saveSubsDP(){
  const s = subscriptions.find(x=>x.id===currentSubscriptionId);
  if(!s) return;
  const dp = Math.min(Math.max(Math.round(parseFloat(document.getElementById('subsDPInput').value) || 0), 0), DP_MAX);
  const { error } = await sb.from('subscriptions').update({ dp }).eq('id', s.id);
  if(error){ showToast(t('Gagal menyimpan DP')); return; }
  s.dp = dp;
  showToast(t('DP disimpan'));
  await refreshSubsDetail();
}
/* Tutup siklus Tempo SEBELUM tagihannya lunas, lalu pindahkan sisanya ke siklus
   baru (kolom subscriptions.saldo_sebelumnya). Pencatatan berbasis kas: transaksi
   penutup HANYA sebesar uang yang benar-benar sudah masuk (s.dp), dengan satu
   baris minus "Sisa dipindahkan ke Tempo baru" supaya jumlah item = total. Sisa
   itu baru jadi omset saat dilunasi di siklus baru (lewat baris "Sisa Tagihan
   Periode Sebelumnya" di transaksi penutup siklus itu) -- jadi tidak pernah
   terhitung dobel. Urutan: update subscription DULU (sisa tersimpan), baru
   hapus catatan kunjungan; kalau hapus gagal, update dibatalkan lagi. */
async function tutupTempoPindahSisa(){
  const s = subscriptions.find(x=>x.id===currentSubscriptionId);
  if(!s || !s._calc || !isTempo(s)) return;
  const calc = s._calc;
  const dibayar = s.dp||0;
  const sisa = calc.sisaBayar;
  if(sisa<=0){ showToast(t('Tidak ada sisa tagihan untuk dipindahkan')); return; }
  if(dibayar<=0){ showToast(t('Catat pembayaran (DP) dulu sebelum memindahkan sisa')); return; }
  const confirmMsg = `${t('Tutup siklus Tempo ini?')}\n\n${t('Sudah dibayar')}: ${rupiah(dibayar)} → ${t('masuk Laporan & Riwayat sebagai transaksi lunas')}\n${t('Sisa')}: ${rupiah(sisa)} → ${t('dipindahkan jadi tagihan pertama di Tempo baru')}`;
  if(!confirm(confirmMsg)) return;
  const extras = currentUsageList.filter(u=>u.type==='layanan_tambahan');
  const items = [];
  if(calc.excessCost>0) items.push({ nama:t('Kelebihan Kuota'), qty:calc.excessKg, satuan:'kg', harga:calc.excessRate, subtotal:calc.excessCost });
  extras.forEach(u=>{ items.push({ nama:u.layananNama, qty:u.qty, satuan:u.satuan, harga:u.harga, subtotal:u.subtotal }); });
  if(calc.saldo>0) items.push({ nama:t('Sisa Tagihan Periode Sebelumnya'), qty:1, satuan:'', harga:calc.saldo, subtotal:calc.saldo });
  items.push({ nama:t('Sisa dipindahkan ke Tempo baru'), qty:1, satuan:'', harga:-sisa, subtotal:-sisa });
  const today = todayISO();
  const kunjunganCount = groupExtrasIntoTransactions(extras).length;
  const catatan = `${t('Pembayaran Tempo (Bayar Nanti) - rekap')} ${kunjunganCount} ${currentLang==='en' ? (kunjunganCount===1?'visit':'visits') : t('kunjungan')} — ${t('sisa')} ${rupiah(sisa)} ${t('dipindahkan ke Tempo baru')}`;
  const { data, error } = await sb.from('transactions').insert({
    user_id: shopOwnerId, kode: await nextKode(), nama:s.nama, hp:s.hp, tanggal: today,
    estimasi:null, items, diskon:0, total: dibayar, dp: dibayar,
    status:'lunas', lunas_at: today, catatan,
    ...(s.outletId ? { outlet_id: s.outletId } : (currentOutletId ? { outlet_id: currentOutletId } : {}))
  }).select().single();
  if(error){ showToast(t('Gagal membuat catatan pembayaran')); return; }
  transactions.push({
    id:data.id, kode:data.kode, nama:data.nama, hp:data.hp, tanggal:data.tanggal, estimasi:data.estimasi,
    items:data.items, diskon:Number(data.diskon), total:Number(data.total), dp:Number(data.dp),
    status:data.status, lunasAt:data.lunas_at||null, catatan:data.catatan, outletId: data.outlet_id!=null ? String(data.outlet_id) : null
  });
  const prev = { dp:s.dp, saldo:s.saldoSebelumnya||0, statusBayar:s.statusBayar, lunasAt:s.lunasAt, transactionId:s.transactionId };
  const { error: errSub } = await sb.from('subscriptions').update({
    status_bayar:'belum', dp:0, saldo_sebelumnya: sisa, lunas_at: today, transaction_id: data.id
  }).eq('id', s.id);
  if(errSub){
    showToast(t('Pembayaran tercatat, tapi gagal memindahkan sisa -- muat ulang sebelum mengubah apa pun lagi'));
    await refreshSubsDetail(); renderSubscriptions(); return;
  }
  const { error: errUsageDelete } = await sb.from('subscription_usage').delete().eq('subscription_id', s.id);
  if(errUsageDelete){
    await sb.from('subscriptions').update({
      status_bayar:prev.statusBayar, dp:prev.dp, saldo_sebelumnya:prev.saldo, lunas_at:prev.lunasAt, transaction_id:prev.transactionId
    }).eq('id', s.id);
    showToast(t('Pembayaran tercatat, tapi gagal mereset catatan kunjungan Tempo -- muat ulang sebelum mengubah apa pun lagi'));
    await refreshSubsDetail(); renderSubscriptions(); return;
  }
  allWorkUsage = allWorkUsage.filter(u=>u.subscriptionId!==s.id);
  s.statusBayar = 'belum'; s.dp = 0; s.saldoSebelumnya = sisa; s.lunasAt = today; s.transactionId = data.id;
  s.tempoTotal = sisa; s.tempoCount = 0;
  currentUsageList = [];
  showToast(`${t('Siklus ditutup. Sisa')} ${rupiah(sisa)} ${t('dipindahkan ke Tempo baru.')}`);
  await refreshSubsDetail();
  renderSubscriptions();
}
/* Tutup Paket Bulanan secara manual: dipakai kalau kuota sudah habis dan sudah
   LUNAS tapi tanggal periode belum lewat, supaya paketnya tidak terus muncul di
   daftar "Aktif". Hanya mengubah kolom subscriptions.status ('selesai'); data
   kuota, tagihan, dan transaksi lunas TIDAK disentuh, jadi bisa dibuka kembali. */
async function tutupPaketBulanan(){
  const s = subscriptions.find(x=>x.id===currentSubscriptionId);
  if(!s || isTempo(s)) return;
  if(s.statusBayar!=='lunas'){ showToast(t('Lunasi paket ini dulu sebelum menutupnya')); return; }
  if(!confirm(t('Tutup paket ini? Paket tidak lagi muncul di daftar Aktif (data & riwayat tetap tersimpan, bisa dibuka kembali).'))) return;
  const { error } = await sb.from('subscriptions').update({ status:'selesai' }).eq('id', s.id);
  if(error){ showToast(t('Gagal menutup paket')); return; }
  s.status = 'selesai';
  showToast(t('Paket ditutup'));
  await refreshSubsDetail();
  renderSubscriptions();
}
async function bukaKembaliPaketBulanan(){
  const s = subscriptions.find(x=>x.id===currentSubscriptionId);
  if(!s || isTempo(s) || s.status!=='selesai') return;
  const { error } = await sb.from('subscriptions').update({ status:'aktif' }).eq('id', s.id);
  if(error){ showToast(t('Gagal membuka kembali paket')); return; }
  s.status = 'aktif';
  showToast(t('Paket dibuka kembali'));
  await refreshSubsDetail();
  renderSubscriptions();
}
async function markSubsLunas(){
  const s = subscriptions.find(x=>x.id===currentSubscriptionId);
  if(!s || !s._calc) return;
  const tempo = isTempo(s);
  if(tempo && s._calc.totalTagihan<=0){ showToast(t('Belum ada laundry yang tercatat untuk ditagih')); return; }
  const carryOverPreview = tempo ? (s._calc.lebihBayar||0) : 0;
  const confirmMsg = tempo
    ? `${t('Tandai seluruh tagihan Tempo pelanggan ini LUNAS? Rekap transaksi akan masuk ke Laporan & Riwayat Transaksi, lalu catatan kunjungan di sini direset untuk siklus bayar berikutnya.')}${carryOverPreview>0 ? ` ${t('Kelebihan bayar')} ${rupiah(carryOverPreview)} ${t('akan disimpan jadi saldo untuk laundry berikutnya (bukan dikembalikan tunai).')}` : ''}`
    : t('Tandai periode paket ini LUNAS? Tagihan akan otomatis masuk ke Laporan & Riwayat Transaksi.');
  if(!confirm(confirmMsg)) return;
  const calc = s._calc;
  const extras = currentUsageList.filter(u=>u.type==='layanan_tambahan');
  const items = [];
  if(!tempo) items.push({ nama:`${t('Paket Bulanan')} - ${s.paketNama}`, qty:1, satuan:t('paket'), harga:s.hargaPaket, subtotal:s.hargaPaket });
  if(calc.excessCost>0) items.push({ nama:t('Kelebihan Kuota'), qty:calc.excessKg, satuan:'kg', harga:calc.excessRate, subtotal:calc.excessCost });
  extras.forEach(u=>{
    items.push({ nama:u.layananNama, qty:u.qty, satuan:u.satuan, harga:u.harga, subtotal:u.subtotal });
  });
  if(tempo && calc.saldo>0) items.push({ nama:t('Sisa Tagihan Periode Sebelumnya'), qty:1, satuan:'', harga:calc.saldo, subtotal:calc.saldo });
  const today = todayISO();
  const kunjunganCount = tempo ? groupExtrasIntoTransactions(extras).length : 0;
  const catatan = tempo
    ? `${t('Pembayaran Tempo (Bayar Nanti) - rekap')} ${kunjunganCount} ${currentLang==='en' ? (kunjunganCount===1?'visit':'visits') : t('kunjungan')}`
    : `${t('Pembayaran Paket Bulanan periode')} ${fmtDate(s.tanggalMulai)} - ${fmtDate(s.tanggalSelesai)}`;
  const { data, error } = await sb.from('transactions').insert({
    user_id: shopOwnerId, kode: await nextKode(), nama:s.nama, hp:s.hp, tanggal: today,
    estimasi:null, items, diskon:0, total: calc.totalTagihan, dp: calc.totalTagihan,
    status:'lunas', lunas_at: today, catatan,
    // outlet_id harus ikut kebawa dari outlet pelanggan paket/tempo-nya SENDIRI
    // (s.outletId), bukan cuma konteks operasional aktif saat ini (currentOutletId)
    // -- supaya transaksi pelunasan ini tetap kelihatan di Riwayat/Papan/Laporan
    // saat difilter ke outlet pelanggan itu, sama seperti submitTransaction().
    ...(s.outletId ? { outlet_id: s.outletId } : (currentOutletId ? { outlet_id: currentOutletId } : {}))
  }).select().single();
  if(error){ showToast(t('Gagal membuat catatan pembayaran')); return; }
  transactions.push({
    id:data.id, kode:data.kode, nama:data.nama, hp:data.hp, tanggal:data.tanggal, estimasi:data.estimasi,
    items:data.items, diskon:Number(data.diskon), total:Number(data.total), dp:Number(data.dp),
    status:data.status, lunasAt:data.lunas_at||null, catatan:data.catatan, outletId: data.outlet_id!=null ? String(data.outlet_id) : null
  });
  if(tempo){
    const carryOver = calc.lebihBayar||0;
    /* REGRESI (audit): dulu kedua panggilan di bawah TIDAK diperiksa benar --
       delete() subscription_usage malah tidak diperiksa SAMA SEKALI, dan
       state lokal (s.statusBayar dkk, allWorkUsage, currentUsageList) selalu
       ditimpa TANPA SYARAT walau update()/delete() di atas gagal. Akibatnya
       tombol "Tandai Lunas" bisa kelihatan sudah beres padahal DB masih
       yang lama -- muncul lagi salah setelah reload, dan retry bisa bikin
       transaksi pelunasan dobel (transaksi di atas SUDAH kebentuk duluan
       lepas dari hasil 2 panggilan ini). Sekarang: berhenti SEBELUM mengubah
       state lokal kalau salah satu gagal, dan refresh dari DB biar UI selalu
       mencerminkan keadaan SEBENARNYA (bukan yang diasumsikan berhasil). */
    const { error: errUsageDelete } = await sb.from('subscription_usage').delete().eq('subscription_id', s.id);
    if(errUsageDelete){
      showToast(t('Pembayaran tercatat, tapi gagal mereset catatan kunjungan Tempo -- muat ulang sebelum mengubah apa pun lagi'));
      await refreshSubsDetail(); renderSubscriptions(); return;
    }
    allWorkUsage = allWorkUsage.filter(u=>u.subscriptionId!==s.id);
    const { error: err2 } = await sb.from('subscriptions').update({
      status_bayar:'belum', dp: carryOver, saldo_sebelumnya: 0, lunas_at: today, transaction_id: data.id
    }).eq('id', s.id);
    if(err2){
      showToast(t('Pembayaran tercatat, tapi gagal mereset status Tempo -- muat ulang sebelum mengubah apa pun lagi'));
      await refreshSubsDetail(); renderSubscriptions(); return;
    }
    s.statusBayar = 'belum'; s.dp = carryOver; s.saldoSebelumnya = 0; s.lunasAt = today; s.transactionId = data.id;
    s.tempoTotal = 0; s.tempoCount = 0;
    currentUsageList = [];
    showToast(carryOver>0
      ? `${t('Pembayaran tercatat. Kelebihan')} ${rupiah(carryOver)} ${t('disimpan jadi saldo untuk laundry berikutnya.')}`
      : t('Pembayaran tercatat & masuk ke laporan omset. Siklus baru dimulai.'));
  } else {
    const { error: err2 } = await sb.from('subscriptions').update({
      status_bayar:'lunas', dp: calc.totalTagihan, lunas_at: today, transaction_id: data.id
    }).eq('id', s.id);
    if(err2){
      showToast(t('Pembayaran tercatat, tapi gagal update status paket -- muat ulang sebelum mengubah apa pun lagi'));
      await refreshSubsDetail(); renderSubscriptions(); return;
    }
    s.statusBayar = 'lunas'; s.dp = calc.totalTagihan; s.lunasAt = today; s.transactionId = data.id;
    showToast(t('Paket ditandai lunas & masuk ke laporan omset'));
  }
  await refreshSubsDetail();
  renderSubscriptions();
}
function subsInvoiceTextWA(s){
  const calc = s._calc || { excessKg:0, excessCost:0, excessRate:0, totalTagihan:s.hargaPaket, sisaBayar:s.hargaPaket-(s.dp||0), lebihBayar:Math.max((s.dp||0)-s.hargaPaket,0), lunasNow:s.statusBayar==='lunas' };
  const tempo = isTempo(s);
  const lines = [];
  const hdr = notaHeaderInfo(s.outletId);
  lines.push(`*${hdr.nama}*`);
  if(hdr.subtitle) lines.push(hdr.subtitle);
  if(hdr.alamat) lines.push(hdr.alamat);
  if(hdr.telp) lines.push(hdr.telp);
  lines.push('-------------------------------');
  lines.push(`${t('Pelanggan')}  : ${s.nama}`);
  if(tempo){
    const extras = currentUsageList.filter(u=>u.type==='layanan_tambahan')
      .slice().sort((a,b)=> a.tanggal<b.tanggal?-1:(a.tanggal>b.tanggal?1:0));
    const latest = extras[extras.length-1];
    lines.push(`${t('Jenis')}      : ${t('Tempo (Bayar Nanti)')}`);
    lines.push(`${t('Terdaftar')}  : ${fmtDate(s.tanggalMulai)}`);
    if(latest){
      lines.push('-------------------------------');
      lines.push(`*${t('Timbangan Sekarang')}*`);
      lines.push(`*${fmtDate(latest.tanggal)} — ${latest.layananNama} : ${fmtKg(latest.qty)} ${latest.satuan} x ${rupiah(latest.harga)} = ${rupiah(latest.subtotal)}*`);
    }
    lines.push('-------------------------------');
    lines.push(`*${t('Rekap Riwayat Transaksi (Belum Ditagih)')}*`);
    lines.push(...extraGroupLinesWA(extras));
  } else {
    lines.push(`${t('Paket')}      : ${s.paketNama}`);
    lines.push(`${t('Periode')}    : ${fmtDate(s.tanggalMulai)} - ${fmtDate(s.tanggalSelesai)}`);
    lines.push('-------------------------------');
    lines.push(`${t('Terpakai')}   : ${fmtKg(s.terpakai)} / ${fmtKg(s.kuotaKg)} kg`);
    lines.push(`${t('Harga Paket')} : ${rupiah(s.hargaPaket)}`);
    if(calc.excessCost>0) lines.push(`${t('Kelebihan')}  : ${fmtKg(calc.excessKg)} kg x ${rupiah(calc.excessRate)} = ${rupiah(calc.excessCost)}`);
    currentUsageList.filter(u=>u.type==='layanan_tambahan')
      .slice().sort((a,b)=> a.tanggal<b.tanggal?-1:(a.tanggal>b.tanggal?1:0))
      .forEach((u,i)=>{
        lines.push(`${padNo(i+1)}. ${u.layananNama} : ${fmtKg(u.qty)} ${u.satuan} x ${rupiah(u.harga)} = ${rupiah(u.subtotal)}`);
      });
  }
  lines.push('-------------------------------');
  if(calc.saldo>0) lines.push(`${t('Sisa Tagihan Periode Lalu')} : ${rupiah(calc.saldo)}`);
  lines.push(`*${t('TOTAL TAGIHAN')} : ${rupiah(calc.totalTagihan)}*`);
  lines.push(`${t('Sudah Dibayar')} : ${rupiah(s.dp||0)}`);
  lines.push(`${t('Sisa Bayar')} : ${rupiah(calc.sisaBayar)}`);
  if(calc.lebihBayar>0) lines.push(`${t('Kelebihan Bayar')} : ${rupiah(calc.lebihBayar)} (${t('saldo untuk laundry berikutnya, bukan kembalian')})`);
  lines.push(`${t('Status')}     : ${calc.lunasNow ? t('LUNAS') : t('BELUM LUNAS')}`);
  lines.push('-------------------------------');
  lines.push(settings.note || t('Terima kasih'));
  lines.push(...notaFooterLinesWA());
  return lines.join('\n');
}
function buildSubsInvoicePDFLines(s){
  const calc = s._calc || { excessKg:0, excessCost:0, excessRate:0, totalTagihan:s.hargaPaket, sisaBayar:s.hargaPaket-(s.dp||0), lebihBayar:Math.max((s.dp||0)-s.hargaPaket,0), lunasNow:s.statusBayar==='lunas' };
  const tempo = isTempo(s);
  const L = [];
  const div = '--------------------------------';
  const hdr = notaHeaderInfo(s.outletId);
  L.push({t: hdr.nama, c:true, b:true, s:12});
  if(hdr.subtitle) L.push({t: hdr.subtitle, c:true, s:8});
  if(hdr.alamat) L.push({t: hdr.alamat, c:true, s:8});
  if(hdr.telp) L.push({t: hdr.telp, c:true, s:8});
  L.push({t: div, s:9});
  L.push({t: tempo ? t('REKAP TAGIHAN TEMPO') : t('TAGIHAN PAKET BULANAN'), c:true, b:true, s:10});
  L.push({t:`${t('Pelanggan')}  : ${s.nama}`, s:9, indent:13});
  if(tempo){
    const extras = currentUsageList.filter(u=>u.type==='layanan_tambahan')
      .slice().sort((a,b)=> a.tanggal<b.tanggal?-1:(a.tanggal>b.tanggal?1:0));
    const latest = extras[extras.length-1];
    L.push({t:`${t('Jenis')}      : ${t('Tempo (Bayar Nanti)')}`, s:9, indent:13});
    L.push({t:`${t('Terdaftar')}  : ${fmtDate(s.tanggalMulai)}`, s:9, indent:13});
    if(latest){
      L.push({t: div, s:9});
      L.push({t:t('TIMBANGAN SEKARANG'), b:true, s:9});
      L.push({t:`${fmtDate(latest.tanggal)} — ${latest.layananNama} : ${fmtKg(latest.qty)} ${latest.satuan} x ${rupiah(latest.harga)} = ${rupiah(latest.subtotal)}`, b:true, s:11});
    }
    L.push({t: div, s:9});
    L.push({t:t('REKAP RIWAYAT TRANSAKSI (BELUM DITAGIH)'), b:true, s:9});
    L.push(...extraGroupLinesPDF(extras));
  } else {
    L.push({t:`${t('Paket')}      : ${s.paketNama}`, s:9, indent:13});
    L.push({t:`${t('Periode')}    : ${fmtDate(s.tanggalMulai)} - ${fmtDate(s.tanggalSelesai)}`, s:9, indent:13});
    L.push({t: div, s:9});
    L.push({t:`${t('Terpakai')}    : ${fmtKg(s.terpakai)} / ${fmtKg(s.kuotaKg)} kg`, s:9, indent:14});
    L.push({t:`${t('Harga Paket')} : ${rupiah(s.hargaPaket)}`, s:9, indent:14});
    if(calc.excessCost>0) L.push({t:`${t('Kelebihan')}   : ${fmtKg(calc.excessKg)} kg x ${rupiah(calc.excessRate)} = ${rupiah(calc.excessCost)}`, s:8, indent:14});
    currentUsageList.filter(u=>u.type==='layanan_tambahan')
      .slice().sort((a,b)=> a.tanggal<b.tanggal?-1:(a.tanggal>b.tanggal?1:0))
      .forEach((u,i)=>{
        L.push({t:`${padNo(i+1)}. ${u.layananNama} : ${fmtKg(u.qty)} ${u.satuan} x ${rupiah(u.harga)} = ${rupiah(u.subtotal)}`, s:8, indent:4});
      });
  }
  L.push({t: div, s:9});
  if(calc.saldo>0) L.push({t:`${t('Sisa Tagihan Periode Lalu')} : ${rupiah(calc.saldo)}`, s:9, indent:17});
  L.push({t:`${t('Total Tagihan')}  : ${rupiah(calc.totalTagihan)}`, b:true, s:9, indent:17});
  L.push({t:`${t('Sudah Dibayar')}  : ${rupiah(s.dp||0)}`, s:9, indent:17});
  L.push({t:`${t('Sisa Bayar')}     : ${rupiah(calc.sisaBayar)}`, s:9, indent:17});
  if(calc.lebihBayar>0) L.push({t:`${t('Kelebihan Bayar')} : ${rupiah(calc.lebihBayar)} (${t('saldo laundry berikutnya')})`, s:8, indent:17});
  L.push({t:`${t('Status')}         : ${calc.lunasNow ? t('LUNAS') : t('BELUM LUNAS')}`, s:9, indent:17});
  L.push({t: div, s:9});
  L.push({t: settings.note || t('Terima kasih'), c:true, s:8});
  L.push(...notaFooterLinesPDF());
  return L;
}
function openSubsInvoiceShare(){
  const s = subscriptions.find(x=>x.id===currentSubscriptionId);
  if(!s) return;
  document.getElementById('subsInvoiceShareModal').classList.add('show');
}
function closeSubsInvoiceShare(){
  document.getElementById('subsInvoiceShareModal').classList.remove('show');
}
function sendSubsInvoiceWA(target){
  const s = subscriptions.find(x=>x.id===currentSubscriptionId);
  if(!s) return;
  if(!s.hp){ showToast(t('No. WhatsApp pelanggan belum diisi')); closeSubsInvoiceShare(); return; }
  openWA(normalizePhone(s.hp), subsInvoiceTextWA(s), target);
  closeSubsInvoiceShare();
}
async function downloadSubsInvoiceImage(){
  const s = subscriptions.find(x=>x.id===currentSubscriptionId);
  if(!s) return;
  await shareOrDownloadNotaImage(buildSubsInvoicePDFLines(s), `${t('Tagihan')}-${(s.nama||t('pelanggan')).replace(/\s+/g,'-')}`, 80, `${t('Tagihan paket')} - ${s.nama}`);
  closeSubsInvoiceShare();
}
/* Tombol "Kirim via WhatsApp" -- pakai shareNotaViaWhatsApp() (js/10-nota-cetak.js),
   BUKAN shareOrDownloadNotaImage() yang dipakai downloadSubsInvoiceImage()
   (tombol "Simpan sebagai Gambar") -- lihat komentar shareNotaViaWhatsApp(). */
async function sendSubsInvoiceImageWA(){
  const s = subscriptions.find(x=>x.id===currentSubscriptionId);
  if(!s) return;
  await shareNotaViaWhatsApp(buildSubsInvoicePDFLines(s), `${t('Tagihan')}-${(s.nama||t('pelanggan')).replace(/\s+/g,'-')}`, 80, s.hp);
  closeSubsInvoiceShare();
}
async function downloadSubsInvoicePDF(){
  const s = subscriptions.find(x=>x.id===currentSubscriptionId);
  if(!s) return;
  await shareOrDownloadNotaPDF(buildSubsInvoicePDFLines(s), `${t('Tagihan')}-${(s.nama||t('pelanggan')).replace(/\s+/g,'-')}`, 80, `${t('Tagihan paket')} - ${s.nama}`);
  closeSubsInvoiceShare();
}
function editSubscription(){
  const s = subscriptions.find(x=>x.id===currentSubscriptionId);
  if(!s) return;
  editingSubscriptionId = s.id;
  document.getElementById('subsModalTitle').textContent = t('Edit Pelanggan Paket');
  document.getElementById('subsSubmitBtn').textContent = t('Simpan Perubahan');
  document.getElementById('subsNama').value = s.nama;
  document.getElementById('subsHP').value = s.hp||'';
  document.getElementById('subsKuota').value = s.kuotaKg;
  document.getElementById('subsTanggalMulai').value = s.tanggalMulai;
  document.getElementById('subsTipe').value = isTempo(s) ? 'tempo' : 'bulanan';
  onSubsTipeChange();
  populateSubsPaketSelect();
  const paketOpt = serviceCatalog.find(p=>p.type==='paket' && p.nama===s.paketNama);
  if(paketOpt) document.getElementById('subsPaket').value = paketOpt.id;
  updateSubsEndPreview();
  closeSubsDetail();
  document.getElementById('subsModal').classList.add('show');
}
async function deleteSubscription(){
  const s = subscriptions.find(x=>x.id===currentSubscriptionId);
  if(!s) return;
  if(!confirm(`${t('Hapus pelanggan paket')} "${s.nama}"? ${t('Semua riwayat pemakaian & layanan tambahan periode ini juga akan terhapus.')}`)) return;
  const usageSnapshot = currentUsageList.slice(); // snapshot SEBELUM dihapus, dipakai Undo di bawah
  const { error: errUsage } = await sb.from('subscription_usage').delete().eq('subscription_id', s.id);
  if(errUsage){ showToast(t('Gagal menghapus riwayat pemakaian paket')); return; }
  allWorkUsage = allWorkUsage.filter(u=>u.subscriptionId!==s.id);
  const { error } = await sb.from('subscriptions').delete().eq('id', s.id);
  if(error){ showToast(t('Gagal menghapus paket')); return; }
  subscriptions = subscriptions.filter(x=>x.id!==s.id);
  closeSubsDetail();
  renderSubscriptions();
  /* Tercatat di edit_log + ADA Undo sekarang -- dulu TIDAK ADA keduanya sama
     sekali untuk hapus pelanggan paket: penghapusan permanen senyap paling
     parah di app (bisa menyembunyikan pendapatan paket yang sudah lunas
     berbulan-bulan dari Laporan, tanpa jejak & tanpa cara mengembalikan). */
  await logEditHistory('subscription', s.id, [{ field:'_deleted', label:t('Dihapus'), from:`${s.nama} — ${s.paketNama||t('Tempo')}`, to:t('dihapus') }]);
  showToast(t('Pelanggan paket dihapus'), {
    label: t('Urungkan'),
    onClick: async ()=>{
      const { data, error: errRestore } = await sb.from('subscriptions').insert({
        user_id: shopOwnerId, nama: s.nama, hp: s.hp, paket_nama: s.paketNama, harga_paket: s.hargaPaket,
        harga_lebih_kg: s.hargaLebihKg, kuota_kg: s.kuotaKg, tanggal_mulai: s.tanggalMulai, tanggal_selesai: s.tanggalSelesai,
        status: s.status, status_bayar: s.statusBayar, dp: s.dp, saldo_sebelumnya: s.saldoSebelumnya||0, lunas_at: s.lunasAt, transaction_id: s.transactionId,
        ...(s.outletId ? { outlet_id: s.outletId } : {})
      }).select().single();
      if(errRestore){ showToast(t('Gagal mengembalikan pelanggan paket')); return; }
      const restored = {
        id:data.id, nama:data.nama, hp:data.hp, paketNama:data.paket_nama, hargaPaket:Number(data.harga_paket)||0,
        hargaLebihKg:Number(data.harga_lebih_kg)||0, kuotaKg:Number(data.kuota_kg)||0,
        tanggalMulai:data.tanggal_mulai, tanggalSelesai:data.tanggal_selesai, status:data.status||'aktif',
        statusBayar:data.status_bayar||'belum', dp:Number(data.dp)||0, saldoSebelumnya:Number(data.saldo_sebelumnya)||0, lunasAt:data.lunas_at||null,
        transactionId:data.transaction_id||null, terpakai:0, outletId: data.outlet_id!=null ? String(data.outlet_id) : null
      };
      subscriptions.push(restored);
      // Pulihkan juga SEMUA riwayat pemakaian/layanan tambahan yang ikut
      // terhapus -- kalau tidak, pelanggan "kembali" tapi riwayatnya kosong.
      for(const u of usageSnapshot){
        const payload = u.type==='layanan_tambahan'
          ? { subscription_id: restored.id, user_id: shopOwnerId, tanggal: u.tanggal, estimasi: u.estimasi, type:'layanan_tambahan', layanan_nama: u.layananNama, qty: u.qty, satuan: u.satuan, harga: u.harga, subtotal: u.subtotal, batch_id: u.batchId||null }
          : { subscription_id: restored.id, user_id: shopOwnerId, tanggal: u.tanggal, estimasi: u.estimasi, berat_kg: u.berat, catatan: u.catatan, type:'pemakaian' };
        const { data: uData, error: uErr } = await sb.from('subscription_usage').insert(payload).select().single();
        if(uErr || !uData) continue;
        if(uData.type==='layanan_tambahan'){
          allWorkUsage.push({ id:uData.id, subscriptionId:restored.id, tanggal:uData.tanggal, estimasi:uData.estimasi||null, type:'layanan_tambahan', layananNama:uData.layanan_nama, qty:Number(uData.qty)||0, satuan:uData.satuan||'', harga:Number(uData.harga)||0, subtotal:Number(uData.subtotal)||0, workStatus:'belum', batchId:uData.batch_id||null });
        } else {
          allWorkUsage.push({ id:uData.id, subscriptionId:restored.id, tanggal:uData.tanggal, estimasi:uData.estimasi||null, type:'pemakaian', layananNama:'', qty:0, satuan:'', harga:0, subtotal:0, berat:Number(uData.berat_kg)||0, catatan:uData.catatan||'', workStatus:'belum' });
        }
      }
      renderSubscriptions();
      await logEditHistory('subscription', restored.id, [{ field:'_restored', label:t('Dikembalikan'), from:t('terhapus'), to:`${restored.nama} — ${restored.paketNama||t('Tempo')}` }]);
      showToast(t('Pelanggan paket dikembalikan'));
    }
  });
}

