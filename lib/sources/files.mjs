import { existsSync } from 'node:fs';
import { open, readFile, stat, watch } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';

export function configDirectory(given, { cwd = process.cwd(), env = process.env, home = homedir() } = {}) {
  if (given && existsSync(join(given, 'usage.jsonl'))) return given;
  if (['usage.jsonl', 'plugins.json', 'providers.json'].some(name => existsSync(join(cwd, name)))) return cwd;
  if (env.MAGPIE_CONFIG_DIR) return env.MAGPIE_CONFIG_DIR;
  if (env.XDG_CONFIG_HOME && isAbsolute(env.XDG_CONFIG_HOME)) return join(env.XDG_CONFIG_HOME, 'magpie');
  return join(home, '.config', 'magpie');
}
const stamp = s => [s.mtimeMs, s.size, s.ino, s.birthtimeMs].join(':');
export function jsonFile(path, { required = false } = {}) {
  let seen, value;
  return async () => {
    try {
      const latest = stamp(await stat(path));
      if (seen !== latest) {
        value = JSON.parse(await readFile(path, 'utf8'));
        seen = latest;
      }
      return value;
    } catch (error) {
      if (error.code !== 'ENOENT') throw new Error('无法读取 ' + path.split(/[\\/]/).at(-1));
      // 保留上次读数，兼容写入方原子替换文件。
      seen = undefined;
      if (required) throw new Error('尚未取得 ' + path.split(/[\\/]/).at(-1));
      return value;
    }
  };
}


const MAX_TAIL = 2 * 1024 * 1024;
const CHECK_BYTES = 128;
export function usageTail(path) {
  let identity, seen, offset = 0, partial = Buffer.alloc(0), anchor = Buffer.alloc(0);
  let invalid = 0, lag = 0, clipped = false, missing = false, currentInvalid = 0, currentClipped = false;
  let clippedCount = 0, lastIssueAt;
  const segment = async (file, start, length) => {
    const buffer = Buffer.alloc(length);
    const { bytesRead } = length ? await file.read(buffer, 0, length, start) : { bytesRead: 0 };
    return buffer.subarray(0, bytesRead);
  };
  const read = async () => {
    let file;
    try { file = await open(path, 'r'); }
    catch (error) {
      if (error.code === 'ENOENT') { missing = true; return []; }
      throw new Error('无法打开 usage.jsonl');
    }
    try {
      const s = await file.stat();
      missing = false;
      if (seen === stamp(s)) { currentInvalid = 0; currentClipped = false; return []; }
      currentInvalid = 0;
      const id = s.ino + ':' + s.birthtimeMs;
      const reset = id !== identity || s.size < offset ||
        !(await segment(file, offset - anchor.length, anchor.length)).equals(anchor);
      const base = reset ? 0 : offset;
      const start = Math.max(base, s.size - MAX_TAIL);
      const dropped = start > base;
      clipped ||= dropped;
      currentClipped = dropped;
      if (dropped) { clippedCount++; lastIssueAt = new Date().toISOString(); }
      const read = await segment(file, start, Math.min(s.size - start, MAX_TAIL));
      const combined = reset || dropped ? read : Buffer.concat([partial, read]);
      const firstBreak = dropped ? combined.indexOf(10) : -1;
      const lastBreak = combined.lastIndexOf(10);
      const startLine = dropped && firstBreak < 0 ? combined.length : firstBreak + 1;
      const lines = combined.subarray(startLine, lastBreak + 1).toString('utf8').split('\n');
      partial = combined.subarray(Math.max(startLine, lastBreak + 1));
      if (partial.length >= MAX_TAIL) { invalid++; currentInvalid++; lastIssueAt = new Date().toISOString(); partial = Buffer.alloc(0); }
      offset = start + read.length;
      identity = id;
      anchor = await segment(file, Math.max(0, offset - CHECK_BYTES), Math.min(CHECK_BYTES, offset));
      lag = s.size - offset;
      if (!lag) seen = stamp(s);
      return lines.flatMap(line => {
        if (!line.trim()) return [];
        try {
          const row = JSON.parse(line);
          if (row && typeof row === 'object' && !Array.isArray(row)) return [row];
        } catch {}
        invalid++;
        currentInvalid++;
        lastIssueAt = new Date().toISOString();
        return [];
      });
    } finally {
      await file.close();
    }
  };
  return { read, offset: () => offset, health: () => ({ invalid, lag, clipped, missing, currentInvalid, currentClipped, clippedCount, lastIssueAt }) };
}

export function watchSettings(dir, onChange) {
  const controller = new AbortController();
  (async () => {
    try {
      for await (const { filename } of watch(dir, { signal: controller.signal, persistent: false })) {
        if (!filename || filename === 'settings.json') onChange();
      }
    } catch {
      // 定期检查仍可处理监视器不可用或目录尚未建立。
    }
  })();
  return () => controller.abort();
}
export function magpiePrefs(settings) {
  const theme = typeof settings.theme === 'string' ? settings.theme.toLowerCase() : '';
  return {
    theme: ['light', 'dark', 'system'].includes(theme) ? theme : undefined,
    lang: typeof settings.lang === 'string' ? settings.lang.match(/^[a-z]{2}(?:-[a-z]+)?$/i)?.[0] : undefined,
    textSize: Math.max(70, Math.min(200, Number(settings.textSize) || 100)),
    reduceMotion: settings.reduceMotion === true
  };
}


