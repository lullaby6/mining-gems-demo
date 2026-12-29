// The disk of a game in the browser: the files that came with it are in memory, and what it writes is also kept in
// IndexedDB, so it's there the next time. Go's os package uses it through globalThis.fs, like the one of Node.
"use strict";
globalThis.engineFiles = (() => {
  const O = { O_RDONLY: 0, O_WRONLY: 1, O_RDWR: 2, O_CREAT: 64, O_EXCL: 128, O_TRUNC: 512, O_APPEND: 1024, O_DIRECTORY: 65536 };
  const DIR = 0o040755, FILE = 0o100644;
  let inode = 1;
  const folder = () => ({ ino: inode++, dir: new Map(), time: Date.now() });
  const file = (data) => ({ ino: inode++, data, size: data.length, time: Date.now() });
  const root = folder(), open = new Map();
  root.dir.set("tmp", folder());
  root.dir.set("home", folder());
  let nextFd = 10, store = null, tabs = null;

  const fail = (code) => Object.assign(new Error(code), { code });
  const parts = (path) => {
    const out = [];
    for (const p of String(path).split("/")) {
      if (p === "..") out.pop();
      else if (p && p !== ".") out.push(p);
    }
    return out;
  };
  const clean = (path) => "/" + parts(path).join("/");

  function find(path) {
    let n = root;
    for (const p of parts(path)) {
      if (!n.dir) throw fail("ENOTDIR");
      if (!(n = n.dir.get(p))) throw fail("ENOENT");
    }
    return n;
  }
  function parent(path, make) {
    const list = parts(path), name = list.pop();
    if (name === undefined) throw fail("EINVAL");
    let n = root;
    for (const p of list) {
      if (!n.dir) throw fail("ENOTDIR");
      if (!n.dir.has(p)) {
        if (!make) throw fail("ENOENT");
        n.dir.set(p, folder());
      }
      n = n.dir.get(p);
    }
    if (!n.dir) throw fail("ENOTDIR");
    return [n.dir, name];
  }

  // ---- what's kept: path -> bytes, or null for one that was deleted
  const waiting = new Map();
  let saving = false;
  function keep(path) {
    path = clean(path);
    if (!store || path.startsWith("/tmp/")) return;
    waiting.set(path, true);
    if (!saving) { saving = true; queueMicrotask(flush); }
  }
  function flush() {
    saving = false;
    const done = store.transaction("files", "readwrite"), files = done.objectStore("files");
    done.onabort = done.onerror = () => console.error("the browser couldn't save:", done.error);
    for (const path of waiting.keys()) {
      let data = null;
      try { const n = find(path); if (n.dir) continue; data = n.data.slice(0, n.size); } catch { /* it's gone */ }
      files.put(data, path);
      if (tabs) tabs.postMessage([path, data]);
    }
    waiting.clear();
  }
  function restore(path, data) {
    if (data) {
      const [dir, name] = parent(path, true);
      dir.set(name, file(data));
    } else {
      try { const [dir, name] = parent(path); dir.delete(name); } catch { /* it wasn't there */ }
    }
  }
  const ask = (request) => new Promise((ok, bad) => { request.onsuccess = () => ok(request.result); request.onerror = () => bad(request.error); });

  // load brings what the game wrote other times. id is the name of the game: a site can have several.
  async function load(id) {
    try {
      const request = indexedDB.open("game:" + id, 1);
      request.onupgradeneeded = () => request.result.createObjectStore("files");
      store = await ask(request);
      const files = store.transaction("files").objectStore("files");
      const [keys, values] = await Promise.all([ask(files.getAllKeys()), ask(files.getAll())]);
      keys.forEach((k, i) => restore(k, values[i]));
      if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
      tabs = new BroadcastChannel("game:" + id); // another tab with the same game
      tabs.onmessage = (e) => restore(...e.data);
    } catch (e) {
      store = null; // a private window may not have it: the game works, but forgets
      console.warn("nothing will be saved:", e);
    }
  }

  // unpack puts there the files that came with the game: the size of the index, the index and the bytes, one after the other.
  function unpack(all) {
    const size = new DataView(all.buffer, all.byteOffset).getUint32(0, true);
    let at = 4 + size;
    for (const [path, n] of JSON.parse(new TextDecoder().decode(all.subarray(4, at)))) {
      const [dir, name] = parent(path, true);
      dir.set(name, file(all.subarray(at, at + n)));
      at += n;
    }
  }

  // ---- what Go calls
  const stat = (n) => ({
    dev: 1, ino: n.ino, mode: n.dir ? DIR : FILE, nlink: 1, uid: 0, gid: 0, rdev: 0, size: n.dir ? 0 : n.size, blksize: 4096,
    blocks: n.dir ? 0 : Math.ceil(n.size / 512), atimeMs: n.time, mtimeMs: n.time, ctimeMs: n.time, isDirectory: () => !!n.dir,
  });
  const fdOf = (fd) => { const f = open.get(fd); if (!f) throw fail("EBADF"); return f; };
  function resize(n, size) {
    if (size > n.data.length || n.size === 0 && size > 0) {
      const data = new Uint8Array(Math.max(size, n.data.length * 2, 1024));
      data.set(n.data.subarray(0, n.size));
      n.data = data;
    } else if (size > n.size) {
      n.data = n.data.slice(); // it could be a part of the pack
      n.data.fill(0, n.size, size);
    }
    n.size = size;
    n.time = Date.now();
  }
  let line = { 1: "", 2: "" };
  const decoder = new TextDecoder();
  function print(fd, bytes) {
    line[fd] += decoder.decode(bytes);
    const end = line[fd].lastIndexOf("\n");
    if (end >= 0) {
      const text = line[fd].slice(0, end);
      if (fd === 2) { console.error(text); api.errors = (api.errors + text + "\n").slice(-4000); } else console.log(text);
      line[fd] = line[fd].slice(end + 1);
    }
    return bytes.length;
  }

  const calls = {
    open(path, flags) {
      let n;
      try { n = find(path); } catch (e) {
        if (e.code !== "ENOENT" || !(flags & O.O_CREAT)) throw e;
        const [dir, name] = parent(path);
        dir.set(name, n = file(new Uint8Array(0)));
        keep(path);
        flags &= ~O.O_EXCL;
      }
      if (flags & O.O_EXCL && flags & O.O_CREAT) throw fail("EEXIST");
      if (n.dir && flags & 3) throw fail("EISDIR");
      if (!n.dir && flags & O.O_DIRECTORY) throw fail("ENOTDIR");
      const f = { n, path: clean(path), at: 0, append: !!(flags & O.O_APPEND), dirty: false };
      if (flags & O.O_TRUNC && n.size) { n.data = new Uint8Array(0); resize(n, 0); f.dirty = true; }
      open.set(nextFd, f);
      return nextFd++;
    },
    close(fd) { const f = fdOf(fd); open.delete(fd); if (f.dirty) keep(f.path); },
    read(fd, buf, offset, length, position) {
      const f = fdOf(fd), at = position === null ? f.at : position;
      if (f.n.dir) throw fail("EISDIR");
      const n = Math.max(0, Math.min(length, f.n.size - at));
      buf.set(f.n.data.subarray(at, at + n), offset);
      if (position === null) f.at += n;
      return n;
    },
    write(fd, buf, offset, length, position) {
      const bytes = buf.subarray(offset, offset + length);
      if (fd === 1 || fd === 2) return print(fd, bytes);
      const f = fdOf(fd), at = position !== null ? position : f.append ? f.n.size : f.at;
      if (!f.own) { f.own = true; f.n.data = f.n.data.slice(0, Math.max(f.n.size, 1)); } // not over the pack
      if (at + length > f.n.size) resize(f.n, at + length);
      f.n.data.set(bytes, at);
      f.n.time = Date.now();
      f.dirty = true;
      if (position === null) f.at = at + length;
      return length;
    },
    stat: (path) => stat(find(path)),
    lstat: (path) => stat(find(path)),
    fstat: (fd) => stat(fdOf(fd).n),
    readdir(path) { const n = find(path); if (!n.dir) throw fail("ENOTDIR"); return [...n.dir.keys()]; },
    mkdir(path) { const [dir, name] = parent(path); if (dir.has(name)) throw fail("EEXIST"); dir.set(name, folder()); },
    rename(from, to) {
      const [a, x] = parent(from), [b, y] = parent(to), n = a.get(x);
      if (!n) throw fail("ENOENT");
      const files = [], walk = (n, path) => { if (n.dir) for (const [k, c] of n.dir) walk(c, path + "/" + k); else files.push(path); };
      walk(n, "");
      a.delete(x);
      b.set(y, n);
      for (const f of files) { keep(from + f); keep(to + f); }
    },
    unlink(path) {
      const [dir, name] = parent(path), n = dir.get(name);
      if (!n) throw fail("ENOENT");
      if (n.dir) throw fail("EPERM");
      dir.delete(name);
      keep(path);
    },
    rmdir(path) {
      const [dir, name] = parent(path), n = dir.get(name);
      if (!n) throw fail("ENOENT");
      if (!n.dir) throw fail("ENOTDIR");
      if (n.dir.size) throw fail("ENOTEMPTY");
      dir.delete(name);
    },
    truncate(path, size) { const n = find(path); if (n.dir) throw fail("EISDIR"); resize(n, size); keep(path); },
    ftruncate(fd, size) { const f = fdOf(fd); resize(f.n, size); f.dirty = true; },
    utimes(path, _, time) { find(path).time = time * 1000; },
    fsync(fd) { const f = fdOf(fd); if (f.dirty) { f.dirty = false; keep(f.path); } },
    chmod(path) { find(path); }, fchmod() {}, chown() {}, fchown() {}, lchown() {},
    readlink() { throw fail("EINVAL"); }, link() { throw fail("ENOSYS"); }, symlink() { throw fail("ENOSYS"); },
  };
  const fs = { constants: O, writeSync: (fd, buf) => print(fd, buf) };
  for (const [name, call] of Object.entries(calls)) {
    fs[name] = (...args) => {
      const back = args.pop();
      let out;
      try { out = call(...args); } catch (e) { back(e.code ? e : fail("EIO")); return; }
      back(null, out);
    };
  }
  globalThis.fs = fs;
  globalThis.path = { resolve: (...list) => clean(list.join("/")) };
  globalThis.process = {
    getuid: () => -1, getgid: () => -1, geteuid: () => -1, getegid: () => -1, getgroups() { throw fail("ENOSYS"); }, pid: -1, ppid: -1,
    umask() { throw fail("ENOSYS"); }, cwd: () => "/", chdir() { throw fail("ENOSYS"); },
  };
  const api = { load, unpack, errors: "" };
  return api;
})();
