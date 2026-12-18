/**
 * 工作目录保留兼容的 JSON 与 .bak。独立目录保存另一份数据和提交清单。
 * 清单记载最近成功提交的 SHA-256，避免把重启后的旧版本或合法空数组误当成最新数据。
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const DATA_DIR = path.resolve(process.env.KEY_BORROW_DATA_DIR || path.join(__dirname, '..', 'data'));
const defaultMirror = process.env.KEY_BORROW_DATA_DIR
  ? DATA_DIR + '-recovery'
  : path.join(process.env.LOCALAPPDATA || os.homedir(), 'KeyBorrowRegister', 'recovery');
const MIRROR_DIR = path.resolve(process.env.KEY_BORROW_RECOVERY_DIR || defaultMirror);
const QUARANTINE_DIR = path.join(DATA_DIR, 'quarantine');
const LOCK_FILE = path.join(DATA_DIR, '.lock');
const MIRROR_LOCK = path.join(MIRROR_DIR, '.lock');
const NAMES = ['users.json', 'borrows.json', 'inventory.json'];
const [USERS_FILE, BORROWS_FILE, INVENTORY_FILE] = NAMES.map(n => path.join(DATA_DIR, n));
const MANIFEST = 'store-state.json';
let state = null;
let lastReadError = null;
const recoveries = new Map();
let writeWarning = null;
let locked = false;

class DataError extends Error {
  constructor(file, message) {
    super(message);
    this.name = 'DataError';
    this.code = 'DATA_UNREADABLE';
    this.file = file;
  }
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function digest(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

function readText(file) {
  try { return fs.readFileSync(file, 'utf8'); }
  catch (e) {
    if (e.code === 'ENOENT') return null;
    throw new DataError(file, '无法读取 ' + file + ' (' + e.code + ')');
  }
}

function writeDurableAtomic(file, text) {
  const tmp = file + '.tmp';
  const fd = fs.openSync(tmp, 'w', 0o600);
  try {
    fs.writeFileSync(fd, text, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  for (let i = 0; ; i++) {
    try { fs.renameSync(tmp, file); return; }
    catch (e) {
      if (i >= 3 || !['EPERM', 'EBUSY'].includes(e.code)) throw e;
      sleepSync(50);
    }
  }
}

function quarantine(file) {
  ensureDir(QUARANTINE_DIR);
  const target = path.join(QUARANTINE_DIR, path.basename(file) + '.' + Date.now() + '-' +
    crypto.randomBytes(4).toString('hex') + '.corrupt');
  fs.copyFileSync(file, target, fs.constants.COPYFILE_EXCL);
  console.warn('[store] 原始文件已保留', target);
}

function parseArray(raw) {
  try {
    const value = JSON.parse(raw);
    return Array.isArray(value) ? value : null;
  } catch { return null; }
}

function readState(dir) {
  const raw = readText(path.join(dir, MANIFEST));
  if (raw === null) return null;
  try {
    const s = JSON.parse(raw);
    if (s.version === 1 && /^[a-f0-9]{32}$/.test(s.id) &&
        Number.isSafeInteger(s.revision) && s.revision > 0 &&
        NAMES.every(n => /^[a-f0-9]{64}$/.test(s.hashes[n]))) return s;
  } catch { /* 由另一份清单恢复 */ }
  return false;
}

function assertLocked() {
  if (!locked || [LOCK_FILE, MIRROR_LOCK].some(file => readLockFile(file)?.pid !== process.pid)) {
    throw new DataError(DATA_DIR, '数据目录锁已丢失，请停止服务并重新启动。');
  }
}

