const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawn, exec, execSync } = require('child_process');

const PORT = process.env.PORT || 3000;
const BASE_DIR = __dirname;
const PROJECTS_ROOT = '/home/server';
const DATA_DIR = path.join(BASE_DIR, 'data');
const LOGS_DIR = path.join(BASE_DIR, 'logs');
const PUBLIC_DIR = path.join(BASE_DIR, 'public');
const DB_FILE = path.join(DATA_DIR, 'projects.json');
const SETTINGS_FILE = path.join(DATA_DIR, 'settings.json');

[PROJECTS_ROOT, DATA_DIR, LOGS_DIR, PUBLIC_DIR].forEach(dir => {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
});

if (!fs.existsSync(DB_FILE)) {
  fs.writeFileSync(DB_FILE, JSON.stringify([], null, 2));
}

const DEFAULT_SETTINGS = {
  auth: {
    username: 'admin',
    passwordHash: crypto.createHash('sha256').update('admin').digest('hex')
  },
  tunnel: {
    domain: '',
    token: ''
  },
  thermal: {
    autoMode: true,
    onTemp: 55,
    offTemp: 45,
    chip: 0,
    pin: 6,
    manualState: 0
  }
};

function hashPassword(pw) {
  return crypto.createHash('sha256').update(String(pw)).digest('hex');
}

function loadSettings() {
  try {
    const raw = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'));
    return {
      auth: { ...DEFAULT_SETTINGS.auth, ...(raw.auth || {}) },
      tunnel: { ...DEFAULT_SETTINGS.tunnel, ...(raw.tunnel || {}) },
      thermal: { ...DEFAULT_SETTINGS.thermal, ...(raw.thermal || {}) }
    };
  } catch {
    return JSON.parse(JSON.stringify(DEFAULT_SETTINGS));
  }
}

function saveSettings(s) {
  fs.writeFileSync(SETTINGS_FILE, JSON.stringify(s, null, 2));
}

if (!fs.existsSync(SETTINGS_FILE)) {
  saveSettings(DEFAULT_SETTINGS);
}

const sessions = new Set();

function parseCookies(req) {
  const list = {};
  const rc = req.headers.cookie;
  if (!rc) return list;
  rc.split(';').forEach(cookie => {
    const parts = cookie.split('=');
    const key = parts.shift().trim();
    list[key] = decodeURIComponent(parts.join('='));
  });
  return list;
}

function isAuthenticated(req) {
  const cookies = parseCookies(req);
  if (cookies.hs_session && sessions.has(cookies.hs_session)) return true;
  const authHeader = req.headers.authorization || '';
  if (authHeader.startsWith('Bearer ')) {
    const tok = authHeader.slice(7).trim();
    if (sessions.has(tok)) return true;
  }
  return false;
}

const runningProcs = new Map();
const sseClients = new Map();
const MAX_LOG_BYTES = 512 * 1024;

let currentGpioState = 0;

function getCpuTemp() {
  try {
    const raw = fs.readFileSync('/sys/class/thermal/thermal_zone0/temp', 'utf8').trim();
    return parseFloat((parseInt(raw, 10) / 1000).toFixed(1));
  } catch {
    return null;
  }
}

function applyGpioState(state, chip = 0, pin = 6) {
  const val = state ? 1 : 0;
  currentGpioState = val;
  exec(`gpioset ${chip} ${pin}=${val}`, () => {});
}

setInterval(() => {
  const settings = loadSettings();
  const th = settings.thermal;
  if (!th.autoMode) return;
  const temp = getCpuTemp();
  if (temp === null) return;

  if (temp >= th.onTemp && currentGpioState !== 1) {
    applyGpioState(1, th.chip, th.pin);
  } else if (temp <= th.offTemp && currentGpioState !== 0) {
    applyGpioState(0, th.chip, th.pin);
  }
}, 2000);

function loadProjects() {
  try {
    return JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
  } catch {
    return [];
  }
}

function saveProjects(list) {
  fs.writeFileSync(DB_FILE, JSON.stringify(list, null, 2));
}

function getLogFile(id) {
  return path.join(LOGS_DIR, `${id}.log`);
}

