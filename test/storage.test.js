'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const os = require('os');
const path = require('path');
const fs = require('fs');

const row = { id: 'b_1', status: 'pending', borrowerName: '测试甲', signature: 'data:image/png;base64,AA==' };
function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kbr-test-'));
  const mirror = path.join(root, 'recovery');
  const data = path.join(root, 'data');
  const stores = [];
  t.after(() => {
    for (const store of stores) store.releaseInstanceLock();
    if (path.dirname(root) === os.tmpdir() && path.basename(root).startsWith('kbr-test-')) {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
  function open(dir = data) {
    process.env.KEY_BORROW_DATA_DIR = dir;
    process.env.KEY_BORROW_RECOVERY_DIR = mirror;
    delete require.cache[require.resolve('../lib/store')];
    const store = require('../lib/store');
    stores.push(store);
    assert.ok(store.acquireInstanceLock().ok);
    store.initialize();
    return store;
  }
  return { data, mirror, open, root, file: path.join(data, 'borrows.json') };
}

test('换目录启动后恢复账号、签字、库存和全部记录，旧目录再次启动时追上最新提交', t => {
  const { open, root } = setup(t);
  const a = open();
  const users = a.loadUsers();
  a.saveBorrows([row]);
  a.saveInventory([{ id: 'i_1', total: 3 }]);
  a.releaseInstanceLock();
  const b = open(path.join(root, 'new'));
  assert.ok(b.selfCheck().ok);
  assert.deepEqual(b.loadUsers(), users);
  assert.deepEqual(b.loadBorrows(), [row]);
  assert.equal(b.loadInventory()[0].total, 3);
  b.saveBorrows([{ ...row, status: 'returned' }]);
  b.releaseInstanceLock();
  const c = open();
  assert.ok(c.selfCheck().ok);
  assert.equal(c.loadBorrows()[0].status, 'returned');
  c.saveBorrows([]);
  c.releaseInstanceLock();
  assert.deepEqual(open().loadBorrows(), []);
});

test('主文件和 .bak 同时丢失、清空、损坏、等长回滚都能恢复', t => {
  const { open, file } = setup(t);
  const store = open();
  store.saveBorrows([row]);
  for (const raw of [null, '[]', '[', JSON.stringify([{ ...row, status: 'cancelled' }])]) {
    for (const f of [file, file + '.bak']) {
      if (raw === null) fs.unlinkSync(f);
      else fs.writeFileSync(f, raw);
    }
    assert.deepEqual(store.loadBorrows(), [row]);
    assert.deepEqual(JSON.parse(fs.readFileSync(file + '.bak')), [row]);
  }
  assert.equal(store.dataHealth().quarantine.length, 6);
});

test('全部副本失效后阻止写入和空备份，仍可从完整 JSON 还原并保留现场', t => {
  const { open, file, mirror } = setup(t);
  const store = open();
  store.saveBorrows([row]);
  for (const f of [file, file + '.bak', path.join(mirror, 'borrows.json')]) fs.writeFileSync(f, '[]');
  assert.throws(() => store.loadBorrows(), store.DataError);
  assert.throws(() => store.saveBorrows([]), store.DataError);
  delete require.cache[require.resolve('../lib/backup')];
  const backup = require('../lib/backup');
  assert.equal(backup.runBackup().ok, false);
  assert.deepEqual(backup.listBackups(), []);
  const dir = store.restoreAll({ users: store.loadUsers(), borrows: [row], inventory: [] });
  assert.equal(fs.readFileSync(path.join(dir, 'borrows.json'), 'utf8'), '[]');
  assert.deepEqual(store.loadBorrows(), [row]);
  assert.equal(backup.runBackup().counts.borrows, 1);
});

test('多表还原途中写入中断后，重启按旧清单恢复同一批数据', t => {
  const { open, mirror } = setup(t);
  const store = open();
  store.saveBorrows([row]);
  const users = store.loadUsers();
  fs.mkdirSync(path.join(mirror, 'store-state.json.tmp'));
  assert.throws(() => store.restoreAll({ users: users.slice(0, 1), borrows: [], inventory: [{ total: 1 }] }), store.DataError);
  store.releaseInstanceLock();
  const after = open();
  assert.ok(after.selfCheck().ok);
  assert.deepEqual(after.loadUsers(), users);
  assert.deepEqual(after.loadBorrows(), [row]);
  assert.deepEqual(after.loadInventory(), []);
});

test('旧版升级从 .bak 恢复并保留旧账号', t => {
  const { open, data, file } = setup(t);
  fs.mkdirSync(data);
  fs.writeFileSync(path.join(data, 'users.json'), '[{"id":"u_1"}]');
  fs.writeFileSync(path.join(data, 'inventory.json'), '[]');
  fs.writeFileSync(file, '[]');
  fs.writeFileSync(file + '.bak', JSON.stringify([row]));
  const store = open();
  assert.deepEqual(store.loadBorrows(), [row]);
  assert.equal(store.loadUsers()[0].id, 'u_1');
});

test('旧库缺失主文件与 .bak 时不得把残存的备份目录当成首次部署', t => {
  const { open, data, file } = setup(t);
  fs.mkdirSync(path.join(data, 'backups'), { recursive: true });
  assert.throws(() => open(), /拒绝初始化/);
  assert.equal(fs.existsSync(file), false);
});

test('独立副本与另一套旧库冲突时保留两边，拒绝错误覆盖', t => {
  const { open, root } = setup(t);
  const store = open();
  store.saveBorrows([row]);
  store.releaseInstanceLock();
  const dir = path.join(root, 'other');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'borrows.json'), '[{"id":"b_old"}]');
  assert.throws(() => open(dir), /未配对/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'borrows.json')))[0].id, 'b_old');
});