// 恢复和首次升级都必须在两把锁内完成。会话密钥、日志等由服务在此步骤之后创建。
function initialize() {
  assertLocked();
  const local = readState(DATA_DIR);
  const mirror = readState(MIRROR_DIR);
  if (local && mirror && (local.id !== mirror.id ||
      (local.revision === mirror.revision && NAMES.some(n => local.hashes[n] !== mirror.hashes[n])))) {
    throw new DataError(DATA_DIR, '两处数据清单冲突，已停止启动。请核对目录或指定独立的 KEY_BORROW_RECOVERY_DIR。');
  }
  if (local || mirror) {
    const latest = !mirror || (local && local.revision >= mirror.revision) ? local : mirror;
    // 旧部署可能属于另一套系统。绝不把未配对、内容不同的旧库当成空目录覆盖。
    for (const [dir, manifest] of [[DATA_DIR, local], [MIRROR_DIR, mirror]]) {
      if (!manifest) {
        for (const name of NAMES) {
          const raw = readText(path.join(dir, name)) ?? readText(path.join(dir, name + '.bak'));
          if (raw !== null && digest(raw) !== latest.hashes[name]) {
            throw new DataError(dir, '未配对的目录中存在其他数据，已停止自动覆盖。请核对 ' + dir);
          }
        }
      }
      if (manifest === false) quarantine(path.join(dir, MANIFEST));
      if (!manifest || manifest.revision !== latest.revision) {
        writeDurableAtomic(path.join(dir, MANIFEST), JSON.stringify(latest));
      }
    }
    state = latest;
    return;
  }
  if (local === false || mirror === false || NAMES.some(n => fs.existsSync(path.join(MIRROR_DIR, n)))) {
    throw new DataError(DATA_DIR, '找不到有效的数据清单，已禁止初始化。请保留两个目录并核对备份。');
  }
  const fresh = !fs.readdirSync(DATA_DIR).some(n =>
    /^(users|inventory|borrows)\.json|^backups$|^logs$|^quarantine$|^session-secret$|^restore-backup-|^backup-settings\.json$/.test(n));
  const tables = {};
  for (const name of NAMES) {
    if (fresh) {
      tables[name] = name === 'users.json' ? defaultUsers() : [];
      continue;
    }
    const file = path.join(DATA_DIR, name);
    const main = parseArray(readText(file));
    const bak = parseArray(readText(file + '.bak'));
    if (bak?.length && (!main || main.length < bak.length)) {
      noteRecovery(name, name + '.bak', bak.length);
      tables[name] = bak;
    } else if (main && (name !== 'users.json' || main.length)) {
      tables[name] = main;
    } else {
      throw new DataError(file, '旧库缺失或损坏，拒绝初始化空数据。请从原目录或备份恢复 ' + file);
    }
  }
  // 首次部署和旧版升级先写全本地文件，避免独立副本创建期间中断导致覆盖旧库。
  for (const [name, rows] of Object.entries(tables)) {
    const file = path.join(DATA_DIR, name);
    const text = JSON.stringify(rows, null, 2);
    for (const target of [file, file + '.bak']) {
      const old = readText(target);
      if (old !== null && old !== text) quarantine(target);
      if (old !== text) writeDurableAtomic(target, text);
    }
  }
  const hashes = Object.fromEntries(NAMES.map(n => [n, digest(JSON.stringify(tables[n], null, 2))]));
  state = { version: 1, id: crypto.randomBytes(16).toString('hex'), revision: 1, at: new Date().toISOString(), hashes };
  writeDurableAtomic(path.join(DATA_DIR, MANIFEST), JSON.stringify(state));
  for (const name of NAMES) writeDurableAtomic(path.join(MIRROR_DIR, name), JSON.stringify(tables[name], null, 2));
  writeDurableAtomic(path.join(MIRROR_DIR, MANIFEST), JSON.stringify(state));
}

function noteRecovery(file, from, count) {
  recoveries.set(file, { file, from, count, at: new Date().toISOString() });
  if (lastReadError?.startsWith(file)) lastReadError = null;
  console.warn('[store] 自动恢复', file, '来源', from, '条数', count);
}

// 只有与最后一次提交逐字节一致的表才能自动使用。更早的周备份须由管理员决定是否回退。
function findExactBackup(name, hash) {
  const dir = path.join(DATA_DIR, 'backups');
  if (!fs.existsSync(dir)) return null;
  const candidates = fs.readdirSync(dir).filter(n => /^借用系统备份_\d{8}-\d{6}(-\d+)?\.json$/.test(n));
  for (const source of candidates.sort().reverse()) {
    try {
      const payload = JSON.parse(readText(path.join(dir, source)));
      const rows = payload[name.split('.')[0]];
      if (payload.app !== 'key-borrow-register-system' || !Array.isArray(rows)) continue;
      const text = JSON.stringify(rows, null, 2);
      if (digest(text) === hash) return { source, text };
    } catch (err) {
      console.warn('[store] 跳过异常备份', source, err.message);
    }
  }
  return null;
}

