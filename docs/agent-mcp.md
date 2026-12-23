# Akses AI Agent (MCP) — Tahap 2

Agent (Claude, dll.) memakai app lewat server **MCP** di `/.netlify/functions/mcp`
(alamat publik: `https://dokterlaundry.my.id/mcp`, lewat redirect di `netlify.toml`).
PR pertama ini baru berisi alat **baca saja**. Alat catat menyusul di PR berikutnya.

[← Kembali ke README](../README.md)

## Alat yang tersedia

| Alat | Fungsi |
|---|---|
| `cek_tagihan` | Nota berstatus belum lunas (maks 50) + total belum dibayar. Rumus per transaksi `max(total - kas diterima, 0)`, BUKAN selisih agregat. |
| `rekap_harian` | Kas masuk, DP, jumlah nota, dan pengeluaran untuk satu tanggal. |
| `cari_transaksi` | Cari nama pelanggan / kode nota (maks 50 hasil). |

## Model keamanan

- Kunci agent (`dla_...`) dibuat **pemilik toko** di Pengaturan -> Kunci Agent, hanya
  tampil sekali, berlaku **90 hari**, maksimal 5 kunci aktif, bisa dicabut kapan saja.
- Database hanya menyimpan **hash SHA-256** kunci.
- Semua alat lewat fungsi database (RPC `security definer`) yang memeriksa kunci,
  masa berlaku, langganan **aktif** (trial tidak cukup), dan membatasi data ke toko
  pemilik kunci. Netlify Function TIDAK memegang `SERVICE_ROLE_KEY`; cukup
  `SUPABASE_URL` + `SUPABASE_ANON_KEY`.
- Rate-limit: 60 panggilan/menit per kunci (tabel `agent_rate`). Percobaan dengan
  kunci acak tidak punya penghitung (tidak ada kunci untuk dihitung), tapi kunci
  192-bit tidak mungkin ditebak dan tiap percobaan cuma satu lookup hash berindeks.
- Batas: body request maks 10 KB, hasil maks 50 baris, kata kunci maks 60 karakter.

## Env var Netlify

- `SUPABASE_URL` (sudah ada), `SUPABASE_ANON_KEY` (kunci publishable yang sama dengan
  di `js/00-globals.js`).

## SQL — jalankan manual di Supabase SQL Editor