function appendLog(id, text) {
  const file = getLogFile(id);
  const ts = new Date().toLocaleTimeString('id-ID', { hour12: false });
  const line = `[${ts}] ${text.replace(/\r/g, '')}`;
  const data = line.endsWith('\n') ? line : line + '\n';

  try {
    if (fs.existsSync(file) && fs.statSync(file).size > MAX_LOG_BYTES) {
      const content = fs.readFileSync(file, 'utf8');
      const trimmed = content.slice(-Math.floor(MAX_LOG_BYTES / 2));
      fs.writeFileSync(file, trimmed);
    }
    fs.appendFileSync(file, data);
  } catch {}

  const clients = sseClients.get(id);
  if (clients) {
    const payload = `data: ${JSON.stringify({ line: data })}\n\n`;
    for (const res of clients) {
      try { res.write(payload); } catch {}
    }
  }
}

function readRecentLogs(id, maxLines = 400) {
  const file = getLogFile(id);
  if (!fs.existsSync(file)) return '';
  const content = fs.readFileSync(file, 'utf8');
  return content.split('\n').slice(-maxLines).join('\n');
}

function detectRuntime(projectDir) {
  if (fs.existsSync(path.join(projectDir, 'package.json'))) return { runtime: 'nodejs', cmd: 'node index.js' };
  if (fs.existsSync(path.join(projectDir, 'requirements.txt')) || fs.existsSync(path.join(projectDir, 'main.py'))) return { runtime: 'python', cmd: 'python3 main.py' };
  if (fs.existsSync(path.join(projectDir, 'composer.json')) || fs.existsSync(path.join(projectDir, 'index.php'))) return { runtime: 'php', cmd: 'php -S 0.0.0.0:8080' };
  if (fs.existsSync(path.join(projectDir, 'index.html'))) return { runtime: 'html', cmd: 'python3 -m http.server 8080' };
  return { runtime: 'custom', cmd: 'bash start.sh' };
}

function startProject(id) {
  const list = loadProjects();
  const proj = list.find(p => p.id === id);
  if (!proj) return { ok: false, error: 'Project tidak ditemukan' };
  if (runningProcs.has(id)) return { ok: true, message: 'Sudah berjalan' };

  const cwd = path.join(PROJECTS_ROOT, proj.folder);
  if (!fs.existsSync(cwd)) fs.mkdirSync(cwd, { recursive: true });

  appendLog(id, `>>> [SYSTEM] Menjalankan: ${proj.cmd}`);
  const child = spawn('bash', ['-lc', proj.cmd], {
    cwd,
    env: { ...process.env, FORCE_COLOR: '0', TERM: 'xterm' },
    stdio: ['pipe', 'pipe', 'pipe']
  });

  runningProcs.set(id, child);
  proj.autostart = true;
  proj.status = 'online';
  proj.pid = child.pid;
  saveProjects(list);

  child.stdout.on('data', d => appendLog(id, d.toString()));
  child.stderr.on('data', d => appendLog(id, `[ERR] ${d.toString()}`));

  child.on('close', code => {
    runningProcs.delete(id);
    const updated = loadProjects();
    const p = updated.find(x => x.id === id);
    if (p) {
      p.status = 'stopped';
      p.pid = null;
      saveProjects(updated);
    }
    appendLog(id, `>>> [SYSTEM] Proses berhenti (exit code: ${code})`);
  });

  return { ok: true, pid: child.pid };
}

function stopProject(id) {
  const list = loadProjects();
  const proj = list.find(p => p.id === id);
  if (proj) {
    proj.autostart = false;
    proj.status = 'stopped';
    proj.pid = null;
    saveProjects(list);
  }
  const child = runningProcs.get(id);
  if (child) {
    appendLog(id, '>>> [SYSTEM] Menghentikan proses...');
    try { child.kill('SIGTERM'); } catch {}
    setTimeout(() => {
      if (runningProcs.has(id)) {
        try { child.kill('SIGKILL'); } catch {}
      }
    }, 3000);
  }
  return { ok: true };
}

