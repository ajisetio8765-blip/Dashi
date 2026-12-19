# Home Server — Dalang Store v4 (STB Armbian)

Perubahan di v4:
- **Halaman Login terpisah** di `public/login.html` (akses `/login` atau `/login.html`).
- Akses `/` tanpa login otomatis **redirect ke `/login.html`**.
- Login default: `admin` / `admin` (disimpan sebagai hash SHA-256 di `data/settings.json`).

## Cara Install
```bash
apt update && apt install -y unzip nodejs gpiod curl
unzip -o homeserver-dalangstore-v4.zip -d /root/homeserver
cd /root/homeserver
chmod +x install.sh
./install.sh
```
