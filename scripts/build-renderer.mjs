/**
 * 把 renderer/ 下的两个入口打成浏览器能直接加载的单文件（PixiJS 一起打进去）：
 *   dist/counter-renderer.js   OBS 里的 tosu counter 页用（拷进 tosu 的 static 文件夹）
 *   dist/pet-renderer.js       桌面角色窗口用
 *
 * 用法：node scripts/build-renderer.mjs               每次都重新打
 *       node scripts/build-renderer.mjs --if-missing  产物都在、而且比打进去的每个源文件都新就跳过（npm start 用）
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
export const DIST = path.join(ROOT, 'dist');
export const OUTPUTS = { counter: path.join(DIST, 'counter-renderer.js'), pet: path.join(DIST, 'pet-renderer.js') };
const SRC = path.join(ROOT, 'renderer');
/** 上次打进 dist/ 的源文件清单（相对项目根），--if-missing 拿它比时间。 */
export const INPUTS_FILE = 'renderer-inputs.json';

/**
 * 产物都在、而且比打进去的每个源文件都新。源文件 = renderer/ 下的 + 上次 esbuild 记下的全部输入（core/ 里的模块、pixi.js……）
 * + package-lock.json（npm 解出来的包时间是固定的老时间，换了 pixi 版本只能看锁文件）。
 * 2026-11-30 复核发现：原来只看 renderer/，git pull 只改了 core/strain-curve.js 时不重打，桌宠窗口和主进程用的不是同一版。
 * 没有清单（以前打的）、清单里的文件没了，都重打。root 只给测试用。
 */
export function upToDate({ root = ROOT } = {}) {
  const mtime = (file) => fs.statSync(file).mtimeMs;
  const optional = (file) => { try { return mtime(file); } catch { return 0; } };
  try {
    const src = path.join(root, 'renderer');
    const dist = path.join(root, 'dist');
    const inputs = JSON.parse(fs.readFileSync(path.join(dist, INPUTS_FILE), 'utf8'));
    if (!Array.isArray(inputs) || !inputs.length) return false;
    const newestSource = Math.max(
      ...fs.readdirSync(src).map((name) => mtime(path.join(src, name))),
      ...inputs.map((rel) => mtime(path.resolve(root, String(rel)))),
      optional(path.join(root, 'package-lock.json')),
      optional(path.join(root, 'node_modules', '.package-lock.json')),
    );
    return Object.values(OUTPUTS).every((file) => mtime(path.join(dist, path.basename(file))) >= newestSource);
  } catch {
    return false;
  }
}

/**
 * 打包渲染层。返回 { built, inputs }（inputs：打进去的源文件，相对项目根；打包脚本拿它找打进去的第三方包，写进 THIRD-PARTY-NOTICES.txt）。
 * outdir 只给 scripts/package-win.mjs 用：给别人的那份打到别处，不动项目里的 dist/。
 */
export async function buildRenderer({ ifMissing = false, log = console.log, outdir = DIST } = {}) {
  if (ifMissing && outdir === DIST && upToDate()) return { built: false, inputs: [] };
  const esbuild = await import('esbuild');
  fs.mkdirSync(outdir, { recursive: true });
  const result = await esbuild.build({
    // 记下的输入路径相对项目根（不管从哪个文件夹跑）
    absWorkingDir: ROOT,
    entryPoints: { 'counter-renderer': path.join(SRC, 'counter-entry.ts'), 'pet-renderer': path.join(SRC, 'pet-entry.ts') },
    outdir,
    metafile: true,
    bundle: true,
    format: 'iife',
    platform: 'browser',
    // OBS 的浏览器源是 Chromium 内核（OBS 30 是 103 起），别用太新的语法。
    target: ['chrome103'],
    minify: true,
    legalComments: 'none',
    logLevel: 'warning',
  });
  for (const name of ['counter-renderer.js', 'pet-renderer.js']) log(`built ${path.relative(ROOT, path.join(outdir, name))}  ${(fs.statSync(path.join(outdir, name)).size / 1024).toFixed(0)} KB`);
  const inputs = Object.keys(result.metafile?.inputs ?? {}).map((p) => p.split(path.sep).join('/')).sort();
  // 清单只写进项目里的 dist/（给别人的那份不带）；写在产物之后，产物没打完不会留下新清单
  if (outdir === DIST) fs.writeFileSync(path.join(DIST, INPUTS_FILE), `${JSON.stringify(inputs, null, 2)}\n`);
  return { built: true, inputs };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  buildRenderer({ ifMissing: process.argv.includes('--if-missing') }).catch((error) => {
    console.error('渲染层打包失败：', error?.message ?? error);
    console.error('先确认跑过 npm install（需要 esbuild 和 pixi.js）。');
    process.exit(1);
  });
}
