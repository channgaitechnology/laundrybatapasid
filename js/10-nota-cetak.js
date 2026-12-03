/* ===================== NOTA TIMBANGAN (per catatan laundry masuk) ===================== */
var currentUsageNotaId = null;
function openUsageNotaOptions(usageId){
  currentUsageNotaId = usageId;
  currentBatchUsageIds = null;
  const s = subscriptions.find(x=>x.id===currentSubscriptionId);
  const tempo = s && isTempo(s);
  document.getElementById('usageNotaTitle').textContent = tempo ? t('Kirim Nota Transaksi') : t('Kirim Nota Timbangan');
  document.getElementById('usageNotaHint').textContent = tempo
    ? t('Nota berisi rincian laundry hari ini dan rekap seluruh riwayat transaksi yang belum ditagih.')
    : t('Nota berisi rincian timbangan hari ini dan seluruh riwayat timbangan paket ini.');
  const modal = document.getElementById('usageNotaModal');
  if(modal) modal.classList.add('show');
}
/* Sama seperti openUsageNotaOptions() tapi untuk beberapa subscription_usage
   (layanan tambahan Tempo) yang baru saja disimpan sekaligus lewat
   submitExtraServiceBatch() — semua ditampilkan sebagai satu nota gabungan. */
function openBatchUsageNotaOptions(usageIds){
  currentBatchUsageIds = usageIds;
  currentUsageNotaId = null;
  document.getElementById('usageNotaTitle').textContent = t('Kirim Nota Transaksi');
  document.getElementById('usageNotaHint').textContent = t('Nota berisi rincian laundry hari ini dan rekap seluruh riwayat transaksi yang belum ditagih.');
  const modal = document.getElementById('usageNotaModal');
  if(modal) modal.classList.add('show');
}
function closeUsageNotaOptions(){
  const modal = document.getElementById('usageNotaModal');
  if(modal) modal.classList.remove('show');
  currentBatchUsageIds = null;
}
/* ===================== SUBMENU "CETAK" (dipakai bareng semua jenis nota) =====================
   openPrintOptions({bluetooth,browser,pdf}) dipanggil dari tombol "🖨️ Cetak" di modal nota
   manapun (Transaksi/Timbangan/Rekap Pelanggan/Tagihan Paket) -- simpan 3 fungsi pemanggil
   yang relevan untuk jenis nota itu, baru tampilkan submenu generiknya di sini. */
var printOptionsTarget = null;
function openPrintOptions(target){
  printOptionsTarget = target;
  const modal = document.getElementById('printOptionsModal');
  if(modal) modal.classList.add('show');
}
function closePrintOptions(){
  const modal = document.getElementById('printOptionsModal');
  if(modal) modal.classList.remove('show');
  printOptionsTarget = null;
}
function runPrintOption(kind){
  const target = printOptionsTarget;
  closePrintOptions();
  if(target && target[kind]) target[kind]();
}
function sortedPemakaian(){
  return currentUsageList.filter(u=>u.type==='pemakaian').slice().sort((a,b)=> a.tanggal < b.tanggal ? -1 : (a.tanggal > b.tanggal ? 1 : 0));
}
/* Hanya timbangan sampai tanggal nota yang dicetak — cetak nota lama tidak boleh ikut transaksi sesudahnya */
function pemakaianSampai(usage){
  return sortedPemakaian().filter(u => u.tanggal <= usage.tanggal);
}
/* Layanan tambahan (di luar kuota, mis. handuk) sampai tanggal nota yang dicetak */
function extrasSampai(usage){
  return currentUsageList.filter(u=>u.type==='layanan_tambahan' && u.tanggal <= usage.tanggal)
    .slice().sort((a,b)=> a.tanggal < b.tanggal ? -1 : (a.tanggal > b.tanggal ? 1 : 0));
}
/* Hitung kelebihan kuota & total layanan tambahan sampai tanggal nota, untuk total harga paket */
function hitungHargaSampai(usage, s, terpakaiUpTo){
  const excessKg = Math.max(terpakaiUpTo - s.kuotaKg, 0);
  const excessRate = s.hargaLebihKg>0 ? s.hargaLebihKg : (s.kuotaKg>0 ? s.hargaPaket/s.kuotaKg : 0);
  const excessCost = excessKg * excessRate;
  const extras = extrasSampai(usage);
  const extraTotal = extras.reduce((sum,u)=>sum+u.subtotal, 0);
  const totalHarga = (s.hargaPaket||0) + excessCost + extraTotal;
  return { excessKg, excessCost, extras, extraTotal, totalHarga };
}
function tempoUsageNotaTextWA(usage, s){
  const extras = extrasSampai(usage);
  const totalHarga = extras.reduce((sum,u)=>sum+u.subtotal,0) + (s.saldoSebelumnya||0); // + sisa tagihan periode Tempo sebelumnya (kalau ada)
  const sisaBayar = Math.max(totalHarga - (s.dp||0), 0);
  const lebihBayar = Math.max((s.dp||0) - totalHarga, 0);
  const lines = [];
  const hdr = notaHeaderInfo(s.outletId);
  lines.push(`*${hdr.nama}*`);
  if(hdr.subtitle) lines.push(hdr.subtitle);
  if(hdr.alamat) lines.push(hdr.alamat);
  if(hdr.telp) lines.push(hdr.telp);
  lines.push('-------------------------------');
  lines.push(`*${t('CATATAN TRANSAKSI - TEMPO')}*`);
  lines.push(`${t('Pelanggan')}  : ${s.nama}`);
  lines.push(`${t('Jenis')}      : ${t('Tempo (Bayar Nanti)')}`);
  lines.push('-------------------------------');
  lines.push(`*${t('Timbangan Sekarang')}*`);
  lines.push(`*${fmtDate(usage.tanggal)} — ${usage.layananNama} : ${fmtKg(usage.qty)} ${usage.satuan} x ${rupiah(usage.harga)} = ${rupiah(usage.subtotal)}*`);
  lines.push('-------------------------------');
  lines.push(`*${t('Rekap Riwayat Transaksi (Belum Ditagih)')}*`);
  lines.push(...extraGroupLinesWA(extras));
  lines.push('-------------------------------');
  if(s.saldoSebelumnya>0) lines.push(`${t('Sisa Tagihan Periode Lalu')} : ${rupiah(s.saldoSebelumnya)}`);
  lines.push(`*${t('Total Tagihan Berjalan')} : ${rupiah(totalHarga)}*`);
  lines.push(`${t('Sudah Dibayar')} : ${rupiah(s.dp||0)}`);
  lines.push(`${t('Sisa Bayar')}    : ${rupiah(sisaBayar)}`);
  if(lebihBayar>0) lines.push(`${t('Kelebihan Bayar')} : ${rupiah(lebihBayar)} (${t('saldo untuk laundry berikutnya, bukan kembalian')})`);
  lines.push('-------------------------------');
  lines.push(settings.note || t('Terima kasih'));
  lines.push(...notaFooterLinesWA());
  return lines.join('\n');
}
/* Versi batch dari tempoUsageNotaTextWA() — dipakai saat beberapa layanan
   ditambahkan sekaligus lewat submitExtraServiceBatch() sebelum disimpan jadi
   satu nota, jadi "Timbangan Sekarang" berisi beberapa baris, bukan cuma satu. */
function tempoBatchUsageNotaTextWA(newItems, s){
  const lastDate = newItems.reduce((max,u)=> u.tanggal>max?u.tanggal:max, newItems[0].tanggal);
  const extras = extrasSampai({ tanggal: lastDate });
  const totalHarga = extras.reduce((sum,u)=>sum+u.subtotal,0) + (s.saldoSebelumnya||0); // + sisa tagihan periode Tempo sebelumnya (kalau ada)
  const sisaBayar = Math.max(totalHarga - (s.dp||0), 0);
  const lebihBayar = Math.max((s.dp||0) - totalHarga, 0);
  const lines = [];
  const hdr = notaHeaderInfo(s.outletId);
  lines.push(`*${hdr.nama}*`);
  if(hdr.subtitle) lines.push(hdr.subtitle);
  if(hdr.alamat) lines.push(hdr.alamat);
  if(hdr.telp) lines.push(hdr.telp);
  lines.push('-------------------------------');
  lines.push(`*${t('CATATAN TRANSAKSI - TEMPO')}*`);
  lines.push(`${t('Pelanggan')}  : ${s.nama}`);
  lines.push(`${t('Jenis')}      : ${t('Tempo (Bayar Nanti)')}`);
  lines.push('-------------------------------');
  lines.push(`*${t('Timbangan Sekarang')}*`);
  newItems.forEach(u=>{
    lines.push(`*${fmtDate(u.tanggal)} — ${u.layananNama} : ${fmtKg(u.qty)} ${u.satuan} x ${rupiah(u.harga)} = ${rupiah(u.subtotal)}*`);
  });
  lines.push('-------------------------------');
  lines.push(`*${t('Rekap Riwayat Transaksi (Belum Ditagih)')}*`);
  lines.push(...extraGroupLinesWA(extras));
  lines.push('-------------------------------');
  if(s.saldoSebelumnya>0) lines.push(`${t('Sisa Tagihan Periode Lalu')} : ${rupiah(s.saldoSebelumnya)}`);
  lines.push(`*${t('Total Tagihan Berjalan')} : ${rupiah(totalHarga)}*`);
  lines.push(`${t('Sudah Dibayar')} : ${rupiah(s.dp||0)}`);
  lines.push(`${t('Sisa Bayar')}    : ${rupiah(sisaBayar)}`);
  if(lebihBayar>0) lines.push(`${t('Kelebihan Bayar')} : ${rupiah(lebihBayar)} (${t('saldo untuk laundry berikutnya, bukan kembalian')})`);
  lines.push('-------------------------------');
  lines.push(settings.note || t('Terima kasih'));
  lines.push(...notaFooterLinesWA());
  return lines.join('\n');
}
function usageNotaTextWA(usage, s){
  if(isTempo(s)) return tempoUsageNotaTextWA(usage, s);
  const upTo = pemakaianSampai(usage);
  const terpakaiUpTo = upTo.reduce((sum,u)=>sum+u.berat, 0);
  const sisaKg = Math.max(s.kuotaKg - terpakaiUpTo, 0);
  const excessKgQty = Math.max(terpakaiUpTo - s.kuotaKg, 0);
  const { excessCost, extras, extraTotal, totalHarga } = hitungHargaSampai(usage, s, terpakaiUpTo);
  const lines = [];
  const hdr = notaHeaderInfo(s.outletId);
  lines.push(`*${hdr.nama}*`);
  if(hdr.subtitle) lines.push(hdr.subtitle);
  if(hdr.alamat) lines.push(hdr.alamat);
  if(hdr.telp) lines.push(hdr.telp);
  lines.push('-------------------------------');
  lines.push(`*${t('CATATAN TRANSAKSI')}*`);
  lines.push(`${t('Pelanggan')}  : ${s.nama}`);
  lines.push(`${t('Paket')}      : ${s.paketNama}`);
  lines.push(`${t('Periode')}    : ${fmtDate(s.tanggalMulai)} - ${fmtDate(s.tanggalSelesai)}`);
  lines.push('-------------------------------');
  lines.push(`*${t('Timbangan Sekarang')}*`);
  lines.push(usage.type==='layanan_tambahan'
    ? `${fmtDate(usage.tanggal)} — ${usage.layananNama} : ${fmtKg(usage.qty)} ${usage.satuan} x ${rupiah(usage.harga)} = ${rupiah(usage.subtotal)}`
    : `${fmtDate(usage.tanggal)} — ${fmtKg(usage.berat)} kg${usage.catatan ? ' ('+usage.catatan+')' : ''}`);
  lines.push('-------------------------------');
  lines.push(`*${t('Riwayat Timbangan Paket Ini')}*`);
  upTo.forEach((u,i)=>{
    lines.push(`${padNo(i+1)}. ${fmtDate(u.tanggal)} — ${fmtKg(u.berat)} kg`);
  });
  if(extras.length>0){
    lines.push('-------------------------------');
    lines.push(`*${t('Layanan Tambahan (di luar paket)')}*`);
    extras.forEach((u,i)=>{
      lines.push(`${padNo(i+1)}. ${fmtDate(u.tanggal)} — ${u.layananNama} : ${fmtKg(u.qty)} ${u.satuan} x ${rupiah(u.harga)} = ${rupiah(u.subtotal)}`);
    });
  }
  lines.push('-------------------------------');
  lines.push(`*${t('Total Terpakai')} : ${fmtKg(terpakaiUpTo)} / ${fmtKg(s.kuotaKg)} kg*`);
  lines.push(excessKgQty>0 ? `${t('Lebih Kuota')} : ${fmtKg(excessKgQty)} kg` : `${t('Sisa Kuota')} : ${fmtKg(sisaKg)} kg`);
  lines.push('-------------------------------');
  lines.push(`${t('Harga Paket')}      : ${rupiah(s.hargaPaket||0)}`);
  if(excessCost>0) lines.push(`${t('Kelebihan Kuota')}  : ${rupiah(excessCost)}`);
  if(extraTotal>0) lines.push(`${t('Layanan Tambahan')} : ${rupiah(extraTotal)}`);
  lines.push(`*${t('Total Harga Paket')} : ${rupiah(totalHarga)}*`);
  lines.push('-------------------------------');
  lines.push(settings.note || t('Terima kasih'));
  lines.push(...notaFooterLinesWA());
  return lines.join('\n');
}
/* Versi batch dari usageNotaTextWA() -- dipakai saat beberapa layanan tambahan
   Paket Bulanan (non-Tempo) ditambahkan sekaligus lewat submitExtraServiceBatch()
   sebelum disimpan jadi satu nota, sama seperti tempoBatchUsageNotaTextWA() untuk
   Tempo. Sebelum ini, addExtraService() Paket Bulanan langsung insert satu-satu
   TANPA batch_id -- jadi tiap layanan pecah jadi kartu Daftar Tugas sendiri-
   sendiri (regresi bug nyata, dilaporkan lewat screenshot: nama pelanggan sama
   & tanggal sama tapi kartunya terpisah). "Timbangan Sekarang" berisi beberapa
   baris (bukan cuma satu), dihitung sampai TANGGAL PALING BARU di antara
   newItems -- persis pola tempoBatchUsageNotaTextWA(). */