// 正常读取只解析主文件。自检时额外验证两份副本，损坏时仅使用哈希吻合的内容。
function readJson(file, verifyCopies = false) {
  const name = path.basename(file);
  const hash = state.hashes[name];
  const paths = [file, file + '.bak', path.join(MIRROR_DIR, name)];
  const main = readText(file);
  if (!verifyCopies && main !== null && digest(main) === hash) return JSON.parse(main);
  assertLocked();
  const texts = [main, ...paths.slice(1).map(readText)];
  const matches = texts.map(t => t !== null && digest(t) === hash);
  const src = matches.indexOf(true);
  const backup = src < 0 ? findExactBackup(name, hash) : null;
  if (src < 0 && !backup) {
    lastReadError = name + ' 的主文件和副本均未通过校验，已停止读写，请使用完整备份还原。';
    throw new DataError(file, lastReadError);
  }
  const valid = backup ? backup.text : texts[src];
  const rows = JSON.parse(valid);
  paths.forEach((target, i) => {
    if (matches[i]) return;
    if (texts[i] !== null) quarantine(target);
    writeDurableAtomic(target, valid);
    if (i === 0) noteRecovery(name, backup?.source || (src === 1 ? name + '.bak' : '独立副本'), rows.length);
  });
  return rows;
}

// 提交点为独立目录中的清单。此前中断由旧 .bak 回退，此后可从两份新文件恢复。
// 一次还原的三张表共享同一次提交，不会混用两个版本。
function commit(tables, restoring = false) {
  assertLocked();
  const next = { ...state, revision: state.revision + 1, at: new Date().toISOString(), hashes: { ...state.hashes } };
  const changes = Object.entries(tables).map(([name, rows]) => {
    const text = JSON.stringify(rows, null, 2);
    next.hashes[name] = digest(text);
    return { name, text, file: path.join(DATA_DIR, name) };
  });
  try {
    for (const { file, name } of changes) {
      const before = readText(file);
      if (before !== null && digest(before) === state.hashes[name]) {
        const bak = readText(file + '.bak');
        if (bak !== before) {
          if (bak !== null) quarantine(file + '.bak');
          writeDurableAtomic(file + '.bak', before);
        }
      } else if (!restoring) {
        throw new DataError(file, '写入前发现数据已变化，请刷新后重试。');
      }
    }
    for (const { file, name, text } of changes) {
      writeDurableAtomic(file, text);
      writeDurableAtomic(path.join(MIRROR_DIR, name), text);
    }
    writeDurableAtomic(path.join(MIRROR_DIR, MANIFEST), JSON.stringify(next));
    state = next;
  } catch (err) {
    console.error('[store] 未完成提交', err.message);
    writeWarning = '写入未完成，请检查存储空间和目录权限。';
    throw new DataError(DATA_DIR, writeWarning);
  }
  try {
    writeDurableAtomic(path.join(DATA_DIR, MANIFEST), JSON.stringify(next));
    for (const { file, text } of changes) writeDurableAtomic(file + '.bak', text);
    writeWarning = null;
  } catch (err) {
    writeWarning = '独立副本已提交，本地备用文件更新失败，请检查磁盘空间。';
    console.error('[store]', writeWarning, err.message);
  }
}

function restoreAll({ users, borrows, inventory }) {
  assertLocked();
  const dir = path.join(DATA_DIR, 'restore-backup-' + new Date().toISOString().replace(/[:.]/g, '-'));
  fs.mkdirSync(dir);
  // 即使原数据损坏，也要完整保留现场。任一复制失败即中止还原。
  for (const name of [...NAMES, MANIFEST]) {
    for (const [from, to] of [[DATA_DIR, name], [DATA_DIR, name + '.bak'], [MIRROR_DIR, name]]) {
      const text = readText(path.join(from, to));
      if (text !== null) writeDurableAtomic(path.join(dir, (from === MIRROR_DIR ? 'mirror-' : '') + to), text);
    }
  }
  commit({ 'users.json': users, 'borrows.json': borrows, 'inventory.json': inventory }, true);
  lastReadError = null;
  recoveries.clear();
  return dir;
}

/* ---------------- 密码哈希（scrypt + salt） ---------------- */
function hashPassword(password, salt) {
  const s = salt || crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(password), s, 64).toString('hex');
  return { salt: s, hash };
}

function verifyPassword(password, salt, hash) {
  try {
    if (!salt || !hash) return false;
    const h = crypto.scryptSync(String(password), String(salt), 64).toString('hex');
    const a = Buffer.from(h, 'hex');
    const b = Buffer.from(String(hash), 'hex');
    // 长度不一致时直接返回 false，避免 timingSafeEqual 抛异常
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  } catch (e) {
    return false;
  }
}

