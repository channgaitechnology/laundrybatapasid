/* ===================== SETTINGS MODAL ===================== */
function openSettings(){
  document.getElementById('setNama').value = settings.shopName||'';
  document.getElementById('setAlamat').value = settings.address||'';
  document.getElementById('setHP').value = settings.phone||'';
  document.getElementById('setCatatan').value = settings.note||'';
  const autoNotifyChk = document.getElementById('setAutoNotifySelesai');
  if(autoNotifyChk) autoNotifyChk.checked = !!settings.autoNotifySelesai;
  const logoPreview = document.getElementById('logoPreviewImg');
  if(logoPreview) logoPreview.src = shopLogoSrc();
  renderContactsList();
  renderOutletManagerList();
  renderBtPrinterStatus();
  if(currentRole==='owner') loadTeamList();
  const isAdmin = !!(currentUser && isAdminEmail(currentUser.email));
  document.getElementById('adminPlatformSection').style.display = isAdmin ? 'block' : 'none';
  document.getElementById('settingsTileAdmin').style.display = isAdmin ? 'flex' : 'none';
  if(isAdmin){ loadAdminData(); fillAppBrandingForm(); }
  closeSettingsSub(); // selalu mulai dari grid kategori, bukan nyangkut di sub terakhir yang dibuka
  document.getElementById('settingsModal').classList.add('show');
}
function closeSettings(){ document.getElementById('settingsModal').classList.remove('show'); }
/* Layar Pengaturan dua tingkat: grid kategori (kotak berlogo) dulu, baru
   ketuk satu kotak untuk masuk ke panel pengaturan spesifiknya — supaya
   tidak jadi satu halaman panjang berisi semua pengaturan sekaligus. */
function openSettingsSub(id){
  document.getElementById('settingsHome').style.display = 'none';
  document.getElementById('settingsSubView').style.display = 'block';
  document.querySelectorAll('.settings-sub-panel').forEach(p=>p.classList.remove('active'));
  const panel = document.getElementById('settingsSub-'+id);
  if(panel) panel.classList.add('active');
  const titles = {
    langganan:'💳 Langganan Aplikasi', profil:'🏪 Profil Toko', notifikasi:'🔔 Notifikasi',
    keamanan:'🔒 Keamanan Akun', kontak:'📇 Kontak Pelanggan', outlet:'🏬 Outlet / Cabang',
    printer:'🖨️ Printer Bluetooth', karyawan:'👥 Karyawan / Kasir', agent:'🤖 Kunci AI Agent', tema:'🌙 Tema Tampilan', bahasa:'🌐 Bahasa / Language',
    admin:'🔐 Admin Platform'
  };
  document.getElementById('settingsSubTitle').textContent = t(titles[id] || 'Pengaturan');
  if(id==='langganan') loadReferralCode();
  if(id==='agent') loadAgentKeys();
  if(id==='admin') renderAdminPushNotifStatus();
  if(id==='tema'){
    const btnLight = document.getElementById('themeBtnLight');
    const btnDark = document.getElementById('themeBtnDark');
    const btnSystem = document.getElementById('themeBtnSystem');
    [ [btnLight, currentTheme==='light'], [btnDark, currentTheme==='dark'], [btnSystem, currentTheme==='system'] ].forEach(([btn, active])=>{
      if(!btn) return;
      btn.style.background = active ? 'var(--mist)' : '';
      btn.style.borderColor = active ? 'var(--suds)' : '';
    });
  }
  if(id==='bahasa'){
    const btnId = document.getElementById('langBtnId');
    const btnEn = document.getElementById('langBtnEn');
    [ [btnId, currentLang==='id'], [btnEn, currentLang==='en'] ].forEach(([btn, active])=>{
      if(!btn) return;
      btn.style.background = active ? 'var(--mist)' : '';
      btn.style.borderColor = active ? 'var(--suds)' : '';
    });
  }
  document.getElementById('settingsModal').querySelector('.modal').scrollTop = 0;
}
function closeSettingsSub(){
  document.getElementById('settingsSubView').style.display = 'none';
  document.getElementById('settingsHome').style.display = 'block';
}
async function saveSettingsForm(){
  settings.shopName = document.getElementById('setNama').value.trim() || t('Toko Laundry Saya');
  settings.address = document.getElementById('setAlamat').value.trim();
  settings.phone = document.getElementById('setHP').value.trim();
  settings.note = document.getElementById('setCatatan').value.trim();
  await persistSettings();
  applySettingsToUI();
  closeSettings();
  showToast(t('Pengaturan disimpan'));
}
function applySettingsToUI(){
  document.getElementById('shopNameLabel').textContent = settings.shopName || t('Toko Laundry Saya');
  const logoEl = document.getElementById('appbarLogo');
  if(logoEl) logoEl.src = shopLogoSrc();
}
function setThemeMode(mode){
  currentTheme = mode;
  try{ localStorage.setItem('nk_theme', mode); }catch(e){}
  applyTheme(mode);
  openSettingsSub('tema');
  showToast(t('Tema tampilan diperbarui'));
}