function usageBatchNotaTextWA(newItems, s){
  const lastDate = newItems.reduce((max,u)=> u.tanggal>max?u.tanggal:max, newItems[0].tanggal);
  const upTo = pemakaianSampai({ tanggal: lastDate });
  const terpakaiUpTo = upTo.reduce((sum,u)=>sum+u.berat, 0);
  const sisaKg = Math.max(s.kuotaKg - terpakaiUpTo, 0);
  const excessKgQty = Math.max(terpakaiUpTo - s.kuotaKg, 0);
  const { excessCost, extras, extraTotal, totalHarga } = hitungHargaSampai({ tanggal: lastDate }, s, terpakaiUpTo);
  const lines = [];
  const hdr = notaHeaderInfo(s.outletId);
  lines.push(`*${hdr.nama}*`);
  if(hdr.subtitle) lines.push(hdr.subtitle);
  if(hdr.alamat) lines.push(hdr.alamat);
  if(hdr.telp) lines.push(hdr.telp);
  lines.push('-------------------------------');
  lines.push(`*${t('CATATAN TRANSAKSI')}*`);
  lines.push(`${t('Pelanggan')}  : ${s.nama}`);
  lines.push(`${t('Paket')}      : ${s.paketNama}`);
  lines.push(`${t('Periode')}    : ${fmtDate(s.tanggalMulai)} - ${fmtDate(s.tanggalSelesai)}`);
  lines.push('-------------------------------');
  lines.push(`*${t('Timbangan Sekarang')}*`);
  newItems.forEach(u=>{
    lines.push(`${fmtDate(u.tanggal)} — ${u.layananNama} : ${fmtKg(u.qty)} ${u.satuan} x ${rupiah(u.harga)} = ${rupiah(u.subtotal)}`);
  });
  lines.push('-------------------------------');
  lines.push(`*${t('Riwayat Timbangan Paket Ini')}*`);
  upTo.forEach((u,i)=>{
    lines.push(`${padNo(i+1)}. ${fmtDate(u.tanggal)} — ${fmtKg(u.berat)} kg`);
  });
  if(extras.length>0){
    lines.push('-------------------------------');
    lines.push(`*${t('Layanan Tambahan (di luar paket)')}*`);
    extras.forEach((u,i)=>{
      lines.push(`${padNo(i+1)}. ${fmtDate(u.tanggal)} — ${u.layananNama} : ${fmtKg(u.qty)} ${u.satuan} x ${rupiah(u.harga)} = ${rupiah(u.subtotal)}`);
    });
  }
  lines.push('-------------------------------');
  lines.push(`*${t('Total Terpakai')} : ${fmtKg(terpakaiUpTo)} / ${fmtKg(s.kuotaKg)} kg*`);
  lines.push(excessKgQty>0 ? `${t('Lebih Kuota')} : ${fmtKg(excessKgQty)} kg` : `${t('Sisa Kuota')} : ${fmtKg(sisaKg)} kg`);
  lines.push('-------------------------------');
  lines.push(`${t('Harga Paket')}      : ${rupiah(s.hargaPaket||0)}`);
  if(excessCost>0) lines.push(`${t('Kelebihan Kuota')}  : ${rupiah(excessCost)}`);
  if(extraTotal>0) lines.push(`${t('Layanan Tambahan')} : ${rupiah(extraTotal)}`);
  lines.push(`*${t('Total Harga Paket')} : ${rupiah(totalHarga)}*`);
  lines.push('-------------------------------');
  lines.push(settings.note || t('Terima kasih'));
  lines.push(...notaFooterLinesWA());
  return lines.join('\n');
}
function sendUsageNotaWA(target){
  const s = subscriptions.find(x=>x.id===currentSubscriptionId);
  if(!s) return;
  if(!s.hp){ showToast(t('No. WhatsApp pelanggan belum diisi')); return; }
  let text;
  if(currentBatchUsageIds){
    const newItems = currentUsageList.filter(u=>currentBatchUsageIds.includes(u.id));
    if(newItems.length===0) return;
    text = isTempo(s) ? tempoBatchUsageNotaTextWA(newItems, s) : usageBatchNotaTextWA(newItems, s);
  } else {
    const usage = currentUsageList.find(u=>u.id===currentUsageNotaId);
    if(!usage) return;
    text = usageNotaTextWA(usage, s);
  }
  openWA(normalizePhone(s.hp), text, target);
  closeUsageNotaOptions();
}
/* REGRESI (21 Okt 2026): baris "TIMBANGAN SEKARANG" dulu SATU baris raksasa
   (tanggal + nama layanan + qty x harga = subtotal digabung semua) -- di JPG/PDF
   masih KEBUNGKUS otomatis oleh wrapCanvasLines() jadi beberapa baris, tapi
   hasilnya padat/sulit dibaca (persis yang dikeluhkan user: "dalam satu baris
   ada terlalu banyak kata"), dan di printer Bluetooth (escposBytesFromLines(),
   TIDAK ADA logic wrap sama sekali -- cuma kirim teks mentah, mengandalkan
   auto-wrap firmware printer sendiri yang TIDAK tahu soal indent) hasilnya jauh
   lebih berantakan lagi (baris terpotong di tengah, tanpa menjorok). Dipecah jadi
   2 baris (tanggal+layanan / qty x harga=subtotal) -- pola yang SAMA PERSIS
   dengan item baris nota Transaksi biasa (buildReceiptPDFLines()) dan baris
   bullet multi-layanan di extraGroupLinesPDF() di bawah, yang dari awal memang
   sudah dipecah begini dan tidak pernah dikeluhkan. */
