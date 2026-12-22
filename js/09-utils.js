/* ===================== UTIL ===================== */
function rupiah(n){
  n = Math.round(n||0);
  return 'Rp' + n.toLocaleString('id-ID');
}
/* Versi singkat rupiah buat label yang ruangnya sempit (mis. label di atas
   tiap bar grafik tren) -- rupiah() lengkap tetap dipakai di title/hover. */
function rupiahRingkas(n){
  n = Math.round(n||0);
  if(n>=1000000) return String(Math.round(n/100000)/10).replace('.',',') + 'jt';
  if(n>=1000) return Math.round(n/1000) + 'rb';
  return String(n);
}
/* Locale tanggal mengikuti bahasa tampilan: nama bulan tidak boleh Indonesia
   ('Des') saat app diset English ('Dec'). Angka uang tetap id-ID (Rp1.000). */
function dateLocale(){ return currentLang==='en' ? 'en-GB' : 'id-ID'; }
function fmtDate(iso){
  if(!iso) return '-';
  const d = new Date(iso+'T00:00:00');
  return d.toLocaleDateString(dateLocale(), { day:'2-digit', month:'short', year:'numeric' });
}
/* Konversi object Date (hasil operasi LOKAL seperti setDate()/new Date(y,m,d))
   ke string YYYY-MM-DD dari komponen Y/M/D LOKAL -- BUKAN toISOString()
   (yang selalu convert ke UTC dulu, menggeser mundur ke tanggal sebelumnya
   untuk SEMUA zona waktu Indonesia -- WIB/WITA/WIT semua UTC+, lihat bug
   nyata yang pernah terjadi karena ini di todayISO()/addOneMonthClamped()/
   papanHapusDateThreshold()). */
function toISODateLocal(d){
  return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;
}
function todayISO(){ return toISODateLocal(new Date()); }
/* "2026-07" dikurangi 5 -> "2026-02" (dipakai Laporan buat tahu apakah tren
   6-bulan butuh data lebih lama dari window yang sudah termuat). */
function monthsBeforeYM(ym, n){
  const [y,m] = ym.split('-').map(Number);
  const total = (y*12 + (m-1)) - n;
  const ny = Math.floor(total/12), nm = total%12;
  return `${ny}-${String(nm+1).padStart(2,'0')}`;
}
/* Ambil SEMUA baris query Supabase lewat .range() berulang -- REST API
   Supabase diam-diam membatasi maksimal ~1000 baris per request (dibatasi di
   server, bukan oleh .limit() di client), jadi query tanpa paginasi KEPOTONG
   begitu tabelnya sudah lebih dari itu, tanpa error apa pun. queryBuilderFn
   dipanggil ULANG tiap halaman (bukan dipakai ulang) karena query builder
   Supabase sekali pakai -- harus function yang membangun query baru tiap
   panggil, lalu .range(from,to) ditambahkan di atasnya di sini. */
const SUPABASE_PAGE_SIZE = 1000;
async function fetchAllRows(queryBuilderFn){
  let all = [], from = 0;
  while(true){
    const { data, error } = await queryBuilderFn().range(from, from + SUPABASE_PAGE_SIZE - 1);
    if(error) return { data: all, error };
    all = all.concat(data || []);
    if(!data || data.length < SUPABASE_PAGE_SIZE) break;
    from += SUPABASE_PAGE_SIZE;
  }
  return { data: all, error: null };
}
/* Ambang batas (10 tahun) untuk mendeteksi paket langganan 'seumurhidup' dari
   TANGGAL paid_until saja (app_subscriptions tidak menyimpan paket mana yang
   dibeli, cuma tanggal hasil akhirnya). Paket ini pakai hari:36500 (~100
   tahun, lihat SUBSCRIPTION_PLANS di js/00-globals.js) supaya lewat jalur
   perhitungan tanggal yang sama dengan paket lain -- paket lain paling lama
   cuma 365 hari dari kapan pun basisnya dihitung, jadi paid_until di atas
   ambang ini pasti berasal dari paket Seumur Hidup. Dipakai di badge/Pengaturan
   langganan milik toko sendiri (js/03-langganan.js) MAUPUN ringkasan Admin
   Platform (js/05-admin.js) supaya keduanya konsisten menampilkan "Seumur
   Hidup", bukan tanggal ~100 tahun ke depan yang membingungkan. */
const LIFETIME_DAYS_THRESHOLD = 3650;
function isLifetimePaidUntil(paidUntil){
  if(!paidUntil) return false;
  return (new Date(paidUntil) - new Date()) / (24*60*60*1000) >= LIFETIME_DAYS_THRESHOLD;
}
/* Uang yang BENAR-BENAR sudah diterima kas dari satu transaksi, apapun
   statusnya. Field `dp` sendiri HANYA uang muka sungguhan yang diketik kasir
   -- tidak dipaksa/disamakan dengan total cuma karena status "Lunas" dipilih
   (lihat submitTransaction()/toggleLunas()), supaya form Edit tidak
   menampilkan angka DP yang kasir tidak pernah ketik untuk transaksi yang
   cuma dibayar tunai penuh biasa. Status "lunas" berarti minimal kas
   sejumlah total sudah diterima meski dp yang tersimpan lebih kecil (atau
   0) -- dihitung Math.max(dp,total) di sini, BUKAN dipaksakan ke data
   tersimpan. Kalau kasir sengaja isi dp > total (kelebihan bayar dititip),
   nilai itu tetap terhitung apa adanya. Dipakai di Laporan/Laba Rugi/Rekap
   supaya "Sudah Lunas"/"Pemasukan" mencerminkan uang yang benar-benar masuk
   kas, BUKAN nilai order kotor (Omzet) yang belum tentu sudah dibayar --
   dan supaya Sudah Lunas + Belum Lunas selalu pas dengan Total Omzet/
   Belanja. */