function setAccountMsg(msg, ok){
  const el = document.getElementById('accountMsg');
  el.textContent = msg;
  el.style.color = ok ? 'var(--success)' : 'var(--danger)';
}
async function changeAccountEmail(){
  const email = document.getElementById('setEmailBaru').value.trim();
  if(!email){ setAccountMsg(t('Isi email baru terlebih dahulu'), false); return; }
  const { error } = await sb.auth.updateUser({ email });
  if(error){ setAccountMsg(t('Gagal mengganti email:')+' '+error.message, false); return; }
  setAccountMsg(t('Cek email lama & baru untuk konfirmasi perubahan.'), true);
  document.getElementById('setEmailBaru').value='';
}
async function changeAccountPassword(){
  const password = document.getElementById('setPasswordBaru').value;
  if(!password || password.length<6){ setAccountMsg(t('Password baru minimal 6 karakter'), false); return; }
  const { error } = await sb.auth.updateUser({ password });
  if(error){ setAccountMsg(t('Gagal mengganti password:')+' '+error.message, false); return; }
  setAccountMsg(t('Password berhasil diganti.'), true);
  document.getElementById('setPasswordBaru').value='';
}

/* ===================== INIT ===================== */
function renderAll(){
  document.getElementById('inTanggal').value = todayISO();
  renderDraftItems();
  renderHistory();
}

/* ===================== KUNCI AI AGENT (MCP) =====================
   Lihat docs/agent-mcp.md. Pembuatan & pencabutan kunci lewat RPC database
   (agent_create_key / agent_revoke_key) -- yang memeriksa pemilik, langganan
   aktif, dan batas 5 kunci. Kunci asli HANYA dikembalikan sekali saat dibuat. */
async function loadAgentKeys(){
  const box = document.getElementById('agentKeyList');
  if(!box || !shopOwnerId) return;
  const { data, error } = await sb.from('agent_keys')
    .select('id,nama,scope,key_prefix,expires_at,revoked_at,last_used_at')
    .eq('owner_id', shopOwnerId).order('created_at',{ascending:false}).limit(20);
  if(error){ box.innerHTML = `<div class="empty-state">${escapeHTML(t('Gagal memuat kunci. Pastikan SQL di docs/agent-mcp.md sudah dijalankan.'))}</div>`; return; }
  const now = Date.now();
  const rows = (data||[]).filter(k=>!k.revoked_at && new Date(k.expires_at).getTime() > now);
  if(!rows.length){ box.innerHTML = `<div class="empty-state">${escapeHTML(t('Belum ada kunci aktif'))}</div>`; return; }
  box.innerHTML = rows.map(k=>`
    <div class="card" style="box-shadow:none;border:1px solid var(--line);padding:10px 12px;margin-bottom:8px;">
      <div class="item-line"><b>${escapeHTML(k.nama)}</b><span style="font-size:12px;color:var(--ink-soft);">${escapeHTML(k.key_prefix)}…</span></div>
      <div style="font-size:12px;color:var(--ink-soft);margin:4px 0 8px;">${escapeHTML(t('Baca saja'))} · ${escapeHTML(t('berlaku s.d.'))} ${escapeHTML(fmtDate(k.expires_at.slice(0,10)))}${k.last_used_at ? ' · '+escapeHTML(t('terakhir dipakai'))+' '+escapeHTML(fmtDate(k.last_used_at.slice(0,10))) : ''}</div>
      <button class="btn btn-outline btn-sm" data-agent-key-id="${escapeHTML(k.id)}" onclick="revokeAgentKey(this.dataset.agentKeyId)">${escapeHTML(t('Cabut'))}</button>
    </div>`).join('');
}
async function createAgentKey(){
  const input = document.getElementById('agentKeyNama');
  const nama = (input.value||'').trim();
  if(!nama){ showToast(t('Nama kunci wajib diisi')); return; }
  if(nama.length > 60){ showToast(t('Nama kunci maksimal 60 karakter')); return; }
  const { data, error } = await sb.rpc('agent_create_key', { p_nama: nama, p_scope: 'read' });
  if(error || !data || !data[0]){ showToast((error && error.message) ? error.message : t('Gagal membuat kunci')); return; }
  input.value = '';
  document.getElementById('agentKeyNewValue').textContent = data[0].key;
  document.getElementById('agentKeyNewBox').style.display = 'block';
  loadAgentKeys();
}
async function copyAgentKey(){
  const key = document.getElementById('agentKeyNewValue').textContent;
  try{ await navigator.clipboard.writeText(key); showToast(t('Kunci disalin')); }
  catch(e){ showToast(t('Gagal menyalin, salin manual dari kotak')); }
}
async function revokeAgentKey(id){
  if(!confirm(t('Cabut kunci ini? Agent yang memakainya langsung kehilangan akses.'))) return;
  const { error } = await sb.rpc('agent_revoke_key', { p_id: id });
  if(error){ showToast(t('Gagal mencabut kunci')); return; }
  document.getElementById('agentKeyNewBox').style.display = 'none';
  document.getElementById('agentKeyNewValue').textContent = '';
  showToast(t('Kunci dicabut'));
  loadAgentKeys();
}