```sql
create extension if not exists pgcrypto with schema extensions;

create table if not exists agent_keys (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references auth.users(id) on delete cascade,
  nama text not null check (char_length(nama) between 1 and 60),
  scope text not null default 'read' check (scope in ('read','write')),
  key_hash text not null unique,
  key_prefix text not null,
  expires_at timestamptz not null,
  revoked_at timestamptz,
  last_used_at timestamptz,
  created_at timestamptz not null default now()
);
alter table agent_keys enable row level security;
-- Pemilik hanya boleh MEMBACA daftar kuncinya (tanpa hash bisa dipakai untuk apa pun).
-- Tidak ada policy insert/update/delete: semuanya lewat RPC di bawah.
create policy "owner baca kunci agent miliknya" on agent_keys
  for select using (owner_id = auth.uid());
revoke all on agent_keys from anon, authenticated;
grant select (id, owner_id, nama, scope, key_prefix, expires_at, revoked_at, last_used_at, created_at)
  on agent_keys to authenticated;  -- kolom key_hash sengaja TIDAK ikut

create table if not exists agent_rate (
  key_id uuid not null references agent_keys(id) on delete cascade,
  menit timestamptz not null,
  jumlah int not null default 0,
  primary key (key_id, menit)
);
alter table agent_rate enable row level security; -- sengaja tanpa policy

-- Pemeriksa kunci + rate-limit. TIDAK bisa dipanggil langsung dari luar.
create or replace function agent_auth(p_key text, p_need_write boolean default false)
returns agent_keys language plpgsql security definer set search_path = public, extensions as $$
declare k agent_keys; n int;
begin
  if p_key is null or char_length(p_key) > 100 then
    raise exception 'kunci tidak valid' using errcode = '28000';
  end if;
  select * into k from agent_keys
   where key_hash = encode(digest(p_key, 'sha256'), 'hex')
     and revoked_at is null and expires_at > now();
  if not found then
    raise exception 'kunci tidak valid atau kedaluwarsa' using errcode = '28000';
  end if;
  if p_need_write and k.scope <> 'write' then
    raise exception 'kunci ini hanya boleh membaca' using errcode = '42501';
  end if;
  if not exists (select 1 from app_subscriptions s
                  where s.owner_id = k.owner_id and s.status = 'aktif'
                    and (s.paid_until is null or s.paid_until >= now())) then
    raise exception 'langganan tidak aktif' using errcode = '42501';
  end if;
  delete from agent_rate where key_id = k.id and menit < now() - interval '1 hour';
  insert into agent_rate (key_id, menit, jumlah)
  values (k.id, date_trunc('minute', now()), 1)
  on conflict (key_id, menit) do update set jumlah = agent_rate.jumlah + 1
  returning jumlah into n;
  if n > 60 then
    raise exception 'terlalu banyak permintaan, coba lagi sebentar' using errcode = '54000';
  end if;
  update agent_keys set last_used_at = now()
   where id = k.id and (last_used_at is null or last_used_at < now() - interval '1 minute');
  return k;
end $$;
revoke all on function agent_auth(text, boolean) from public, anon, authenticated;

-- Buat kunci (dipanggil dari app oleh PEMILIK yang login). Kunci asli hanya dikembalikan di sini.
create or replace function agent_create_key(p_nama text, p_scope text default 'read')
returns table (id uuid, key text, expires_at timestamptz)
language plpgsql security definer set search_path = public, extensions as $$
declare v_key text; v_id uuid; v_exp timestamptz := now() + interval '90 days';
begin
  if auth.uid() is null then raise exception 'harus login' using errcode = '28000'; end if;
  if p_scope <> 'read' then raise exception 'izin selain baca belum tersedia' using errcode = '42501'; end if;
  if p_nama is null or char_length(trim(p_nama)) not between 1 and 60 then
    raise exception 'nama kunci 1-60 karakter' using errcode = '22023';
  end if;
  if not exists (select 1 from app_subscriptions s
                  where s.owner_id = auth.uid() and s.status = 'aktif'
                    and (s.paid_until is null or s.paid_until >= now())) then
    raise exception 'hanya untuk langganan aktif milik pemilik toko' using errcode = '42501';
  end if;
  if (select count(*) from agent_keys k
       where k.owner_id = auth.uid() and k.revoked_at is null and k.expires_at > now()) >= 5 then
    raise exception 'maksimal 5 kunci aktif, cabut yang lama dulu' using errcode = '54000';
  end if;
  v_key := 'dla_' || encode(gen_random_bytes(24), 'hex');
  insert into agent_keys (owner_id, nama, scope, key_hash, key_prefix, expires_at)
  values (auth.uid(), trim(p_nama), p_scope, encode(digest(v_key, 'sha256'), 'hex'), left(v_key, 8), v_exp)
  returning agent_keys.id into v_id;
  return query select v_id, v_key, v_exp;
end $$;
revoke all on function agent_create_key(text, text) from public, anon;
grant execute on function agent_create_key(text, text) to authenticated;

create or replace function agent_revoke_key(p_id uuid) returns void
language sql security definer set search_path = public as $$
  update agent_keys set revoked_at = now()
   where id = p_id and owner_id = auth.uid() and revoked_at is null;
$$;
revoke all on function agent_revoke_key(uuid) from public, anon;
grant execute on function agent_revoke_key(uuid) to authenticated;

-- ===== Alat baca (boleh dipanggil anon: yang divalidasi adalah kuncinya) =====
create or replace function agent_cek_tagihan(p_key text) returns json
language plpgsql security definer set search_path = public, extensions as $$
declare k agent_keys; r json;
begin
  k := agent_auth(p_key);
  select json_build_object(
    'jumlah_nota', (select count(*) from transactions where user_id = k.owner_id and status = 'belum'),
    'total_belum_dibayar', (select coalesce(sum(greatest(total - dp, 0)), 0)
                              from transactions where user_id = k.owner_id and status = 'belum'),
    'daftar', coalesce((select json_agg(x) from (
        select kode, nama, tanggal, total, dp, greatest(total - dp, 0) as sisa
          from transactions where user_id = k.owner_id and status = 'belum'
         order by tanggal asc, kode asc limit 50) x), '[]'::json),
    'catatan', 'daftar dibatasi 50 nota tertua; total mencakup semua nota belum lunas')
  into r;
  return r;
end $$;

create or replace function agent_rekap_harian(p_key text, p_tanggal date default current_date) returns json
language plpgsql security definer set search_path = public, extensions as $$
declare k agent_keys; r json;
begin
  k := agent_auth(p_key);
  select json_build_object(
    'tanggal', p_tanggal,
    'jumlah_nota_baru', (select count(*) from transactions where user_id = k.owner_id and tanggal = p_tanggal),
    'kas_masuk_lunas', (select coalesce(sum(greatest(dp, total)), 0) from transactions
                         where user_id = k.owner_id and status = 'lunas' and lunas_at = p_tanggal),
    'dp_nota_belum_lunas', (select coalesce(sum(dp), 0) from transactions
                             where user_id = k.owner_id and status = 'belum' and tanggal = p_tanggal),
    'pengeluaran', (select coalesce(sum(jumlah), 0) from expenses
                     where user_id = k.owner_id and tanggal = p_tanggal))
  into r;
  return r;
end $$;

create or replace function agent_cari_transaksi(p_key text, p_q text, p_limit int default 20) returns json
language plpgsql security definer set search_path = public, extensions as $$
declare k agent_keys; q text; r json;
begin
  k := agent_auth(p_key);
  q := left(trim(coalesce(p_q, '')), 60);
  if q = '' then raise exception 'kata kunci wajib diisi' using errcode = '22023'; end if;
  q := replace(replace(replace(q, '\', '\\'), '%', '\%'), '_', '\_');
  select coalesce(json_agg(x), '[]'::json) into r from (
    select kode, nama, hp, tanggal, total, dp, status
      from transactions
     where user_id = k.owner_id and (nama ilike '%' || q || '%' or kode ilike '%' || q || '%')
     order by tanggal desc, kode desc
     limit greatest(1, least(coalesce(p_limit, 20), 50))) x;
  return r;
end $$;

revoke all on function agent_cek_tagihan(text) from public;
revoke all on function agent_rekap_harian(text, date) from public;
revoke all on function agent_cari_transaksi(text, text, int) from public;
grant execute on function agent_cek_tagihan(text) to anon, authenticated;
grant execute on function agent_rekap_harian(text, date) to anon, authenticated;
grant execute on function agent_cari_transaksi(text, text, int) to anon, authenticated;
```

Catatan: nama kolom `kode`, `hp`, `lunas_at`, `user_id`, `jumlah` mengikuti kode app
(`js/12-transaksi.js`, `js/14-pengeluaran.js`). Kalau ada error kolom saat menjalankan
SQL, kirim pesan errornya.