function trxCashReceived(t){ return t.status==='lunas' ? Math.max(t.dp||0, t.total||0) : (t.dp||0); }
function sortByTanggalAsc(list){
  return list.slice().sort((a,b)=> a.tanggal<b.tanggal?-1 : a.tanggal>b.tanggal?1 : 0);
}
const DEFAULT_EXPENSE_CATEGORIES = ['Listrik','Air','Gaji Karyawan','Deterjen & Perlengkapan','Sewa Tempat','Perawatan Mesin','Transportasi','Lain-lain'];
/* action opsional: { label, onClick, duration } — menampilkan tombol di toast
   (mis. "Urungkan") yang menjalankan onClick() kalau ditekan sebelum toast hilang. */
function showToast(msg, action){
  const t = document.getElementById('toast');
  clearTimeout(t._timer);
  if(action){
    t.innerHTML = `<span>${escapeHTML(msg)}</span><button type="button" class="toast-action">${escapeHTML(action.label)}</button>`;
    t.querySelector('.toast-action').onclick = ()=>{
      clearTimeout(t._timer);
      t.classList.remove('show','has-action');
      action.onClick();
    };
    t.classList.add('show','has-action');
    t._timer = setTimeout(()=>t.classList.remove('show','has-action'), action.duration || 6000);
  } else {
    t.innerHTML = '';
    t.textContent = msg;
    t.classList.remove('has-action');
    t.classList.add('show');
    t._timer = setTimeout(()=>t.classList.remove('show'), 2200);
  }
}
function normalizePhone(raw){
  let p = (raw||'').replace(/[^0-9]/g,'');
  if(p.startsWith('0')) p = '62' + p.slice(1);
  else if(!p.startsWith('62')) p = '62' + p;
  return p;
}
/* Bulatkan angka kg ke maks 2 desimal & buang nol berlebih (hindari bug floating point mis. 9.934999999999999) */
function fmtKg(n){
  const r = Math.round(((n||0) + Number.EPSILON) * 100) / 100;
  return (r % 1 === 0) ? String(r) : String(parseFloat(r.toFixed(2)));
}
/* Web Share API (navigator.share) cuma nyaman dipakai di HP (share gambar
   nota langsung ke WhatsApp dkk) -- di desktop (Windows/Mac/Linux) API yang
   sama malah memunculkan dialog "Share" bawaan OS yang isinya cuma daftar
   app lain (Zoom, OneDrive, Paint, dst), TANPA opsi simpan/unduh file biasa
   -- jadi pengguna desktop malah tidak bisa buka notanya sama sekali kalau
   tidak dikirim lewat salah satu app itu. Dipakai untuk sengaja LEWATI
   navigator.share() di desktop meski browser-nya melaporkan dukung. */
function isMobileDevice(){
  return /Android|iPhone|iPad|iPod/i.test(navigator.userAgent);
}
/* Dipakai SEMUA tombol + melayang (Transaksi/Riwayat, Pengeluaran, Detail Paket): fokus ke
   kolom pertama formulir, lalu
   - kolom teks/angka -> fokus saja (keyboard HP muncul sendiri, asal dipanggil langsung dari
     ketukan user -- jangan ditunda dengan setTimeout/await sebelum memanggil fungsi ini),
   - kolom tanggal/bulan/jam -> langsung munculkan kalender pilihnya lewat showPicker(), jadi
     kasir tidak perlu mengetuk kolomnya lagi.
   showPicker() cuma boleh dipanggil dari ketukan/klik user dan bisa melempar galat (browser
   lama, atau tanpa izin); fokus saja sudah cukup sebagai cadangan, jadi galatnya diabaikan. */
function focusFieldAndOpen(el){
  if(!el) return false;
  try{ el.focus({ preventScroll:true }); }catch(e){ try{ el.focus(); }catch(e2){} }
  const type = (el.type || '').toLowerCase();
  if(['date','month','week','time','datetime-local'].includes(type) && typeof el.showPicker === 'function'){
    try{ el.showPicker(); }catch(e){}
  }
  return document.activeElement === el;
}
/* Buka WhatsApp reguler atau WhatsApp Business secara spesifik (Android).
   target: 'wa' | 'wab' | undefined (undefined = biarkan sistem pilih/wa.me biasa) */
function openWA(phone, text, target){
  const encoded = encodeURIComponent(text);
  const waWebUrl = `https://wa.me/${phone}?text=${encoded}`;
  const isAndroid = /Android/i.test(navigator.userAgent);
  if(isAndroid && (target==='wa' || target==='wab')){
    const pkg = target==='wab' ? 'com.whatsapp.w4b' : 'com.whatsapp';
    const fallback = encodeURIComponent(waWebUrl);
    const intentUrl = `intent://send?phone=${phone}&text=${encoded}#Intent;scheme=whatsapp;package=${pkg};S.browser_fallback_url=${fallback};end`;
    window.location.href = intentUrl;
    return;
  }
  window.open(waWebUrl, '_blank');
}