test('仅当周备份和清单完全匹配时才允许自动修复', t => {
  const { open, file, mirror } = setup(t);
  const store = open();
  store.saveBorrows([row]);
  delete require.cache[require.resolve('../lib/backup')];
  const backup = require('../lib/backup');
  assert.ok(backup.runBackup().ok);
  const corrupt = () => {
    for (const target of [file, file + '.bak', path.join(mirror, 'borrows.json')]) fs.writeFileSync(target, '[]');
  };
  corrupt();
  assert.equal(store.dataHealth().mirrored, false);
  assert.deepEqual(store.loadBorrows(), [row]);
  assert.match(store.dataHealth().lastRecovery.from, /\.json$/);
  assert.ok(store.dataHealth().mirrored);
  store.saveBorrows([{ ...row, status: 'confirmed' }]);
  corrupt();
  assert.throws(() => store.loadBorrows(), store.DataError);
  assert.equal(backup.listBackups().length, 2);
});

test('切换程序目录之后，独立目录锁仍禁止两套程序同时写入', t => {
  const { root, open } = setup(t);
  const first = open();
  assert.throws(() => open(path.join(root, 'second')), assert.AssertionError);
  first.saveBorrows([row]);
  first.releaseInstanceLock();
  const second = open(path.join(root, 'second'));
  assert.deepEqual(second.loadBorrows(), [row]);
});

test('更新重启后，之前开机时留下的进程编号即使被复用也能安全接管', t => {
  const { data, open } = setup(t);
  fs.mkdirSync(data);
  fs.writeFileSync(path.join(data, '.lock'), JSON.stringify({ pid: process.pid, startedAt: '2000-01-01T00:00:00Z' }));
  assert.ok(open().selfCheck().ok);
});

test('断电发生在独立清单提交后、本地清单完成前，保留刚确认的状态', t => {
  const { data, file, open } = setup(t);
  const store = open();
  store.saveBorrows([row]);
  fs.mkdirSync(path.join(data, 'store-state.json.tmp'));
  const confirmed = { ...row, status: 'confirmed' };
  store.saveBorrows([confirmed]);
  assert.ok(store.dataHealth().writeWarning);
  assert.equal(JSON.parse(fs.readFileSync(file + '.bak'))[0].status, 'pending');
  store.releaseInstanceLock();
  fs.rmdirSync(path.join(data, 'store-state.json.tmp'));
  const after = open();
  assert.ok(after.selfCheck().ok);
  assert.deepEqual(after.loadBorrows(), [confirmed]);
});