function buildTempoUsageNotaPDFLines(usage, s){
  const extras = extrasSampai(usage);
  const totalHarga = extras.reduce((sum,u)=>sum+u.subtotal,0) + (s.saldoSebelumnya||0); // + sisa tagihan periode Tempo sebelumnya (kalau ada)
  const sisaBayar = Math.max(totalHarga - (s.dp||0), 0);
  const lebihBayar = Math.max((s.dp||0) - totalHarga, 0);
  const L = [];
  const div = '--------------------------------';
  const hdr = notaHeaderInfo(s.outletId);
  L.push({t: hdr.nama, c:true, b:true, s:12});
  if(hdr.subtitle) L.push({t: hdr.subtitle, c:true, s:8});
  if(hdr.alamat) L.push({t: hdr.alamat, c:true, s:8});
  if(hdr.telp) L.push({t: hdr.telp, c:true, s:8});
  L.push({t: div, s:9});
  L.push({t:t('CATATAN TRANSAKSI - TEMPO'), c:true, b:true, s:10});
  L.push({t:`${t('Pelanggan')}  : ${s.nama}`, s:9, indent:13});
  L.push({t:`${t('Jenis')}      : ${t('Tempo (Bayar Nanti)')}`, s:9, indent:13});
  L.push({t: div, s:9});
  L.push({t:t('TIMBANGAN SEKARANG'), b:true, s:9});
  L.push({t:`${fmtDate(usage.tanggal)} — ${usage.layananNama}`, b:true, s:10});
  L.push({t:`  ${fmtKg(usage.qty)} ${usage.satuan} x ${rupiah(usage.harga)} = ${rupiah(usage.subtotal)}`, b:true, s:9});
  L.push({t: div, s:9});
  L.push({t:t('REKAP RIWAYAT TRANSAKSI (BELUM DITAGIH)'), b:true, s:9});
  L.push(...extraGroupLinesPDF(extras));
  L.push({t: div, s:9});
  if(s.saldoSebelumnya>0) L.push({t:`${t('Sisa Tagihan Periode Lalu')} : ${rupiah(s.saldoSebelumnya)}`, s:9});
  L.push({t:`${t('Total Tagihan Berjalan')} : ${rupiah(totalHarga)}`, b:true, s:9});
  L.push({t:`${t('Sudah Dibayar')}          : ${rupiah(s.dp||0)}`, s:9});
  L.push({t:`${t('Sisa Bayar')}             : ${rupiah(sisaBayar)}`, s:9});
  if(lebihBayar>0) L.push({t:`${t('Kelebihan Bayar')}        : ${rupiah(lebihBayar)} (${t('saldo laundry berikutnya')})`, s:8});
  L.push({t: div, s:9});
  L.push({t: settings.note || t('Terima kasih'), c:true, s:8});
  L.push(...notaFooterLinesPDF());
  return L;
}
/* Versi batch dari buildTempoUsageNotaPDFLines() — lihat tempoBatchUsageNotaTextWA(). */
function buildTempoBatchUsageNotaPDFLines(newItems, s){
  const lastDate = newItems.reduce((max,u)=> u.tanggal>max?u.tanggal:max, newItems[0].tanggal);
  const extras = extrasSampai({ tanggal: lastDate });
  const totalHarga = extras.reduce((sum,u)=>sum+u.subtotal,0) + (s.saldoSebelumnya||0); // + sisa tagihan periode Tempo sebelumnya (kalau ada)
  const sisaBayar = Math.max(totalHarga - (s.dp||0), 0);
  const lebihBayar = Math.max((s.dp||0) - totalHarga, 0);
  const L = [];
  const div = '--------------------------------';
  const hdr = notaHeaderInfo(s.outletId);
  L.push({t: hdr.nama, c:true, b:true, s:12});
  if(hdr.subtitle) L.push({t: hdr.subtitle, c:true, s:8});
  if(hdr.alamat) L.push({t: hdr.alamat, c:true, s:8});
  if(hdr.telp) L.push({t: hdr.telp, c:true, s:8});
  L.push({t: div, s:9});
  L.push({t:t('CATATAN TRANSAKSI - TEMPO'), c:true, b:true, s:10});
  L.push({t:`${t('Pelanggan')}  : ${s.nama}`, s:9, indent:13});
  L.push({t:`${t('Jenis')}      : ${t('Tempo (Bayar Nanti)')}`, s:9, indent:13});
  L.push({t: div, s:9});
  L.push({t:t('TIMBANGAN SEKARANG'), b:true, s:9});
  newItems.forEach(u=>{
    L.push({t:`${fmtDate(u.tanggal)} — ${u.layananNama}`, b:true, s:10});
    L.push({t:`  ${fmtKg(u.qty)} ${u.satuan} x ${rupiah(u.harga)} = ${rupiah(u.subtotal)}`, b:true, s:9});
  });
  L.push({t: div, s:9});
  L.push({t:t('REKAP RIWAYAT TRANSAKSI (BELUM DITAGIH)'), b:true, s:9});
  L.push(...extraGroupLinesPDF(extras));
  L.push({t: div, s:9});
  if(s.saldoSebelumnya>0) L.push({t:`${t('Sisa Tagihan Periode Lalu')} : ${rupiah(s.saldoSebelumnya)}`, s:9});
  L.push({t:`${t('Total Tagihan Berjalan')} : ${rupiah(totalHarga)}`, b:true, s:9});
  L.push({t:`${t('Sudah Dibayar')}          : ${rupiah(s.dp||0)}`, s:9});
  L.push({t:`${t('Sisa Bayar')}             : ${rupiah(sisaBayar)}`, s:9});
  if(lebihBayar>0) L.push({t:`${t('Kelebihan Bayar')}        : ${rupiah(lebihBayar)} (${t('saldo laundry berikutnya')})`, s:8});
  L.push({t: div, s:9});
  L.push({t: settings.note || t('Terima kasih'), c:true, s:8});
  L.push(...notaFooterLinesPDF());
  return L;
}
function buildUsageNotaPDFLines(usage, s){
  if(isTempo(s)) return buildTempoUsageNotaPDFLines(usage, s);
  const upTo = pemakaianSampai(usage);
  const terpakaiUpTo = upTo.reduce((sum,u)=>sum+u.berat, 0);
  const L = [];
  const div = '--------------------------------';
  const sisaKg = Math.max(s.kuotaKg - terpakaiUpTo, 0);
  const excessKgQty = Math.max(terpakaiUpTo - s.kuotaKg, 0);
  const { excessCost, extras, extraTotal, totalHarga } = hitungHargaSampai(usage, s, terpakaiUpTo);
  const hdr = notaHeaderInfo(s.outletId);
  L.push({t: hdr.nama, c:true, b:true, s:12});
  if(hdr.subtitle) L.push({t: hdr.subtitle, c:true, s:8});
  if(hdr.alamat) L.push({t: hdr.alamat, c:true, s:8});
  if(hdr.telp) L.push({t: hdr.telp, c:true, s:8});
  L.push({t: div, s:9});
  L.push({t:t('CATATAN TRANSAKSI'), c:true, b:true, s:10});
  L.push({t:`${t('Pelanggan')}  : ${s.nama}`, s:9, indent:13});
  L.push({t:`${t('Paket')}      : ${s.paketNama}`, s:9, indent:13});
  L.push({t:`${t('Periode')}    : ${fmtDate(s.tanggalMulai)} - ${fmtDate(s.tanggalSelesai)}`, s:9, indent:13});
  L.push({t: div, s:9});
  L.push({t:t('TIMBANGAN SEKARANG'), b:true, s:9});
  L.push({t: usage.type==='layanan_tambahan'
    ? `${fmtDate(usage.tanggal)} — ${usage.layananNama} : ${fmtKg(usage.qty)} ${usage.satuan} x ${rupiah(usage.harga)} = ${rupiah(usage.subtotal)}`
    : `${fmtDate(usage.tanggal)} — ${fmtKg(usage.berat)} kg${usage.catatan ? ' ('+usage.catatan+')' : ''}`, s:9});
  L.push({t: div, s:9});
  L.push({t:t('RIWAYAT TIMBANGAN PAKET INI'), b:true, s:9});
  upTo.forEach((u,i)=>{
    L.push({t:`${padNo(i+1)}. ${fmtDate(u.tanggal)} — ${fmtKg(u.berat)} kg`, s:8, indent:4});
  });
  if(extras.length>0){
    L.push({t: div, s:9});
    L.push({t:t('LAYANAN TAMBAHAN (di luar paket)'), b:true, s:9});
    extras.forEach((u,i)=>{
      L.push({t:`${padNo(i+1)}. ${fmtDate(u.tanggal)} — ${u.layananNama} : ${fmtKg(u.qty)} ${u.satuan} x ${rupiah(u.harga)} = ${rupiah(u.subtotal)}`, s:8, indent:4});
    });
  }
  L.push({t: div, s:9});
  L.push({t:`${t('Total Terpakai')} : ${fmtKg(terpakaiUpTo)} / ${fmtKg(s.kuotaKg)} kg`, b:true, s:9});
  L.push({t: excessKgQty>0 ? `${t('Lebih Kuota')}    : ${fmtKg(excessKgQty)} kg` : `${t('Sisa Kuota')}     : ${fmtKg(sisaKg)} kg`, s:9});
  L.push({t: div, s:9});
  L.push({t:`${t('Harga Paket')}      : ${rupiah(s.hargaPaket||0)}`, s:9, indent:19});
  if(excessCost>0) L.push({t:`${t('Kelebihan Kuota')}  : ${rupiah(excessCost)}`, s:9, indent:19});
  if(extraTotal>0) L.push({t:`${t('Layanan Tambahan')} : ${rupiah(extraTotal)}`, s:9, indent:19});
  L.push({t:`${t('Total Harga Paket')} : ${rupiah(totalHarga)}`, b:true, s:9, indent:20});
  L.push({t: div, s:9});
  L.push({t: settings.note || t('Terima kasih'), c:true, s:8});
  L.push(...notaFooterLinesPDF());
  return L;
}
/* Versi batch dari buildUsageNotaPDFLines() -- lihat komentar
   usageBatchNotaTextWA() soal kenapa ini perlu ada (regresi bug nyata:
   layanan tambahan Paket Bulanan non-Tempo yang ditambahkan sekaligus
   sebelumnya pecah jadi kartu Daftar Tugas terpisah-pisah karena
   addExtraService() tidak pernah membubuhkan batch_id untuk non-Tempo). */
function buildUsageBatchNotaPDFLines(newItems, s){
  const lastDate = newItems.reduce((max,u)=> u.tanggal>max?u.tanggal:max, newItems[0].tanggal);
  const upTo = pemakaianSampai({ tanggal: lastDate });
  const terpakaiUpTo = upTo.reduce((sum,u)=>sum+u.berat, 0);
  const L = [];
  const div = '--------------------------------';
  const sisaKg = Math.max(s.kuotaKg - terpakaiUpTo, 0);
  const excessKgQty = Math.max(terpakaiUpTo - s.kuotaKg, 0);
  const { excessCost, extras, extraTotal, totalHarga } = hitungHargaSampai({ tanggal: lastDate }, s, terpakaiUpTo);
  const hdr = notaHeaderInfo(s.outletId);
  L.push({t: hdr.nama, c:true, b:true, s:12});
  if(hdr.subtitle) L.push({t: hdr.subtitle, c:true, s:8});
  if(hdr.alamat) L.push({t: hdr.alamat, c:true, s:8});
  if(hdr.telp) L.push({t: hdr.telp, c:true, s:8});
  L.push({t: div, s:9});
  L.push({t:t('CATATAN TRANSAKSI'), c:true, b:true, s:10});
  L.push({t:`${t('Pelanggan')}  : ${s.nama}`, s:9, indent:13});
  L.push({t:`${t('Paket')}      : ${s.paketNama}`, s:9, indent:13});
  L.push({t:`${t('Periode')}    : ${fmtDate(s.tanggalMulai)} - ${fmtDate(s.tanggalSelesai)}`, s:9, indent:13});
  L.push({t: div, s:9});
  L.push({t:t('TIMBANGAN SEKARANG'), b:true, s:9});
  newItems.forEach(u=>{
    L.push({t:`${fmtDate(u.tanggal)} — ${u.layananNama} : ${fmtKg(u.qty)} ${u.satuan} x ${rupiah(u.harga)} = ${rupiah(u.subtotal)}`, s:9});
  });
  L.push({t: div, s:9});
  L.push({t:t('RIWAYAT TIMBANGAN PAKET INI'), b:true, s:9});
  upTo.forEach((u,i)=>{
    L.push({t:`${padNo(i+1)}. ${fmtDate(u.tanggal)} — ${fmtKg(u.berat)} kg`, s:8, indent:4});
  });
  if(extras.length>0){
    L.push({t: div, s:9});
    L.push({t:t('LAYANAN TAMBAHAN (di luar paket)'), b:true, s:9});
    extras.forEach((u,i)=>{
      L.push({t:`${padNo(i+1)}. ${fmtDate(u.tanggal)} — ${u.layananNama} : ${fmtKg(u.qty)} ${u.satuan} x ${rupiah(u.harga)} = ${rupiah(u.subtotal)}`, s:8, indent:4});
    });
  }
  L.push({t: div, s:9});
  L.push({t:`${t('Total Terpakai')} : ${fmtKg(terpakaiUpTo)} / ${fmtKg(s.kuotaKg)} kg`, b:true, s:9});
  L.push({t: excessKgQty>0 ? `${t('Lebih Kuota')}    : ${fmtKg(excessKgQty)} kg` : `${t('Sisa Kuota')}     : ${fmtKg(sisaKg)} kg`, s:9});
  L.push({t: div, s:9});
  L.push({t:`${t('Harga Paket')}      : ${rupiah(s.hargaPaket||0)}`, s:9, indent:19});
  if(excessCost>0) L.push({t:`${t('Kelebihan Kuota')}  : ${rupiah(excessCost)}`, s:9, indent:19});
  if(extraTotal>0) L.push({t:`${t('Layanan Tambahan')} : ${rupiah(extraTotal)}`, s:9, indent:19});
  L.push({t:`${t('Total Harga Paket')} : ${rupiah(totalHarga)}`, b:true, s:9, indent:20});
  L.push({t: div, s:9});
  L.push({t: settings.note || t('Terima kasih'), c:true, s:8});
  L.push(...notaFooterLinesPDF());
  return L;
}
/* ===================== RENDER NOTA JADI GAMBAR (JPG) =====================
   Semua nota (timbangan & transaksi biasa) dirender lewat Canvas lalu diekspor
   sebagai JPG, menggantikan versi PDF sebelumnya. Baris berlabel (indent:N)
   membuat baris lanjutannya sejajar di bawah teks nilainya, bukan mepet ke kiri. */
function loadImageEl(src){
  return new Promise((resolve, reject)=>{
    const img = new Image();
    img.onload = ()=> resolve(img);
    img.onerror = reject;
    img.src = src;
  });
}
/* Ikon lencana WhatsApp (bubble hijau + gagang telepon, dengan "ekor" biar
   kebaca sebagai bubble chat, bukan sekadar telepon) & Gmail (amplop putih +
   garis lipatan merah) — satu sumber path dipakai bareng untuk versi HTML
   (SVG, di nota tampilan app) & versi canvas (nota JPG/PDF), supaya
   bentuknya identik. Semua koordinat dalam ruang 24x24. */
