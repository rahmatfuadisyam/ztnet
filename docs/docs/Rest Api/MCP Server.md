---
title: MCP Server
sidebar_position: 1
---

# MCP Server

ZTNET menyediakan MCP server melalui endpoint `POST /api/mcp` menggunakan Streamable HTTP. Server ini mengekspos tool read-only dan tool perubahan terkontrol untuk jaringan personal, member, organisasi, dan statistik instance. Hak akses mengikuti API token yang dipakai.

## Autentikasi

Kirim API token ZTNET melalui header `x-ztnet-auth`. Buat token di ZTNET dengan otorisasi Personal API. Untuk tool `get_instance_statistics`, token harus dimiliki administrator. Koneksi MCP harus menggunakan HTTPS saat diakses melalui jaringan.

## Konfigurasi klien

Contoh konfigurasi klien MCP yang mendukung Streamable HTTP:

```json
{
  "mcpServers": {
    "ztnet": {
      "url": "https://ztnet.example.com/api/mcp",
      "headers": {
        "x-ztnet-auth": "<ZTNET_API_TOKEN>"
      }
    }
  }
}
```

Jangan commit atau membagikan token. Simpan melalui mekanisme secret/environment yang disediakan klien MCP.

## Tools yang tersedia

- `create_network`: membuat jaringan personal pada local ZeroTier controller. Parameter `name` opsional; jika tidak diberikan, ZTNET membuat nama otomatis. Fitur personal network dan limit user group tetap diberlakukan. Tool ini tidak membuat jaringan di ZeroTier Central.
- `list_networks`: jaringan personal milik pengguna terautentikasi.
- `get_network`: detail dan jumlah member jaringan personal yang dapat diakses.
- `list_network_members`: daftar member jaringan personal maupun organisasi yang dapat diakses. Untuk jaringan organisasi, pengguna harus memiliki minimal role `READ_ONLY`; akses diverifikasi dari relasi network ke organisasi, bukan dari input klien.
- `list_organizations`: organisasi yang diikuti pengguna.
- `list_organization_networks`: jaringan organisasi; memerlukan peran baca minimum.
- `get_flow_rules`: membaca Flow Rules jaringan personal atau organisasi yang dapat diakses.
- `set_flow_rules`: mengganti Flow Rules jaringan. Tool ini hanya dapat digunakan oleh pemilik jaringan personal atau anggota organisasi yang memenuhi peran konfigurasi jaringan. Rule dikompilasi terlebih dahulu, lalu diterapkan ke controller dan disimpan di ZTNET.
- `authorize_network_member`: mengotorisasi member baru, memberikan nama, dan menetapkan alamat IP opsional. Tool ini memerlukan akses tulis ke jaringan serta memeriksa kuota organisasi.
- `get_network_member`: membaca detail satu member, termasuk status, nama, IP assignment, dan informasi controller.
- `update_network_member`: memperbarui nama, IP assignment, atau pengaturan automatic IP member.
- `deauthorize_network_member`: mencabut otorisasi member dari network.
- `get_network_metadata`, `set_network_metadata`: membaca atau memperbarui nama, deskripsi, privacy, MTU, multicast limit, dan broadcast jaringan. Properti yang tidak dikirim tidak diubah. `private: false` menjadikan jaringan public dan dapat mengotorisasi node yang bergabung secara otomatis; batas member organisasi tetap diberlakukan.
- `get_network_routes`, `set_network_routes`: membaca atau mengganti seluruh managed routes jaringan; perubahan route memerlukan izin konfigurasi jaringan. `set_network_routes` menerima array `routes` dengan `target` (CIDR) dan `via` (IP atau `null` untuk LAN); array kosong menghapus seluruh routes.
- `get_network_dns`, `set_network_dns`: membaca atau mengubah DNS jaringan. Saat menulis, isi `domain` dan `servers` (array IP), atau `clear: true` untuk menghapus DNS.
- `get_network_ip_assignment`, `set_network_ip_assignment`: membaca atau memperbarui mode IPv4/IPv6 auto-assign dan/atau mengganti `ipAssignmentPools` (`ipRangeStart` dan `ipRangeEnd`). Properti yang tidak dikirim tidak diubah.
- `get_member_status_events`: membaca riwayat koneksi member dengan filter `memberId`/`status`, `pageSize` maksimal 100 dan `cursor` dari halaman sebelumnya. Riwayat kosong ketika pencatatan dinonaktifkan.
- `get_member_notes`, `set_member_notes`: membaca atau mengganti catatan member dalam satu jaringan; memerlukan peran USER. Isi `notes` kosong untuk menghapus catatan.
- `get_instance_statistics`: statistik instance; hanya untuk administrator.

Contoh pemanggilan `set_flow_rules`:

```json
{
  "networkId": "8056c2e21c000001",
  "flowRule": "accept tcp dport 22;\naccept tcp dport 443;\ndrop;"
}
```

`flowRule` menggantikan seluruh konfigurasi rule yang ada. Karena perubahan ini berdampak langsung pada trafik jaringan, lakukan `get_flow_rules` terlebih dahulu dan simpan konfigurasi sebelumnya sebelum mengganti rule.

Contoh `authorize_network_member`:

```json
{
  "networkId": "8056c2e21c000001",
  "memberId": "a1b2c3d4e5",
  "name": "Laptop Rahmat",
  "ipAssignments": ["10.147.17.25"]
}
```

`memberId` harus berupa node ID ZeroTier. `name` wajib diberikan dan `ipAssignments` harus berisi alamat IP valid. Tool mengubah controller dan cache ZTNET secara bersamaan.

Server hanya menerima `POST` MCP dan menerapkan rate limit API standar.