function getSystemStats() {
  const totalMem = os.totalmem();
  const freeMem = os.freemem();
  const usedMem = totalMem - freeMem;
  const tempVal = getCpuTemp();
  const temp = tempVal !== null ? tempVal.toFixed(1) : 'N/A';

  let disk = { total: '-', used: '-', percent: '0%' };
  try {
    const out = execSync("df -h / | awk 'NR==2 {print $2,$3,$5}'").toString().trim().split(/\s+/);
    if (out.length === 3) disk = { total: out[0], used: out[1], percent: out[2] };
  } catch {}

  let localIp = '127.0.0.1';
  const nets = os.networkInterfaces();
  for (const name of Object.keys(nets)) {
    for (const net of nets[name]) {
      if (net.family === 'IPv4' && !net.internal) { localIp = net.address; break; }
    }
  }

  const getVer = cmd => {
    try { return execSync(cmd, { timeout: 1500 }).toString().trim().split('\n')[0]; }
    catch { return 'Tidak terinstal'; }
  };

  return {
    os: `${os.type()} ${os.release()} (${os.arch()})`,
    uptime: os.uptime(),
    load: os.loadavg().map(v => v.toFixed(2)).join(' / '),
    cpuCount: os.cpus().length,
    ram: {
      totalMB: Math.round(totalMem / 1048576),
      usedMB: Math.round(usedMem / 1048576),
      percent: Math.round((usedMem / totalMem) * 100)
    },
    temp,
    gpioState: currentGpioState,
    disk,
    localIp,
    runtimes: {
      node: process.version,
      python: getVer('python3 --version'),
      php: getVer('php -v | head -n 1')
    }
  };
}

function getTunnelStatus() {
  const settings = loadSettings();
  let installed = false;
  let active = false;
  let version = '';
  let logs = '';

  try {
    version = execSync('cloudflared --version', { timeout: 2000 }).toString().trim().split('\n')[0];
    installed = true;
  } catch {}

  if (installed) {
    try {
      const st = execSync('systemctl is-active cloudflared', { timeout: 1500 }).toString().trim();
      active = st === 'active';
    } catch {}
    try {
      logs = execSync('journalctl -u cloudflared -n 15 --no-pager', { timeout: 2000 }).toString();
    } catch {}
  }

  return {
    installed,
    active,
    version,
    domain: settings.tunnel.domain || '',
    hasToken: Boolean(settings.tunnel.token),
    logs
  };
}

function safeResolve(base, rel = '') {
  const resolved = path.resolve(base, '.' + path.sep + rel.replace(/^\/+/, ''));
  if (!resolved.startsWith(path.resolve(base))) throw new Error('Akses ditolak');
  return resolved;
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', c => {
      body += c;
      if (body.length > 50 * 1024 * 1024) reject(new Error('Body terlalu besar'));
    });
    req.on('end', () => {
      try { resolve(body ? JSON.parse(body) : {}); } catch (e) { reject(e); }
    });
  });
}

function sendJson(res, status, data, extraHeaders = {}) {
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': '*',
    ...extraHeaders
  });
  res.end(JSON.stringify(data));
}