/* ---------------- 用户 ---------------- */
function defaultUsers() {
  const now = new Date().toISOString();
  const mk = (username, password, displayName, role) => {
    const { salt, hash } = hashPassword(password);
    return {
      id: 'u_' + crypto.randomBytes(6).toString('hex'),
      username,
      passwordSalt: salt,
      passwordHash: hash,
      displayName,
      role,                 // admin | operator
      status: 'active',
      createdAt: now,
      lastLoginAt: null
    };
  };
  return [
    mk('admin', 'admin123', '系统管理员', 'admin'),
    mk('operator1', '123456', '运行人员1', 'operator'),
    mk('operator2', '123456', '运行人员2', 'operator')
  ];
}

function loadUsers() {
  return readJson(USERS_FILE);
}

function saveUsers(users) {
  commit({ 'users.json': users });
}

/* ---------------- 借用记录 ---------------- */
function loadBorrows() {
  return readJson(BORROWS_FILE);
}

function saveBorrows(borrows) {
  commit({ 'borrows.json': borrows });
}

/* ---------------- 物品库存档案 ---------------- */
function loadInventory() {
  return readJson(INVENTORY_FILE);
}

function saveInventory(inventory) {
  commit({ 'inventory.json': inventory });
}

/* ---------------- 工具函数 ---------------- */
function newId(prefix) {
  return `${prefix}_${Date.now().toString(36)}${crypto.randomBytes(3).toString('hex')}`;
}

/* ---------------- 数据目录单实例锁 ----------------
 * 两个实例共用同一个 DATA_DIR 时，各自「load 整个数组 → 改 → save 整个数组」会互相覆盖，
 * 客户端收到 200 但记录被后写者抹掉。启动时用 data/.lock 抢占锁，抢不到就拒绝启动。
 * 锁文件内容：{ pid, port, startedAt, host }
 */
function readLockFile(file) {
  try {
    const o = JSON.parse(fs.readFileSync(file, 'utf8'));
    return o && typeof o === 'object' && !Array.isArray(o) ? o : null;
  } catch (e) {
    return null; // 缺失/空/损坏一律视为无有效持有者
  }
}

/* 进程判活：process.kill(pid, 0) 不抛错即在活；仅确认进程不存在时接管 */
function isProcessAlive(pid) {
  const n = parseInt(pid, 10);
  if (!Number.isInteger(n) || n <= 0) return false;
  if (n === process.pid) return true;
  try {
    process.kill(n, 0);
    return true;
  } catch (e) {
    return e.code !== 'ESRCH';
  }
}

/* 抢占数据目录锁：成功 { ok:true, lockFile }；被活着的实例占用 { ok:false, heldBy:{pid,port,startedAt} } */
function acquireLock(file, options) {
  const opt = options || {};

  const info = {
    pid: process.pid,
    port: Number(opt.port) || 0,
    startedAt: new Date().toISOString(),
    host: os.hostname()
  };
  let held = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const fd = fs.openSync(file, 'wx'); // 'wx' 原子创建：已存在则 EEXIST，两个进程同时启动只有一个能拿到
      try {
        fs.writeSync(fd, JSON.stringify(info, null, 2), null, 'utf8');
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      return { ok: true, lockFile: file };
    } catch (e) {
      if (e.code !== 'EEXIST') {
        console.error('[store] 创建数据目录锁失败:', e.message);
        return { ok: false, heldBy: null, error: e.message };
      }
    }
    held = readLockFile(file);
    if (!held) { sleepSync(100); held = readLockFile(file); }
    if (held) {
      // 电脑更新重启后，其他进程可能复用旧 PID。
      const beforeBoot = Date.parse(held.startedAt) < Date.now() - os.uptime() * 1000 - 60000;
      if (!beforeBoot && isProcessAlive(held.pid)) {
        sleepSync(300); // 刚被强杀的进程可能还没被系统回收，复检一次再决定，避免误拒
        if (isProcessAlive(held.pid)) {
          return { ok: false, heldBy: { pid: held.pid, port: held.port, startedAt: held.startedAt } };
        }
      }
      console.warn(`[store] 检测到残留的数据目录锁（持有者 PID ${held.pid} 已不存活${held.port ? '，端口 ' + held.port : ''}），自动接管: ${file}`);
    } else {
      console.warn(`[store] 检测到无法解析的数据目录锁，自动接管: ${file}`);
    }
    // 死锁 / 损坏锁：清掉后重试抢占
    try {
      fs.unlinkSync(file);
    } catch (e) {
      if (e.code !== 'ENOENT') {
        console.error('[store] 清理残留数据目录锁失败:', e.message);
        return { ok: false, heldBy: held ? { pid: held.pid, port: held.port, startedAt: held.startedAt } : null, error: e.message };
      }
    }
  }
  return { ok: false, heldBy: held ? { pid: held.pid, port: held.port, startedAt: held.startedAt } : null };
}