const ICON_WA_SQUARE = { x:0.5, y:0.5, w:23, h:23, rx:5.4 };
const ICON_WA_RING = { cx:12, cy:12, rOuter:7.3, rInner:5.6 };
const ICON_WA_TAIL_PATH = 'M8.6 17.9 C7.7 19.4 5.9 20.7 4 21.4 C6.3 21.1 8.5 20.1 10 18.6 Z';
const ICON_WA_PHONE_PATH = 'M6.62 10.79c1.44 2.83 3.76 5.14 6.59 6.59l2.2-2.2c.27-.27.67-.36 1.02-.24 1.12.37 2.33.57 3.57.57.55 0 1 .45 1 1V20c0 .55-.45 1-1 1-9.39 0-17-7.61-17-17 0-.55.45-1 1-1h3.5c.55 0 1 .45 1 1 0 1.25.2 2.45.57 3.57.11.35.03.74-.25 1.02l-2.2 2.2z';
const ICON_WA_PHONE_XF = { tx:6.48, ty:6.48, scale:0.46 };
const ICON_EMAIL_BODY = { x:2, y:5, w:20, h:14 };
const ICON_EMAIL_FLAP_PATH = 'M3 6.5 L12 14.5 L21 6.5';
/* xmlns WAJIB ada -- tanpa itu <img>/new Image() menolak me-load SVG ini
   lewat blob URL (dipakai svgStringToPNGDataURL() di bawah untuk nota PDF).
   Aman ditambahkan meski dipakai juga lewat innerHTML (js/15-nota-receipt.js)
   -- xmlns diabaikan begitu saja saat SVG disisipkan ke dokumen HTML. */