function serveHtml(res, fileName) {
  const filePath = path.join(PUBLIC_DIR, fileName);
  if (!fs.existsSync(filePath)) return sendJson(res, 404, { error: 'Not Found' });
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  return fs.createReadStream(filePath).pipe(res);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const pathname = url.pathname;

  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET,POST,PUT,DELETE,OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization'
    });
    return res.end();
  }

  try {
    // Public Auth Endpoints
    if (pathname === '/api/auth/status' && req.method === 'GET') {
      const settings = loadSettings();
      return sendJson(res, 200, {
        authenticated: isAuthenticated(req),
        username: isAuthenticated(req) ? settings.auth.username : null
      });
    }

    if (pathname === '/api/auth/login' && req.method === 'POST') {
      const { username, password } = await readJsonBody(req);
      const settings = loadSettings();
      if (username === settings.auth.username && hashPassword(password) === settings.auth.passwordHash) {
        const token = crypto.randomBytes(24).toString('hex');
        sessions.add(token);
        return sendJson(
          res,
          200,
          { ok: true, username: settings.auth.username },
          { 'Set-Cookie': `hs_session=${token}; HttpOnly; Path=/; SameSite=Lax; Max-Age=604800` }
        );
      }
      return sendJson(res, 401, { ok: false, error: 'Username atau password salah' });
    }

    if (pathname === '/api/auth/logout' && req.method === 'POST') {
      const cookies = parseCookies(req);
      if (cookies.hs_session) sessions.delete(cookies.hs_session);
      return sendJson(
        res,
        200,
        { ok: true },
        { 'Set-Cookie': 'hs_session=; HttpOnly; Path=/; Max-Age=0' }
      );
    }

    // Proteksi seluruh endpoint /api/* selain /api/auth/*
    if (pathname.startsWith('/api/')) {
      if (!isAuthenticated(req)) {
        return sendJson(res, 401, { ok: false, error: 'Unauthorized. Silakan login terlebih dahulu.' });
      }
    }

    if (pathname === '/api/auth/change' && req.method === 'POST') {
      const { currentPassword, newUsername, newPassword } = await readJsonBody(req);
      const settings = loadSettings();
      if (hashPassword(currentPassword) !== settings.auth.passwordHash) {
        return sendJson(res, 400, { ok: false, error: 'Password saat ini salah' });
      }
      if (newUsername && newUsername.trim()) settings.auth.username = newUsername.trim();
      if (newPassword && newPassword.trim()) settings.auth.passwordHash = hashPassword(newPassword.trim());
      saveSettings(settings);
      return sendJson(res, 200, { ok: true, username: settings.auth.username, message: 'Akun admin berhasil diperbarui' });
    }

    if (pathname === '/api/stats' && req.method === 'GET') {
      return sendJson(res, 200, getSystemStats());
    }

    if (pathname === '/api/system/clear-cache' && req.method === 'POST') {
      exec('sync && echo 3 > /proc/sys/vm/drop_caches');
      return sendJson(res, 200, { ok: true, message: 'Cache RAM dibersihkan' });
    }

    if (pathname === '/api/thermal' && req.method === 'GET') {
      const settings = loadSettings();
      return sendJson(res, 200, {
        ...settings.thermal,
        currentTemp: getCpuTemp(),
        gpioState: currentGpioState
      });
    }

    if (pathname === '/api/thermal' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const settings = loadSettings();
      const th = settings.thermal;

      if (typeof body.autoMode === 'boolean') th.autoMode = body.autoMode;
      if (body.onTemp !== undefined) th.onTemp = Number(body.onTemp);
      if (body.offTemp !== undefined) th.offTemp = Number(body.offTemp);
      if (body.chip !== undefined) th.chip = Number(body.chip);
      if (body.pin !== undefined) th.pin = Number(body.pin);
      if (body.manualState !== undefined) {
        th.manualState = body.manualState ? 1 : 0;
        if (!th.autoMode) {
          applyGpioState(th.manualState, th.chip, th.pin);
        }
      }

      saveSettings(settings);
      return sendJson(res, 200, {
        ok: true,
        ...th,
        currentTemp: getCpuTemp(),
        gpioState: currentGpioState
      });
    }

    if (pathname === '/api/tunnel/status' && req.method === 'GET') {
      return sendJson(res, 200, getTunnelStatus());
    }

    if (pathname === '/api/tunnel/install' && req.method === 'POST') {
      const arch = os.arch() === 'arm64' ? 'arm64' : os.arch() === 'arm' ? 'arm' : 'amd64';
      const urlBin = `https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-${arch}`;
      const cmd = `curl -fsSL ${urlBin} -o /usr/local/bin/cloudflared && chmod +x /usr/local/bin/cloudflared`;
      exec(cmd, (err, stdout, stderr) => {
        if (err) return sendJson(res, 500, { ok: false, error: stderr || err.message });
        return sendJson(res, 200, { ok: true, message: 'cloudflared berhasil diinstal', arch });
      });
      return;
    }

    if (pathname === '/api/tunnel/start' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const settings = loadSettings();
      if (body.domain !== undefined) settings.tunnel.domain = body.domain.trim();
      if (body.token && body.token.trim()) settings.tunnel.token = body.token.trim();
      saveSettings(settings);

      const token = settings.tunnel.token;
      if (!token) return sendJson(res, 400, { ok: false, error: 'Token Cloudflare Tunnel wajib diisi' });

      const cmd = `cloudflared service uninstall 2>/dev/null || true; cloudflared service install "${token}" && systemctl enable --now cloudflared && systemctl restart cloudflared`;
      exec(cmd, (err, stdout, stderr) => {
        if (err) return sendJson(res, 500, { ok: false, error: stderr || err.message });
        return sendJson(res, 200, { ok: true, message: 'Tunnel aktif & auto-start' });
      });
      return;
    }

    if (pathname === '/api/tunnel/stop' && req.method === 'POST') {
      exec('systemctl stop cloudflared', (err) => {
        if (err) return sendJson(res, 500, { ok: false, error: err.message });
        return sendJson(res, 200, { ok: true, message: 'Tunnel dihentikan' });
      });
      return;
    }

    if (pathname === '/api/projects' && req.method === 'GET') {
      const list = loadProjects().map(p => ({
        ...p,
        status: runningProcs.has(p.id) ? 'online' : 'stopped'
      }));
      return sendJson(res, 200, list);
    }

    if (pathname === '/api/projects' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const id = 'p_' + Date.now();
      const folder = (body.folder || body.name || id).replace(/[^a-zA-Z0-9_-]/g, '_');
      const fullPath = path.join(PROJECTS_ROOT, folder);
      if (!fs.existsSync(fullPath)) fs.mkdirSync(fullPath, { recursive: true });
      const detected = detectRuntime(fullPath);
      const list = loadProjects();
      const proj = {
        id,
        name: body.name || folder,
        folder,
        runtime: body.runtime || detected.runtime,
        cmd: body.cmd || detected.cmd,
        status: 'stopped',
        autostart: false
      };
      list.push(proj);
      saveProjects(list);
      return sendJson(res, 201, proj);
    }

    const projDel = pathname.match(/^\/api\/projects\/([^/]+)$/);
    if (projDel && req.method === 'DELETE') {
      const id = projDel[1];
      stopProject(id);
      const list = loadProjects().filter(p => p.id !== id);
      saveProjects(list);
      return sendJson(res, 200, { ok: true });
    }

    const projAction = pathname.match(/^\/api\/projects\/([^/]+)\/(start|stop|restart|input|logs|stream|install)$/);
    if (projAction) {
      const [, id, action] = projAction;

      if (action === 'start' && req.method === 'POST') return sendJson(res, 200, startProject(id));
      if (action === 'stop' && req.method === 'POST') return sendJson(res, 200, stopProject(id));
      if (action === 'restart' && req.method === 'POST') {
        stopProject(id);
        setTimeout(() => startProject(id), 1200);
        return sendJson(res, 200, { ok: true });
      }
      if (action === 'input' && req.method === 'POST') {
        const { command } = await readJsonBody(req);
        const child = runningProcs.get(id);
        if (child && child.stdin.writable) {
          child.stdin.write(command + '\n');
          appendLog(id, `> ${command}`);
          return sendJson(res, 200, { ok: true });
        }
        const list = loadProjects();
        const proj = list.find(p => p.id === id);
        if (!proj) return sendJson(res, 404, { error: 'Project tidak ditemukan' });
        const cwd = path.join(PROJECTS_ROOT, proj.folder);
        appendLog(id, `$ ${command}`);
        const shellProc = spawn('bash', ['-lc', command], { cwd });
        shellProc.stdout.on('data', d => appendLog(id, d.toString()));
        shellProc.stderr.on('data', d => appendLog(id, `[ERR] ${d.toString()}`));
        shellProc.on('close', c => appendLog(id, `[EXIT ${c}]`));
        return sendJson(res, 200, { ok: true });
      }
      if (action === 'logs' && req.method === 'GET') {
        return sendJson(res, 200, { logs: readRecentLogs(id, 400) });
      }
      if (action === 'stream' && req.method === 'GET') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          'Connection': 'keep-alive',
          'Access-Control-Allow-Origin': '*'
        });
        res.write(`data: ${JSON.stringify({ init: readRecentLogs(id, 400) })}\n\n`);
        if (!sseClients.has(id)) sseClients.set(id, new Set());
        sseClients.get(id).add(res);
        req.on('close', () => sseClients.get(id)?.delete(res));
        return;
      }
      if (action === 'install' && req.method === 'POST') {
        const list = loadProjects();
        const proj = list.find(p => p.id === id);
        if (!proj) return sendJson(res, 404, { error: 'Project tidak ditemukan' });
        const cwd = path.join(PROJECTS_ROOT, proj.folder);
        const installCmd = proj.runtime === 'python'
          ? 'pip3 install -r requirements.txt'
          : proj.runtime === 'php'
            ? 'composer install'
            : 'npm install';
        appendLog(id, `>>> [INSTALL] ${installCmd}`);
        const p = spawn('bash', ['-lc', installCmd], { cwd });
        p.stdout.on('data', d => appendLog(id, d.toString()));
        p.stderr.on('data', d => appendLog(id, `[ERR] ${d.toString()}`));
        p.on('close', c => appendLog(id, `>>> [INSTALL SELESAI] code: ${c}`));
        return sendJson(res, 200, { ok: true });
      }
    }

    if (pathname === '/api/files/list' && req.method === 'GET') {
      const target = safeResolve(PROJECTS_ROOT, url.searchParams.get('path') || '');
      if (!fs.existsSync(target)) return sendJson(res, 200, []);
      const items = fs.readdirSync(target, { withFileTypes: true }).map(d => {
        const fp = path.join(target, d.name);
        const st = fs.statSync(fp);
        return { name: d.name, isDir: d.isDirectory(), size: st.size, mtime: st.mtime };
      });
      return sendJson(res, 200, items);
    }

    if (pathname === '/api/files/read' && req.method === 'GET') {
      const target = safeResolve(PROJECTS_ROOT, url.searchParams.get('path') || '');
      return sendJson(res, 200, { content: fs.readFileSync(target, 'utf8') });
    }

    if (pathname === '/api/files/save' && req.method === 'POST') {
      const { path: rel, content } = await readJsonBody(req);
      fs.writeFileSync(safeResolve(PROJECTS_ROOT, rel), content, 'utf8');
      return sendJson(res, 200, { ok: true });
    }

    if (pathname === '/api/files/mkdir' && req.method === 'POST') {
      const { path: rel } = await readJsonBody(req);
      fs.mkdirSync(safeResolve(PROJECTS_ROOT, rel), { recursive: true });
      return sendJson(res, 200, { ok: true });
    }

    if (pathname === '/api/files/rename' && req.method === 'POST') {
      const { oldPath, newPath } = await readJsonBody(req);
      fs.renameSync(safeResolve(PROJECTS_ROOT, oldPath), safeResolve(PROJECTS_ROOT, newPath));
      return sendJson(res, 200, { ok: true });
    }

    if (pathname === '/api/files/delete' && req.method === 'POST') {
      const { path: rel } = await readJsonBody(req);
      fs.rmSync(safeResolve(PROJECTS_ROOT, rel), { recursive: true, force: true });
      return sendJson(res, 200, { ok: true });
    }

    if (pathname === '/api/files/unzip' && req.method === 'POST') {
      const { path: rel } = await readJsonBody(req);
      const zipPath = safeResolve(PROJECTS_ROOT, rel);
      const destDir = path.dirname(zipPath);
      exec(`unzip -o "${zipPath}" -d "${destDir}"`, (err, stdout, stderr) => {
        if (err) return sendJson(res, 500, { error: stderr || err.message });
        return sendJson(res, 200, { ok: true, output: stdout });
      });
      return;
    }

    if (pathname === '/api/files/download' && req.method === 'GET') {
      const target = safeResolve(PROJECTS_ROOT, url.searchParams.get('path') || '');
      res.writeHead(200, {
        'Content-Disposition': `attachment; filename="${path.basename(target)}"`,
        'Content-Type': 'application/octet-stream'
      });
      return fs.createReadStream(target).pipe(res);
    }

    // Separate page routing: /login.html & / (index.html)
    if (pathname === '/login' || pathname === '/login.html') {
      if (isAuthenticated(req)) {
        res.writeHead(302, { Location: '/' });
        return res.end();
      }
      return serveHtml(res, 'login.html');
    }

    if (pathname === '/' || pathname === '/index.html') {
      if (!isAuthenticated(req)) {
        res.writeHead(302, { Location: '/login.html' });
        return res.end();
      }
      return serveHtml(res, 'index.html');
    }

    let filePath = path.join(PUBLIC_DIR, pathname);
    if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
      const ext = path.extname(filePath);
      const mime = { '.html': 'text/html; charset=utf-8', '.js': 'application/javascript', '.css': 'text/css' }[ext] || 'application/octet-stream';
      res.writeHead(200, { 'Content-Type': mime });
      return fs.createReadStream(filePath).pipe(res);
    }

    sendJson(res, 404, { error: 'Not Found' });
  } catch (err) {
    sendJson(res, 500, { error: err.message });
  }
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Home Server — Dalang Store berjalan di http://0.0.0.0:${PORT}`);
  const settings = loadSettings();
  if (!settings.thermal.autoMode) {
    applyGpioState(settings.thermal.manualState, settings.thermal.chip, settings.thermal.pin);
  }
  const projects = loadProjects();
  projects.forEach(p => {
    if (p.autostart) {
      console.log(`Auto-starting project: ${p.name}`);
      startProject(p.id);
    }
  });
});