/* 释放锁：只删本进程持有的锁，避免把别人的锁删掉 */
function releaseLock(file) {
  try {
    if (!fs.existsSync(file)) return false;
    const held = readLockFile(file);
    if (!held || Number(held.pid) !== process.pid) return false;
    fs.unlinkSync(file);
    return true;
  } catch (e) {
    console.error('[store] 释放数据目录锁失败:', e.message);
    return false;
  }
}

function acquireInstanceLock(options) {
  if (locked) return { ok: false };
  ensureDir(DATA_DIR);
  ensureDir(MIRROR_DIR);
  const a = fs.realpathSync(DATA_DIR), b = fs.realpathSync(MIRROR_DIR);
  if ([path.relative(a, b), path.relative(b, a)].some(p => !p || (!p.startsWith('..' + path.sep) && !path.isAbsolute(p)))) {
    throw new Error('数据和独立副本目录必须互相独立。');
  }
  const local = acquireLock(LOCK_FILE, options);
  if (!local.ok) return local;
  const mirror = acquireLock(MIRROR_LOCK, options);
  if (!mirror.ok) {
    releaseLock(LOCK_FILE);
    return { ...mirror, lockFile: MIRROR_LOCK };
  }
  locked = true;
  return local;
}

function releaseInstanceLock() {
  if (!locked) return false;
  locked = false;
  releaseLock(MIRROR_LOCK);
  return releaseLock(LOCK_FILE);
}

// 只在文件发生变化时重新计算哈希，避免每次统计都读取整份照片和签字。
const mirrorChecks = new Map();
function mirrorHealthy() {
  try {
    const s = readState(MIRROR_DIR);
    if (!s || s.revision !== state.revision || s.id !== state.id) return false;
    return NAMES.every(name => {
      const file = path.join(MIRROR_DIR, name);
      const st = fs.statSync(file);
      const key = [st.size, st.ctimeMs, st.mtimeMs, st.ino, state.hashes[name]].join('/');
      if (s.hashes[name] !== state.hashes[name]) return false;
      if (mirrorChecks.get(name) === key) return true;
      if (digest(readText(file)) !== state.hashes[name]) return false;
      mirrorChecks.set(name, key);
      return true;
    });
  } catch { return false; }
}

function dataHealth() {
  const st = fs.existsSync(BORROWS_FILE) && fs.statSync(BORROWS_FILE);
  const quarantine = fs.existsSync(QUARANTINE_DIR)
    ? fs.readdirSync(QUARANTINE_DIR).filter(n => n.endsWith('.corrupt')) : [];
  return {
    borrowsBytes: st ? st.size : 0, borrowsMtime: st ? st.mtime.toISOString() : null,
    quarantine, lastReadError, recoveries: [...recoveries.values()],
    lastRecovery: [...recoveries.values()].at(-1) || null, writeWarning, savedAt: state.at,
    mirrored: mirrorHealthy()
  };
}

function selfCheck() {
  const report = { ok: true, users: null, borrows: null, inventory: null, errors: [], recoveries: [] };
  for (const name of NAMES) {
    try {
      const values = readJson(path.join(DATA_DIR, name), true);
      report[name.split('.')[0]] = values.length;
    } catch (e) {
      report.ok = false;
      report.errors.push(name + ': ' + e.message);
    }
  }
  for (const r of recoveries.values()) report.recoveries.push(r.file + ' 已从 ' + r.from + ' 恢复 ' + r.count + ' 条');
  return report;
}

module.exports = {
  hashPassword, verifyPassword, loadUsers, saveUsers, loadBorrows, saveBorrows,
  loadInventory, saveInventory, newId, DATA_DIR, MIRROR_DIR, LOCK_FILE,
  DataError, dataHealth, selfCheck, initialize, restoreAll, acquireInstanceLock, releaseInstanceLock
};