function iconBadgeSVG(kind){
  if(kind==='wa'){
    return `<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" aria-hidden="true">
      <rect x="${ICON_WA_SQUARE.x}" y="${ICON_WA_SQUARE.y}" width="${ICON_WA_SQUARE.w}" height="${ICON_WA_SQUARE.h}" rx="${ICON_WA_SQUARE.rx}" fill="#25D366"/>
      <path d="${ICON_WA_TAIL_PATH}" fill="#fff"/>
      <circle cx="${ICON_WA_RING.cx}" cy="${ICON_WA_RING.cy}" r="${ICON_WA_RING.rOuter}" fill="#fff"/>
      <circle cx="${ICON_WA_RING.cx}" cy="${ICON_WA_RING.cy}" r="${ICON_WA_RING.rInner}" fill="#25D366"/>
      <g transform="translate(${ICON_WA_PHONE_XF.tx} ${ICON_WA_PHONE_XF.ty}) scale(${ICON_WA_PHONE_XF.scale})">
        <path d="${ICON_WA_PHONE_PATH}" fill="#fff"/>
      </g>
    </svg>`;
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" aria-hidden="true">
    <rect x="${ICON_EMAIL_BODY.x}" y="${ICON_EMAIL_BODY.y}" width="${ICON_EMAIL_BODY.w}" height="${ICON_EMAIL_BODY.h}" rx="2" fill="#F1F3F4" stroke="#BDC1C6" stroke-width="1.8"/>
    <path d="${ICON_EMAIL_FLAP_PATH}" fill="none" stroke="#EA4335" stroke-width="2.8" stroke-linecap="round" stroke-linejoin="round"/>
  </svg>`;
}
function drawIconBadgeOnCanvas(ctx, kind, left, top, size){
  ctx.save();
  ctx.translate(left, top);
  ctx.scale(size/24, size/24);
  if(kind==='wa'){
    ctx.fillStyle = '#25D366';
    ctx.beginPath();
    ctx.roundRect ? ctx.roundRect(ICON_WA_SQUARE.x, ICON_WA_SQUARE.y, ICON_WA_SQUARE.w, ICON_WA_SQUARE.h, ICON_WA_SQUARE.rx) : ctx.rect(ICON_WA_SQUARE.x, ICON_WA_SQUARE.y, ICON_WA_SQUARE.w, ICON_WA_SQUARE.h);
    ctx.fill();
    ctx.fillStyle = '#ffffff';
    ctx.fill(new Path2D(ICON_WA_TAIL_PATH));
    ctx.beginPath(); ctx.arc(ICON_WA_RING.cx, ICON_WA_RING.cy, ICON_WA_RING.rOuter, 0, Math.PI*2); ctx.fill();
    ctx.fillStyle = '#25D366';
    ctx.beginPath(); ctx.arc(ICON_WA_RING.cx, ICON_WA_RING.cy, ICON_WA_RING.rInner, 0, Math.PI*2); ctx.fill();
    ctx.fillStyle = '#ffffff';
    ctx.save();
    ctx.translate(ICON_WA_PHONE_XF.tx, ICON_WA_PHONE_XF.ty);
    ctx.scale(ICON_WA_PHONE_XF.scale, ICON_WA_PHONE_XF.scale);
    ctx.fill(new Path2D(ICON_WA_PHONE_PATH));
    ctx.restore();
  } else {
    ctx.fillStyle = '#F1F3F4';
    ctx.strokeStyle = '#BDC1C6'; ctx.lineWidth = 1.8;
    ctx.beginPath(); ctx.rect(ICON_EMAIL_BODY.x, ICON_EMAIL_BODY.y, ICON_EMAIL_BODY.w, ICON_EMAIL_BODY.h);
    ctx.fill(); ctx.stroke();
    ctx.strokeStyle = '#EA4335'; ctx.lineWidth = 2.8; ctx.lineCap = 'round'; ctx.lineJoin = 'round';
    ctx.stroke(new Path2D(ICON_EMAIL_FLAP_PATH));
  }
  ctx.restore();
}
function wrapCanvasLines(ctx, lines, usableWidthPx, ptToPx){
  const wrapped = [];
  const wrapOne = (text, maxWidth)=>{
    const words = String(text).split(' ');
    const out = [];
    let cur = '';
    words.forEach(w=>{
      const test = cur ? cur+' '+w : w;
      if(ctx.measureText(test).width > maxWidth && cur){ out.push(cur); cur = w; }
      else cur = test;
    });
    out.push(cur);
    return out;
  };
  lines.forEach(line=>{
    const px = Math.round(ptToPx(line.s||9));
    ctx.font = `${line.it?'italic ':''}${line.b?'bold ':''}${px}px 'Courier New', monospace`;
    if(line.indent){
      const prefix = String(line.t).slice(0, line.indent);
      const rest = String(line.t).slice(line.indent);
      const prefixWidth = ctx.measureText(prefix).width;
      const pieces = wrapOne(rest, Math.max(usableWidthPx - prefixWidth, 20));
      pieces.forEach((p,i)=> wrapped.push({ t: i===0?prefix+p:p, b:line.b, it:line.it, s:line.s, c:line.c, icon: i===0?line.icon:undefined, indentPx: i===0?0:prefixWidth }));
    } else {
      const pieces = wrapOne(String(line.t), usableWidthPx);
      pieces.forEach((p,i)=> wrapped.push({ t:p, b:line.b, it:line.it, s:line.s, c:line.c, icon: i===0?line.icon:undefined, indentPx:0 }));
    }
  });
  return wrapped;
}
/* User melaporkan (21 Okt 2026) tulisan nota kekecilan, tapi sebenarnya BUKAN soal
   ukuran cetak fisik (itu sudah beres lewat PDF) -- dia sendiri yang mengidentifikasi
   akar masalahnya: margin kiri-kanan (NOTA_MARGIN_X_MM di bawah) makan jatah lebar yang
   seharusnya bisa dipakai teks, DAN kalau huruf diperbesar begitu saja (tanpa margin
   dikecilkan) satu baris jadi tidak muat lagi. NOTA_FONT_SCALE di bawah menaikkan semua
   ukuran huruf (via ptToPx di sini & doc.setFontSize() di buildNotaPDFBlob()) SEKALIGUS
   dengan mengecilkan margin kiri-kanan dari 4mm jadi 2mm/sisi (NOTA_MARGIN_X_MM) --
   bukan cuma menambah 1 angka, supaya lebar yang didapat dari margin lebih kecil ikut
   dipakai mengimbangi huruf yang lebih besar. Baris yang akhirnya tetap tidak muat
   SEKALIPUN sudah dengan margin sekecil ini akan dibungkus ke baris baru seperti biasa
   (wrapCanvasLines()) -- nota jadi sedikit lebih tinggi, itu memang konsekuensi yang
   diterima user ("kalau ukuran hurufnya diperbesar pasti tidak muat [di baris yang sama]"),
   BUKAN bug. Dipakai bareng oleh layoutNotaCanvas() (JPG/WA) & buildNotaPDFBlob() (PDF)
   supaya hasilnya konsisten di kedua format -- TIDAK menyentuh escposBytesFromLines()
   (Bluetooth, cuma 3 pilihan ukuran huruf diskrit bawaan printer) atau
   linesToPrintHTML()/printLinesViaBrowser() (AirPrint, di luar lingkup laporan ini). */
var NOTA_FONT_SCALE = 1.15;
var NOTA_MARGIN_X_MM = 2;
/* Hitung ukuran kanvas nota (lebar/tinggi px, baris yang sudah dibungkus, dkk)
   pada satu nilai SCALE (px per mm) tertentu -- dipisah dari buildNotaCanvas()
   supaya bisa dipanggil 2x: sekali untuk "mengintip" apakah hasilnya akan
   kepanjangan, sekali lagi dengan SCALE yang sudah disesuaikan kalau perlu. */
function layoutNotaCanvas(lines, pageWidthMm, scale){
  const mmToPx = mm => mm*scale;
  const ptToPx = pt => pt*NOTA_FONT_SCALE*0.3528*scale;
  const widthPx = Math.round(mmToPx(pageWidthMm));
  const marginX = mmToPx(NOTA_MARGIN_X_MM), marginY = mmToPx(8), lh = mmToPx(4.6), logoSize = mmToPx(16);
  const usableWidthPx = widthPx - marginX*2;
  const measureCtx = document.createElement('canvas').getContext('2d');
  const wrapped = wrapCanvasLines(measureCtx, lines, usableWidthPx, ptToPx);
  const heightPx = Math.max(Math.round(wrapped.length*lh + marginY*2 + logoSize + mmToPx(4)), Math.round(mmToPx(40)));
  return { mmToPx, ptToPx, widthPx, marginX, marginY, lh, logoSize, heightPx, wrapped };
}
async function buildNotaCanvas(lines, pageWidthMm){
  /* REGRESI (ditemukan user 21 Okt 2026, lewat foto nota tercetak yang
     pecah/tidak terbaca dibanding nota app lain): SCALE dasar 8 px/mm
     TERNYATA kebalikan dari dugaan semula -- bukan nota PANJANG yang
     kehilangan opsi "Kualitas HD" WhatsApp, tapi nota PENDEK. Di SCALE=8,
     nota pendek (sedikit baris) menghasilkan kanvas cuma sekitar 640x800px
     (~0.5 megapiksel, lebar 80mm) -- riset publik soal fitur HD WhatsApp
     bilang opsi HD cuma ditawarkan untuk foto yang "cukup besar"
     resolusi/ukurannya (dianggap mirip foto kamera asli, bukan screenshot/
     gambar kecil) -- nota sekecil itu kemungkinan dianggap "terlalu kecil
     untuk ditawari pilihan", jadi langsung lewat kompresi standar WA yang
     sudah pasti merusak teks monospace tipis jadi pecah/buram. Nota PANJANG
     (banyak baris) justru otomatis jadi tinggi secara piksel, total
     megapiksel-nya lebih besar, kemungkinan itu sebabnya nota panjang malah
     DITAWARI opsi HD -- persis laporan user: nota pendek TIDAK ada pilihan
     HD, nota panjang ADA.

     Perbaikan: naikkan SCALE dasar dari 8 jadi 16 px/mm -- bukan cuma
     menebak-nebak ambang WhatsApp, tapi perbaikan yang sehat dengan
     sendirinya (lebih banyak piksel per karakter = teks lebih tajam
     walau tetap kena kompresi apa pun), SEKALIGUS membuat nota pendek
     sekarang ~2 megapiksel (lebar 80mm -> ~1280px, nota 15 baris -> tinggi
     ~1650px) -- jauh di atas ambang "kualitas standar" (~1,68 megapiksel)
     yang ditemukan riset sebelumnya, jadi lebih mungkin dianggap "cukup
     besar" oleh WhatsApp. Cap MAX_LONG_EDGE_PX di bawah TETAP dipertahankan
     (logic-nya proporsional terhadap SCALE berapa pun, otomatis menyesuaikan)
     supaya nota yang BENAR-BENAR panjang tetap tidak melampaui ambang ATAS
     WhatsApp (~4096px) seperti perbaikan sebelumnya. */
  const BASE_SCALE = 16; // px per mm
  const MAX_LONG_EDGE_PX = 4000; // margin aman di bawah ~4096px
  const probe = layoutNotaCanvas(lines, pageWidthMm, BASE_SCALE);
  const longEdgeAtBase = Math.max(probe.widthPx, probe.heightPx);
  const scale = longEdgeAtBase > MAX_LONG_EDGE_PX ? BASE_SCALE * (MAX_LONG_EDGE_PX / longEdgeAtBase) : BASE_SCALE;
  const layout = scale === BASE_SCALE ? probe : layoutNotaCanvas(lines, pageWidthMm, scale);
  const { mmToPx, ptToPx, widthPx, marginX, marginY, lh, logoSize, heightPx, wrapped } = layout;

  const canvas = document.createElement('canvas');
  canvas.width = widthPx;
  canvas.height = heightPx;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.fillStyle = '#000000';
  ctx.textBaseline = 'alphabetic';

  const centerX = widthPx/2;
  let y = marginY;
  try{
    const img = await loadImageEl(shopLogoSrc());
    ctx.save();
    ctx.beginPath();
    ctx.arc(centerX, y + logoSize/2, logoSize/2, 0, Math.PI*2);
    ctx.closePath();
    ctx.clip();
    ctx.drawImage(img, centerX - logoSize/2, y, logoSize, logoSize);
    ctx.restore();
    y += logoSize + mmToPx(3);
  }catch(e){ /* lanjut tanpa logo kalau gagal dimuat */ }

  /* REGRESI (22 Okt 2026): user bandingkan foto nota JPG -- baris b:true (mis.
     "TIMBANGAN SEKARANG" & detailnya) tidak cukup beda ketebalannya dari baris
     biasa, dan keduanya secara umum masih terasa tipis. Keyword CSS/canvas
     "bold" doang kadang kurang kontras untuk 'Courier New' di resolusi macam
     ini. drawBoldAwareText() di bawah -- dipakai GANTI fillText() langsung di
     ketiga cabang (icon/tengah/kiri) -- SELALU menebalkan via strokeText()
     tipis di atas fillText() (bukan cuma pakai font-weight bawaan), dan baris
     b:true dapat lineWidth 2x lebih tebal lagi dari baris biasa -- supaya ADA
     perbedaan jelas antara bold & tidak, bukan cuma sama-sama "agak tebal". */
  const boldStrokeWidth = ptToPx(9) * 0.015; // acuan dari ukuran badan teks normal (s:9), konstan untuk semua baris
  const drawBoldAwareText = (text, x, yPos, bold) => {
    ctx.lineWidth = boldStrokeWidth * (bold ? 2 : 1);
    ctx.strokeStyle = '#000000';
    ctx.strokeText(text, x, yPos);
    ctx.fillText(text, x, yPos);
  };
  wrapped.forEach(line=>{
    const px = Math.round(ptToPx(line.s||9));
    ctx.font = `${line.it?'italic ':''}${line.b?'bold ':''}${px}px 'Courier New', monospace`;
    y += lh*0.72;
    if(line.icon){
      /* Lencana WA (bubble hijau + gagang telepon) / Gmail (amplop + flap merah)
         digambar langsung sebagai vektor lewat drawIconBadgeOnCanvas() — bukan
         emoji/glyph font — supaya bentuk & warnanya selalu konsisten dan benar-benar
         kebaca sebagai WhatsApp/Gmail di semua perangkat. */
      const textW = ctx.measureText(line.t).width;
      const d = px*1.5, gap = mmToPx(1.3);
      const totalW = d + gap + textW;
      const startX = line.c ? (centerX - totalW/2) : (marginX + (line.indentPx||0));
      drawIconBadgeOnCanvas(ctx, line.icon, startX, y - px*0.9, d);
      ctx.fillStyle = '#000000';
      ctx.textAlign = 'left'; ctx.textBaseline = 'alphabetic';
      drawBoldAwareText(line.t, startX + d + gap, y, line.b);
    } else if(line.c){
      const w = ctx.measureText(line.t).width;
      drawBoldAwareText(line.t, centerX - w/2, y, line.b);
    } else {
      drawBoldAwareText(line.t, marginX + (line.indentPx||0), y, line.b);
    }
    y += lh*0.28;
  });

  return canvas;
}
async function buildNotaJPEGBlob(lines, pageWidthMm){
  const canvas = await buildNotaCanvas(lines, pageWidthMm);
  return await new Promise(resolve=> canvas.toBlob(resolve, 'image/jpeg', 0.92));
}
/* Dipakai KHUSUS tombol "Simpan sebagai Gambar" -- di HP membuka share sheet OS
   (user bebas pilih WA/Galeri/app lain sendiri), di desktop langsung unduh biasa.
   Untuk tombol "Kirim via WhatsApp", lihat shareNotaViaWhatsApp() di bawah --
   SENGAJA fungsi terpisah, bukan cuma varian function ini, karena "Kirim via
   WhatsApp" tidak boleh menampilkan share sheet generik sama sekali (lihat
   komentar shareNotaViaWhatsApp()). */
async function shareOrDownloadNotaImage(lines, filenameBase, pageWidthMm, shareTitle){
  const blob = await buildNotaJPEGBlob(lines, pageWidthMm);
  const filename = `${filenameBase}.jpg`;
  if(!blob){ showToast(t('Gagal membuat gambar nota')); return; }
  saveToDownloadsGallery(blob, filename);
  try{
    const file = new File([blob], filename, { type:'image/jpeg' });
    if(isMobileDevice() && navigator.canShare && navigator.canShare({ files:[file] })){
      await navigator.share({ files:[file], title: filename, text: shareTitle||'' });
      return;
    }
  }catch(e){ /* dibatalkan atau tidak didukung, lanjut unduh biasa */ }
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = filename;
  document.body.appendChild(a); a.click(); document.body.removeChild(a);
  setTimeout(()=> URL.revokeObjectURL(url), 5000);
  showToast(isMobileDevice()
    ? t('Gambar nota diunduh. Buka WhatsApp/WhatsApp Business lalu lampirkan dari folder Download.')
    : t('Gambar nota diunduh ke folder Download.'));
}
/* ===================== NOTA KE WHATSAPP (LANGSUNG, TANPA SHARE SHEET) =====================
   REGRESI KE-4 (ditemukan user langsung di HP): tombol "Kirim via WhatsApp" tadinya
   masih memanggil navigator.share() di mobile (warisan dari shareOrDownloadNotaImage()
   di atas) -- hasilnya share sheet OS GENERIK muncul (WA, Download, Share, app
   lain-lain), BUKAN langsung ke WhatsApp. User tegas: "harusnya hanya kirim lewat
   wa... saat klik kirim lewat wa, langsung buka wa, jika di nota ada nomornya
   langsung masuk ke chat, jika tidak ada nomor cukup buka sampai halaman depan wa"
   -- jadi tombol ini TIDAK BOLEH pernah menyerahkan pilihan ke share sheet OS sama
   sekali, di HP MAUPUN desktop (konsisten, bukan beda perilaku per platform lagi).

   Fungsi ini SENGAJA dipisah total dari shareOrDownloadNotaImage() (bukan lagi versi
   dengan parameter tambahan) -- lebih jelas bahwa ini jalur yang berbeda tujuannya
   ("kirim ke kontak WA tertentu" vs "simpan/bagikan ke mana saja"), dan supaya
   shareOrDownloadNotaImage() ("Simpan sebagai Gambar") tidak perlu tahu apa-apa
   soal WA sama sekali.

   Alur SAMA di semua platform: unduh/simpan gambar dulu -> alert() (modal, wajib
   di-OK -- lihat kenapa bukan showToast() di komentar REGRESI KETIGA sebelumnya)
   menjelaskan WhatsApp TIDAK BISA otomatis menerima lampiran dari luar (batasan
   platform, bukan app ini) -> baru openWA() membuka WhatsApp langsung: kalau
   waPhone terisi, langsung ke chat kontak itu; kalau kosong, buka wa.me/?text=
   (halaman depan WA, biarkan user pilih kontak sendiri -- pola yang sama persis
   dipakai shareReferral() fallback-nya, js/03-langganan.js). SENGAJA TIDAK pakai
   target='wa' (jalur intent:// Android di openWA() yang coba paksa buka app
   WhatsApp spesifik) -- link wa.me biasa (window.open()) sudah otomatis dibuka
   app WhatsApp terpasang di Android/iOS lewat universal link OS sendiri, tanpa
   perlu trik tambahan, dan ini juga yang membuat perilaku konsisten di semua
   platform (bukan percabangan isAndroid lagi di tombol ini). */
async function shareNotaViaWhatsApp(lines, filenameBase, pageWidthMm, waPhone){
  const blob = await buildNotaJPEGBlob(lines, pageWidthMm);
  const filename = `${filenameBase}.jpg`;
  if(!blob){ showToast(t('Gagal membuat gambar nota')); return; }
  saveToDownloadsGallery(blob, filename);
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = filename;
  document.body.appendChild(a); a.click(); document.body.removeChild(a);
  setTimeout(()=> URL.revokeObjectURL(url), 5000);
  alert(`${t('Gambar nota tersimpan.')}\n\n${t('WhatsApp TIDAK BISA otomatis melampirkan file dari sini -- setelah klik OK, WhatsApp akan terbuka. Di sana:')}\n${t('1. Klik ikon lampiran (📎) di kotak chat')}\n${t('2. Pilih gambar nota yang baru tersimpan')}`);
  openWA(waPhone ? normalizePhone(waPhone) : '', '');
}
/* ===================== NOTA JPG "HD" (DIKIRIM SEBAGAI DOKUMEN) =====================
   PERCOBAAN PERTAMA (sudah dicoba & GAGAL di HP asli -- lihat riwayat git):
   membagikan file .jpg lewat navigator.share() dengan File bertipe
   application/octet-stream, berharap WhatsApp mengenalinya sebagai Dokumen.
   Ternyata Chrome/Android SENDIRI yang menolak: navigator.canShare() melihat
   ketidakcocokan ekstensi .jpg dengan MIME generik itu dan menganggapnya
   TIDAK didukung untuk dibagikan sama sekali (demi keamanan, mencegah situs
   memalsukan jenis file) -- akibatnya kode selalu jatuh ke unduh biasa, dan
   kalaupun user lalu mencoba bagikan file itu manual dari galeri, filenya
   tetap dikenali sebagai foto biasa (MIME asli image/jpeg) dan tetap
   dikompres WA seperti biasa. Jadi trik MIME ini TIDAK BISA dipaksakan lewat
   Web Share API dari situs web -- baik Chrome maupun WhatsApp yang menolak,
   bukan bug di app ini.

   SATU-SATUNYA cara JPG beneran tidak dikompres WA: pakai tombol "Dokumen"
   DI DALAM app WhatsApp sendiri (bukan lewat dialog Share dari luar) --
   fitur asli WhatsApp untuk kirim file apa adanya. Ini tidak bisa dipicu
   otomatis dari web, jadi di sini kita cuma memaksa unduh file (skip
   navigator.share() sama sekali, supaya user tidak salah pakai tombol Share
   biasa yang pasti berujung terkompres lagi) lalu memandu user lewat
   alert() -- dipilih alert() (bukan showToast() yang cuma tampil sebentar)
   karena isinya langkah-demi-langkah yang harus dibaca sampai selesai, sama
   seperti pola kode undangan/kode pendaftaran di js/02-init-data.js &
   js/05-admin.js. */
async function shareNotaImageAsDocument(lines, filenameBase, pageWidthMm){
  const blob = await buildNotaJPEGBlob(lines, pageWidthMm);
  const filename = `${filenameBase}-HD.jpg`;
  if(!blob){ showToast(t('Gagal membuat gambar nota')); return; }
  saveToDownloadsGallery(blob, filename);
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = filename;
  document.body.appendChild(a); a.click(); document.body.removeChild(a);
  setTimeout(()=> URL.revokeObjectURL(url), 5000);
  alert(`${t('File JPG HD tersimpan:')} ${filename}\n\n${t('PENTING -- supaya TIDAK ikut dikompres WhatsApp, JANGAN pakai tombol Bagikan/Share biasa. Kirim manual begini:')}\n${t('1. Buka WhatsApp, pilih obrolan tujuan')}\n${t('2. Tekan ikon lampiran (📎)')}\n${t('3. Pilih "Dokumen" (BUKAN Galeri/Foto)')}\n${t('4. Cari & pilih file di atas dari folder Download')}`);
}
/* Render shopLogoSrc() ke canvas persegi kecil dengan clip lingkaran (sama
   seperti logo di buildNotaCanvas()), lalu kembalikan sebagai data URL PNG --
   jsPDF butuh data gambar mentah (base64/Image element langsung tidak selalu
   konsisten antar versi), dan PNG dipilih karena selalu valid apapun format
   sumbernya (JPEG upload user maupun ikon default). null kalau logo gagal
   dimuat (mis. belum ada koneksi ke Supabase Storage) -- caller tinggal skip
   menggambar logo, sama seperti try/catch di buildNotaCanvas(). */
async function loadCircularLogoDataURL(sizePx){
  try{
    const img = await loadImageEl(shopLogoSrc());
    const c = document.createElement('canvas');
    c.width = sizePx; c.height = sizePx;
    const cctx = c.getContext('2d');
    cctx.beginPath();
    cctx.arc(sizePx/2, sizePx/2, sizePx/2, 0, Math.PI*2);
    cctx.closePath();
    cctx.clip();
    cctx.drawImage(img, 0, 0, sizePx, sizePx);
    return c.toDataURL('image/png');
  }catch(e){ return null; }
}
/* Rasterisasi string SVG (dipakai bareng iconBadgeSVG() di atas -- SVG yang
   SAMA PERSIS dipakai nota versi HTML) jadi data URL PNG lewat canvas
   perantara, supaya bisa di-addImage() ke PDF. Ini yang membuat ikon WA/Email
   di PDF benar-benar identik bentuknya dengan versi HTML/JPG (bubble hijau +
   gagang telepon asli, amplop + flap merah asli), bukan replika kasar dari
   primitif bentuk jsPDF (percobaan sebelumnya cuma lingkaran hijau polos --
   user menunjukkan screenshot logo WA asli dan menegaskan itu masih salah). */
function svgStringToPNGDataURL(svgString, sizePx){
  return new Promise((resolve, reject)=>{
    const url = URL.createObjectURL(new Blob([svgString], { type:'image/svg+xml' }));
    const img = new Image();
    img.onload = ()=>{
      const c = document.createElement('canvas');
      c.width = sizePx; c.height = sizePx;
      c.getContext('2d').drawImage(img, 0, 0, sizePx, sizePx);
      URL.revokeObjectURL(url);
      try{ resolve(c.toDataURL('image/png')); }catch(e){ reject(e); }
    };
    img.onerror = (e)=>{ URL.revokeObjectURL(url); reject(e); };
    img.src = url;
  });
}
/* ===================== NOTA VERSI PDF (KUALITAS HD SAAT DIBAGIKAN) =====================
   WhatsApp SELALU mengompres ulang file yang dikirim sebagai foto (JPG/PNG) --
   berapa pun tinggi resolusi sumbernya -- sehingga hasilnya tetap terlihat
   buram di sisi penerima. File PDF sebaliknya dikirim WhatsApp sebagai
   dokumen, TANPA kompresi ulang apa pun. Jadi versi PDF ini bukan sekadar
   format alternatif, tapi cara nyata mendapatkan nota yang tetap tajam saat
   dibagikan lewat WA. Pakai array `lines` yang sama dengan versi JPG/Bluetooth/
   Browser print supaya isinya tetap konsisten, dan pakai wrapCanvasLines() yang
   sama juga untuk membungkus baris panjang & menghitung tinggi halaman --
   font 'Courier New' (canvas) & 'courier' (jsPDF) sama-sama monospace jadi
   lebar tulisannya sebangun.

   Logo toko & badge ikon WA/Email (regresi bug nyata, 2 iterasi sebelumnya
   masih ditolak user): versi pertama PDF ini TIDAK menggambar logo/ikon sama
   sekali (cuma teks polos); versi kedua ganti jadi label teks berwarna
   "WA:"/"Email:" (masih bukan ikon); versi ketiga ganti jadi bentuk vektor
   buatan sendiri (roundedRect+circle polos) yang TIDAK mirip logo WhatsApp
   asli. Perbaikan final: pakai ULANG SVG yang SAMA PERSIS dengan iconBadgeSVG()
   (dipakai nota versi HTML) lewat svgStringToPNGDataURL() di atas, supaya
   bentuknya identik -- bukan reka ulang bentuk baru lagi. */
async function buildNotaPDFBlob(lines, pageWidthMm){
  const { jsPDF } = window.jspdf;
  const SCALE = 8; // samakan dengan buildNotaCanvas() supaya pembungkusan baris konsisten
  const marginMm = NOTA_MARGIN_X_MM, lhMm = 4.6, logoSizeMm = 16; // NOTA_MARGIN_X_MM/NOTA_FONT_SCALE: lihat komentar layoutNotaCanvas()
  const usableWidthPx = (pageWidthMm - marginMm*2) * SCALE;
  const measureCtx = document.createElement('canvas').getContext('2d');
  const wrapped = wrapCanvasLines(measureCtx, lines, usableWidthPx, pt => pt*NOTA_FONT_SCALE*0.3528*SCALE);
  const [logoDataUrl, waIconDataUrl, emailIconDataUrl] = await Promise.all([
    loadCircularLogoDataURL(256),
    svgStringToPNGDataURL(iconBadgeSVG('wa'), 128).catch(()=>null),
    svgStringToPNGDataURL(iconBadgeSVG('email'), 128).catch(()=>null),
  ]);
  const heightMm = Math.max(wrapped.length*lhMm + marginMm*2 + 4 + (logoDataUrl ? logoSizeMm + 3 : 0), 40);
  const doc = new jsPDF({ unit:'mm', format:[pageWidthMm, heightMm] });
  const centerXmm = pageWidthMm/2;
  let y = marginMm;
  if(logoDataUrl){
    doc.addImage(logoDataUrl, 'PNG', centerXmm - logoSizeMm/2, y, logoSizeMm, logoSizeMm);
    y += logoSizeMm + 3;
  }
  y += 3;
  /* REGRESI (22 Okt 2026): sama seperti drawBoldAwareText() di buildNotaCanvas()
     -- doc.setFont(..., 'bold') (font Courier-Bold bawaan jsPDF) saja tidak cukup
     kontras menurut user. jsPDF text() mendukung renderingMode PDF asli
     ('fillThenStroke' = isi lalu garis tepi, operator PDF Tr 2) -- dipakai di
     SEMUA baris (menebalkan garis tepi semua teks sedikit) dengan lineWidth 2x
     lebih tebal khusus baris b:true, supaya ada beda jelas bold vs tidak. */
  doc.setDrawColor(0,0,0);
  const boldStrokeWidthMm = 9 * NOTA_FONT_SCALE * 0.3528 * 0.015;
  wrapped.forEach(line=>{
    const style = line.b ? (line.it ? 'bolditalic' : 'bold') : (line.it ? 'italic' : 'normal');
    doc.setFont('courier', style);
    doc.setFontSize((line.s||9)*NOTA_FONT_SCALE);
    doc.setLineWidth(boldStrokeWidthMm * (line.b ? 2 : 1));
    const textOpts = { renderingMode: 'fillThenStroke' };
    const indentMm = (line.indentPx||0) / SCALE;
    if(line.icon){
      const sizeUnitMm = (line.s||9)*NOTA_FONT_SCALE*0.3528; // padanan px=ptToPx(line.s) di canvas, tanpa SCALE karena jsPDF sudah dalam mm
      const sizeMm = sizeUnitMm*1.5; // padanan d=px*1.5
      const gapMm = 1.3; // padanan mmToPx(1.3), sudah dalam mm jadi tidak perlu dibagi SCALE
      const textW = doc.getTextWidth(String(line.t));
      const totalW = sizeMm + gapMm + textW;
      const startX = line.c ? (centerXmm - totalW/2) : (marginMm + indentMm);
      const iconDataUrl = line.icon==='wa' ? waIconDataUrl : emailIconDataUrl;
      if(iconDataUrl) doc.addImage(iconDataUrl, 'PNG', startX, y - sizeUnitMm*0.9, sizeMm, sizeMm);
      doc.text(String(line.t), startX + sizeMm + gapMm, y, textOpts);
    } else if(line.c){
      doc.text(String(line.t), centerXmm, y, { ...textOpts, align:'center' });
    } else {
      doc.text(String(line.t), marginMm + indentMm, y, textOpts);
    }
    y += lhMm;
  });
  return doc.output('blob');
}
async function shareOrDownloadNotaPDF(lines, filenameBase, pageWidthMm, shareTitle){
  const blob = await buildNotaPDFBlob(lines, pageWidthMm);
  const filename = `${filenameBase}.pdf`;
  if(!blob){ showToast(t('Gagal membuat PDF nota')); return; }
  saveToDownloadsGallery(blob, filename);
  try{
    const file = new File([blob], filename, { type:'application/pdf' });
    if(isMobileDevice() && navigator.canShare && navigator.canShare({ files:[file] })){
      await navigator.share({ files:[file], title: filename, text: shareTitle||'' });
      return;
    }
  }catch(e){ /* dibatalkan atau tidak didukung, lanjut unduh biasa */ }
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = filename;
  document.body.appendChild(a); a.click(); document.body.removeChild(a);
  setTimeout(()=> URL.revokeObjectURL(url), 5000);
  showToast(isMobileDevice()
    ? t('PDF nota diunduh. Buka WhatsApp/WhatsApp Business lalu lampirkan dari folder Download -- PDF tidak dikompres WA, jadi tetap tajam.')
    : t('PDF nota diunduh ke folder Download.'));
}
async function downloadUsageNotaPDF(){
  const s = subscriptions.find(x=>x.id===currentSubscriptionId);
  if(!s) return;
  let lines, tanggalForName;
  if(currentBatchUsageIds){
    const newItems = currentUsageList.filter(u=>currentBatchUsageIds.includes(u.id));
    if(newItems.length===0) return;
    lines = isTempo(s) ? buildTempoBatchUsageNotaPDFLines(newItems, s) : buildUsageBatchNotaPDFLines(newItems, s);
    tanggalForName = newItems[0].tanggal;
  } else {
    const usage = currentUsageList.find(u=>u.id===currentUsageNotaId);
    if(!usage) return;
    lines = buildUsageNotaPDFLines(usage, s);
    tanggalForName = usage.tanggal;
  }
  const tempo = isTempo(s);
  const filenameBase = `${tempo ? 'Nota-Transaksi' : 'Nota-Timbangan'}-${tanggalForName}-${(s.nama||t('pelanggan')).replace(/\s+/g,'-')}`;
  await shareOrDownloadNotaPDF(lines, filenameBase, 80, `${tempo ? t('Nota transaksi laundry') : t('Nota timbangan laundry')} - ${s.nama}`);
  closeUsageNotaOptions();
}
async function downloadUsageNotaImageHD(){
  const s = subscriptions.find(x=>x.id===currentSubscriptionId);
  if(!s) return;
  let lines, tanggalForName;
  if(currentBatchUsageIds){
    const newItems = currentUsageList.filter(u=>currentBatchUsageIds.includes(u.id));
    if(newItems.length===0) return;
    lines = isTempo(s) ? buildTempoBatchUsageNotaPDFLines(newItems, s) : buildUsageBatchNotaPDFLines(newItems, s);
    tanggalForName = newItems[0].tanggal;
  } else {
    const usage = currentUsageList.find(u=>u.id===currentUsageNotaId);
    if(!usage) return;
    lines = buildUsageNotaPDFLines(usage, s);
    tanggalForName = usage.tanggal;
  }
  const tempo = isTempo(s);
  const filenameBase = `${tempo ? 'Nota-Transaksi' : 'Nota-Timbangan'}-${tanggalForName}-${(s.nama||t('pelanggan')).replace(/\s+/g,'-')}`;
  await shareNotaImageAsDocument(lines, filenameBase, 80);
  closeUsageNotaOptions();
}
/* ===================== CETAK BLUETOOTH (PRINTER THERMAL) =====================
   Pakai Web Bluetooth API (Chrome Android/desktop — TIDAK didukung Safari/iOS)
   untuk mengirim nota langsung ke printer thermal 58mm/80mm lewat ESC/POS raw
   text, tanpa app tambahan. Sama seperti buildNotaCanvas(), sumbernya array
   `lines` yang sama dipakai versi PDF/JPG (t/c/b/s per baris) — supaya semua
   format nota (WA, PDF, JPG, Bluetooth) selalu konsisten kontennya. */
var btPrinterDevice = null;
var btPrinterServer = null;
var btPrinterChar = null;
/* UUID service yang umum dipakai printer thermal Bluetooth murah (BLE UART-like:
   ISSC/Microchip transparent UART, dan beberapa varian generic printer service).
   Web Bluetooth cuma boleh mengakses service yang disebut di sini — printer
   dengan UUID lain tidak akan ketemu karakteristik tulisnya. */
var BT_PRINTER_SERVICE_UUIDS = [
  '000018f0-0000-1000-8000-00805f9b34fb',
  '49535343-fe7d-4ae5-8fa9-9fafd205e455',
  '0000ff00-0000-1000-8000-00805f9b34fb',
  '0000ffe0-0000-1000-8000-00805f9b34fb',
  'e7810a71-73ae-499d-8c15-faa9aef0c3f2'
];
function isBluetoothPrintSupported(){
  return !!(navigator.bluetooth && navigator.bluetooth.requestDevice);
}
function renderBtPrinterStatus(){
  const el = document.getElementById('btPrinterStatus');
  if(!el) return;
  if(btPrinterDevice && btPrinterServer && btPrinterServer.connected){
    el.textContent = `${t('Tersambung:')} ${btPrinterDevice.name || t('(tanpa nama)')}`;
  } else if(!isBluetoothPrintSupported()){
    el.textContent = t('Browser ini belum mendukung Bluetooth Web — pakai Chrome di Android/laptop');
  } else {
    el.textContent = t('Belum tersambung');
  }
}
/* Printer thermal murah umumnya cuma bisa cetak ASCII/CP437, jadi emoji &
   simbol unicode di nota (—, •, ✓, 🟢, 📧, dst.) diganti/dibuang dulu supaya
   tidak keluar sebagai karakter acak di kertas. */
function sanitizeForThermal(s){
  if(!s) return '';
  return String(s)
    .replace(/[—–]/g, '-')
    .replace(/[“”]/g, '"')
    .replace(/[‘’]/g, "'")
    .replace(/•/g, '-')
    .replace(/✓/g, 'v')
    .replace(/[\u{1F000}-\u{1FFFF}\u{2600}-\u{27BF}\u{2190}-\u{21FF}\u{2B00}-\u{2BFF}️]/gu, '')
    .replace(/[^\x00-\x7E]/g, '')
    .trim();
}
function concatBytes(chunks){
  let total = 0;
  chunks.forEach(c=>{ total += c.length; });
  const out = new Uint8Array(total);
  let offset = 0;
  chunks.forEach(c=>{ out.set(c, offset); offset += c.length; });
  return out;
}
/* Ubah array `lines` (format yang sama dipakai buildReceiptPDFLines() dkk.)
   jadi perintah mentah ESC/POS: ESC @ (init), ESC a (rata tengah/kiri),
   ESC E (tebal), GS ! (ukuran huruf), lalu teksnya + line feed per baris. */
/* REGRESI (21 Okt 2026): user melaporkan hasil cetak Bluetooth "ketebalan font
   kurang kelihatan terlalu tipis" untuk baris b:true. Sebabnya: cuma ESC E
   (Emphasized/bold) yang dipakai -- di banyak printer thermal clone murah,
   efek ESC E sendirian SANGAT HALUS (nyaris tidak kelihatan beda dari teks
   normal), beda jauh dari "bold" di layar HP/JPG/PDF (yang benar-benar pakai
   font weight berbeda). Ditambahkan GS G (Double-Strike Mode, standar ESC/POS
   Epson yang didukung luas printer clone) BARENGAN dengan ESC E setiap kali
   bold -- printer mencetak tiap titik 2x (sedikit geser), hasilnya jauh lebih
   tebal & kontras tanpa perlu mengubah ukuran huruf sama sekali. */
function escposBytesFromLines(lines){
  const enc = new TextEncoder();
  const chunks = [ new Uint8Array([0x1B,0x40]) ]; // ESC @ — reset printer
  let curAlign = -1, curBold = -1, curSize = -1;
  lines.forEach(line=>{
    const align = line.c ? 1 : 0;
    const bold = line.b ? 1 : 0;
    const size = (line.s>=12) ? 0x11 : (line.s>=10 ? 0x01 : 0x00); // 0x11=lebar+tinggi 2x, 0x01=tinggi 2x, 0x00=normal
    if(align!==curAlign){ chunks.push(new Uint8Array([0x1B,0x61,align])); curAlign=align; }
    if(bold!==curBold){
      chunks.push(new Uint8Array([0x1B,0x45,bold])); // ESC E -- emphasized
      chunks.push(new Uint8Array([0x1B,0x47,bold])); // ESC G -- double-strike (bareng ESC E, lebih tebal/kontras)
      curBold=bold;
    }
    if(size!==curSize){ chunks.push(new Uint8Array([0x1D,0x21,size])); curSize=size; }
    chunks.push(enc.encode(sanitizeForThermal(line.t)));
    chunks.push(new Uint8Array([0x0A]));
  });
  chunks.push(new Uint8Array([0x1B,0x45,0x00])); // tebal off
  chunks.push(new Uint8Array([0x1B,0x47,0x00])); // double-strike off
  chunks.push(new Uint8Array([0x1D,0x21,0x00])); // ukuran normal
  chunks.push(new Uint8Array([0x1B,0x61,0x00])); // rata kiri
  chunks.push(new Uint8Array([0x0A,0x0A,0x0A])); // spasi buat sobek kertas
  return concatBytes(chunks);
}
// Kalau sudah ada percobaan sambung yang BERJALAN, panggilan berikutnya
// (misal dari dua tombol "Cetak Bluetooth" yang ter-tap dobel sebelum
// koneksi pertama selesai) cuma MENUNGGU promise yang sama, bukan mulai
// requestDevice() KEDUA -- Chrome menolak requestDevice() baru selama
// dialog pilih printer sebelumnya masih terbuka (InvalidStateError), jadi
// tanpa guard ini salah satu panggilan akan gagal dengan toast error yang
// membingungkan padahal usernya cuma tap dobel tanpa sadar.
var btConnectPromise = null;
async function connectBluetoothPrinter(){
  if(btConnectPromise) return btConnectPromise;
  btConnectPromise = connectBluetoothPrinterImpl();
  try{ return await btConnectPromise; }
  finally{ btConnectPromise = null; }
}
async function connectBluetoothPrinterImpl(){
  if(!isBluetoothPrintSupported()){
    showToast(t('Bluetooth Web tidak didukung di browser/perangkat ini — pakai Chrome di Android/laptop'));
    return false;
  }
  try{
    // Kalau printer ini sudah pernah dipilih di tab ini (biasanya kesininya
    // lagi karena BLE sempat putus sendiri -- printer thermal murah umum
    // auto-sleep kalau idle beberapa detik, lihat gattserverdisconnected di
    // bawah), coba sambung ULANG ke device YANG SAMA dulu lewat gatt.connect()
    // -- izin akses device itu masih berlaku selama tab ini belum di-refresh,
    // jadi TIDAK PERLU memunculkan dialog pilih printer lagi (regresi UX
    // nyata: sebelum ini requestDevice() selalu dipanggil ulang, user harus
    // pilih printer yang SAMA dari dialog tiap kali mau cetak lagi setelah
    // printer-nya sempat tidur). Kalau device lama itu sendiri sudah benar-
    // benar tidak terjangkau (dimatikan/dilepas jauh), baru jatuh ke
    // requestDevice() di bawah supaya user bisa pilih ulang/pilih printer lain.
    let device = btPrinterDevice;
    let isNewDevice = false;
    if(device){
      try{ await device.gatt.connect(); }
      catch(e){ device = null; }
    }
    if(!device){
      device = await navigator.bluetooth.requestDevice({
        acceptAllDevices: true,
        optionalServices: BT_PRINTER_SERVICE_UUIDS
      });
      await device.gatt.connect();
      isNewDevice = true;
    }
    const server = device.gatt;
    let writeChar = null;
    for(const uuid of BT_PRINTER_SERVICE_UUIDS){
      try{
        const service = await server.getPrimaryService(uuid);
        const chars = await service.getCharacteristics();
        writeChar = chars.find(c=>c.properties.write || c.properties.writeWithoutResponse) || null;
        if(writeChar) break;
      }catch(e){ /* printer ini tidak punya service ini, coba UUID berikutnya */ }
    }
    if(!writeChar){
      showToast(t('Printer tersambung tapi tidak ditemukan layanan cetak yang cocok — coba merek/model printer lain'));
      try{ device.gatt.disconnect(); }catch(e){}
      if(device===btPrinterDevice) btPrinterDevice = null; // jangan diam-diam coba device yang sama lagi lain kali, biar requestDevice() tampil lagi
      renderBtPrinterStatus();
      return false;
    }
    btPrinterDevice = device; btPrinterServer = server; btPrinterChar = writeChar;
    // Listener ini CUMA dipasang sekali per device baru (bukan tiap sambung
    // ulang ke device yang SAMA) -- kalau dipasang lagi tiap reconnect,
    // listener-nya menumpuk dan gattserverdisconnected berikutnya akan
    // memanggil callback ini berkali-kali.
    if(isNewDevice){
      device.addEventListener('gattserverdisconnected', ()=>{
        btPrinterServer = null; btPrinterChar = null;
        renderBtPrinterStatus();
      });
    }
    showToast(`${t('Printer')} "${device.name||''}" ${t('tersambung')}`);
    renderBtPrinterStatus();
    return true;
  }catch(e){
    renderBtPrinterStatus();
    if(e && e.name==='NotFoundError') return false; // dibatalkan user, tidak perlu toast error
    showToast(t('Gagal menyambungkan printer:') + ' ' + (e && e.message ? e.message : t('coba lagi')));
    return false;
  }
}
function disconnectBluetoothPrinter(){
  try{ if(btPrinterDevice && btPrinterDevice.gatt && btPrinterDevice.gatt.connected) btPrinterDevice.gatt.disconnect(); }catch(e){}
  btPrinterDevice = null; btPrinterServer = null; btPrinterChar = null;
  renderBtPrinterStatus();
}
// true selama satu printLinesViaBluetooth() masih mengirim byte ke printer --
// mencegah 2 nota ketimpa/ketukar tulisannya di karakteristik BLE yang sama
// kalau tombol "Cetak Bluetooth" tak sengaja ter-tap dobel (umum di touchscreen)
// sebelum nota pertama selesai terkirim. Tanpa guard ini, dua panggilan
// berjalan BERSAMAAN akan sama-sama menulis potongan byte-nya sendiri ke
// karakteristik yang sama tanpa urutan terjamin -- berisiko nota yang keluar
// di kertas jadi bercampur/acak dari 2 nota berbeda.
var btPrintInFlight = false;
async function printLinesViaBluetooth(lines){
  if(btPrintInFlight){
    showToast(t('Masih mengirim nota sebelumnya ke printer, tunggu sebentar'));
    return false;
  }
  if(!btPrinterChar || !btPrinterServer || !btPrinterServer.connected){
    const ok = await connectBluetoothPrinter();
    if(!ok) return false;
  }
  btPrintInFlight = true;
  try{
    const bytes = escposBytesFromLines(lines);
    const CHUNK = 180; // kirim per potongan kecil, sesuai batas paket BLE khas
    for(let i=0;i<bytes.length;i+=CHUNK){
      const chunk = bytes.slice(i, i+CHUNK);
      if(btPrinterChar.properties.writeWithoutResponse){
        await btPrinterChar.writeValueWithoutResponse(chunk);
      } else {
        await btPrinterChar.writeValue(chunk);
      }
      await new Promise(r=>setTimeout(r, 25));
    }
    showToast(t('Nota dikirim ke printer'));
    return true;
  }catch(e){
    showToast(t('Gagal mencetak — coba sambungkan ulang printernya'));
    btPrinterServer = null; btPrinterChar = null;
    renderBtPrinterStatus();
    return false;
  }finally{
    btPrintInFlight = false;
  }
}
async function printReceiptBluetooth(){
  const trx = transactions.find(t=>t.id===notaShareTrxId);
  if(!trx){ showToast(t('Nota tidak ditemukan')); return; }
  await printLinesViaBluetooth(buildReceiptPDFLines(trx));
}
async function printSubsInvoiceBluetooth(){
  const s = subscriptions.find(x=>x.id===currentSubscriptionId);
  if(!s) return;
  await printLinesViaBluetooth(buildSubsInvoicePDFLines(s));
}
async function printUsageNotaBluetooth(){
  const s = subscriptions.find(x=>x.id===currentSubscriptionId);
  if(!s) return;
  let lines;
  if(currentBatchUsageIds){
    const newItems = currentUsageList.filter(u=>currentBatchUsageIds.includes(u.id));
    if(newItems.length===0) return;
    lines = isTempo(s) ? buildTempoBatchUsageNotaPDFLines(newItems, s) : buildUsageBatchNotaPDFLines(newItems, s);
  } else {
    const usage = currentUsageList.find(u=>u.id===currentUsageNotaId);
    if(!usage) return;
    lines = buildUsageNotaPDFLines(usage, s);
  }
  await printLinesViaBluetooth(lines);
}
/* ===================== CETAK VIA BROWSER (AirPrint/printer lain) =====================
   Web Bluetooth TIDAK didukung Safari/iOS sama sekali, jadi ini jalur cetak
   cadangan yang jalan di semua browser: render nota sebagai HTML sederhana ke
   #printArea lalu panggil window.print() bawaan browser. Di iPhone, dialog
   cetak Safari otomatis menampilkan printer AirPrint yang ada di jaringan yang
   sama — cocok untuk printer thermal yang mendukung WiFi/AirPrint, bukan cuma
   Bluetooth. Pakai array `lines` yang sama dengan versi PDF/JPG/Bluetooth
   supaya isinya tetap konsisten di semua format. */
function linesToPrintHTML(lines){
  return lines.map(line=>{
    const align = line.c ? 'center' : 'left';
    const weight = line.b ? '800' : '400';
    const fontStyle = line.it ? 'italic' : 'normal';
    const size = (line.s>=12) ? '15px' : (line.s>=10 ? '13px' : '11.5px');
    return `<div style="text-align:${align};font-weight:${weight};font-style:${fontStyle};font-size:${size};white-space:pre-wrap;">${escapeHTML(line.t)}</div>`;
  }).join('');
}
function printLinesViaBrowser(lines){
  document.getElementById('printArea').innerHTML = `<div style="max-width:340px;margin:0 auto;font-family:'Space Mono',monospace;padding:20px;">${linesToPrintHTML(lines)}</div>`;
  window.print();
}
function printReceiptViaBrowser(){
  const trx = transactions.find(t=>t.id===notaShareTrxId);
  if(!trx){ showToast(t('Nota tidak ditemukan')); return; }
  printLinesViaBrowser(buildReceiptPDFLines(trx));
}
function printSubsInvoiceViaBrowser(){
  const s = subscriptions.find(x=>x.id===currentSubscriptionId);
  if(!s) return;
  printLinesViaBrowser(buildSubsInvoicePDFLines(s));
}
function printUsageNotaViaBrowser(){
  const s = subscriptions.find(x=>x.id===currentSubscriptionId);
  if(!s) return;
  let lines;
  if(currentBatchUsageIds){
    const newItems = currentUsageList.filter(u=>currentBatchUsageIds.includes(u.id));
    if(newItems.length===0) return;
    lines = isTempo(s) ? buildTempoBatchUsageNotaPDFLines(newItems, s) : buildUsageBatchNotaPDFLines(newItems, s);
  } else {
    const usage = currentUsageList.find(u=>u.id===currentUsageNotaId);
    if(!usage) return;
    lines = buildUsageNotaPDFLines(usage, s);
  }
  printLinesViaBrowser(lines);
}
async function downloadUsageNotaImage(){
  const s = subscriptions.find(x=>x.id===currentSubscriptionId);
  if(!s) return;
  let lines, tanggalForName;
  if(currentBatchUsageIds){
    const newItems = currentUsageList.filter(u=>currentBatchUsageIds.includes(u.id));
    if(newItems.length===0) return;
    lines = isTempo(s) ? buildTempoBatchUsageNotaPDFLines(newItems, s) : buildUsageBatchNotaPDFLines(newItems, s);
    tanggalForName = newItems[0].tanggal;
  } else {
    const usage = currentUsageList.find(u=>u.id===currentUsageNotaId);
    if(!usage) return;
    lines = buildUsageNotaPDFLines(usage, s);
    tanggalForName = usage.tanggal;
  }
  const tempo = isTempo(s);
  const filenameBase = `${tempo ? 'Nota-Transaksi' : 'Nota-Timbangan'}-${tanggalForName}-${(s.nama||t('pelanggan')).replace(/\s+/g,'-')}`;
  await shareOrDownloadNotaImage(lines, filenameBase, 80, `${tempo ? t('Nota transaksi laundry') : t('Nota timbangan laundry')} - ${s.nama}`);
  closeUsageNotaOptions();
}
/* Tombol "Kirim via WhatsApp" -- pakai shareNotaViaWhatsApp(), BUKAN
   shareOrDownloadNotaImage() yang dipakai downloadUsageNotaImage() (tombol
   "Simpan sebagai Gambar") -- lihat komentar shareNotaViaWhatsApp() kenapa dipisah. */
async function sendUsageNotaImageWA(){
  const s = subscriptions.find(x=>x.id===currentSubscriptionId);
  if(!s) return;
  let lines, tanggalForName;
  if(currentBatchUsageIds){
    const newItems = currentUsageList.filter(u=>currentBatchUsageIds.includes(u.id));
    if(newItems.length===0) return;
    lines = isTempo(s) ? buildTempoBatchUsageNotaPDFLines(newItems, s) : buildUsageBatchNotaPDFLines(newItems, s);
    tanggalForName = newItems[0].tanggal;
  } else {
    const usage = currentUsageList.find(u=>u.id===currentUsageNotaId);
    if(!usage) return;
    lines = buildUsageNotaPDFLines(usage, s);
    tanggalForName = usage.tanggal;
  }
  const tempo = isTempo(s);
  const filenameBase = `${tempo ? 'Nota-Transaksi' : 'Nota-Timbangan'}-${tanggalForName}-${(s.nama||t('pelanggan')).replace(/\s+/g,'-')}`;
  await shareNotaViaWhatsApp(lines, filenameBase, 80, s.hp);
  closeUsageNotaOptions();
}
/* Nomor nota diambil dari sequence di database (fungsi next_transaction_kode(),
   lihat README) supaya DIJAMIN unik & urut -- generate dari panjang array
   transactions di memori (cara lama) berisiko nomor KEMBAR: bisa terjadi
   kalau ada transaksi lama yang dihapus permanen (panjang array mengecil,
   nomor lama terpakai lagi), atau kalau 2 kasir/device menyimpan transaksi
   nyaris bersamaan (race condition, keduanya baca panjang array yang sama
   sebelum salah satu selesai tersimpan). Kalau migrasi SQL-nya belum
   dijalankan, tetap jalan pakai cara lama (fallback) supaya app tidak macet
   total -- tapi risiko nomor kembar di atas tetap ada sampai migrasi dijalankan. */
function getDeviceTag(){
  try{
    let tag = localStorage.getItem('nk_device_tag');
    if(!tag){
      const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
      let rnd = '';
      for(let i=0;i<2;i++) rnd += chars[Math.floor(Math.random()*chars.length)];
      tag = 'D' + rnd;
      localStorage.setItem('nk_device_tag', tag);
    }
    return tag;
  }catch(e){
    return 'D1';
  }
}
function nextKodeOffline(){
  try{
    let seq = parseInt(localStorage.getItem('nk_offline_seq') || '0', 10) + 1;
    localStorage.setItem('nk_offline_seq', String(seq));
    const tag = getDeviceTag();
    return `LND-${tag}-${String(seq).padStart(4,'0')}`;
  }catch(e){
    return 'LND-OFF-' + String(Date.now()).slice(-6);
  }
}
async function nextKode(){
  if(offlineMode || navigator.onLine === false){
    return nextKodeOffline();
  }
  try{
    const { data, error } = await sb.rpc('next_transaction_kode');
    if(!error && data) return data;
  }catch(e){ /* lanjut ke fallback di bawah */ }
  if(offlineIsNetworkError(null) || navigator.onLine === false) return nextKodeOffline();
  const n = transactions.length + 1;
  return 'LND-' + String(n).padStart(4,'0');
}

