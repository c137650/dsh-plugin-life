/**
 * 把东西真的拿下来,再看。
 *
 * 舰长指出的缺陷:现在的活动都是"直接访问网页",读一段 HTML 文本就算看过了。
 * 视频只能拿字幕,论文只能拿摘要,仓库只能拿 README 那一页 ——
 * 想看的其实不是这些,是视频怎么剪的、论文的完整方法、仓库里代码怎么组织。
 *
 * 所以这里补三个动作,都是真的落盘、真的产出工件:
 *
 *   clone         git clone --depth 1,然后读文件树、README、构建清单、入口文件
 *   video-frames  yt-dlp 下载,ffprobe 取元信息,ffmpeg 场景检测 + 抽帧
 *   pdf           原文另存,再抽全文
 *
 * 三个都有硬上限:体积、时长、耗时。宁可失败也不卡住一次活动。
 *
 * 为什么视频要做场景检测而不是只抽几帧:
 *   抽出来的帧是图片,她自己看不了。但"这部片有几个镜头、平均一个镜头多长"
 *   是数字,数字能读、能比、能用来判断剪辑节奏。那才是有用的那一半。
 */

import { spawn } from 'node:child_process'
import { mkdirSync, readdirSync, statSync, readFileSync, existsSync, writeFileSync, rmSync } from 'node:fs'
import path from 'node:path'
import { detectPython, extractPdfText } from './pysupport.js'

/** 单次采集的耗时上限。超过就当这次没做成,不重试。 */
const CLONE_TIMEOUT_MS = 180_000
const VIDEO_TIMEOUT_MS = 240_000
const PDF_TIMEOUT_MS = 120_000
/** 视频时长上限(秒)。超过不下载 —— 一次活动没有那么多时间。 */
const VIDEO_MAX_SECONDS = 1800
/** 文件树最多列多少条。 */
const TREE_MAX_ENTRIES = 300
/** 入口/构建文件最多读多少字节。 */
const SNIPPET_MAX_BYTES = 40_000

const SKIP_DIRS = new Set(['.git', 'node_modules', 'dist', 'build', '.next', 'target', 'vendor', '__pycache__', '.venv', 'venv'])
const BUILD_FILES = [
  'package.json',
  'Cargo.toml',
  'go.mod',
  'pyproject.toml',
  'setup.py',
  'requirements.txt',
  'CMakeLists.txt',
  'Makefile',
  'build.gradle',
  'pom.xml',
]
const ENTRY_HINTS = /(^|[\\/])(main|index|app|lib|server|cli)\.[a-z]{1,4}$/i

/** 跑一个外部命令,带超时。超时直接杀,不等待。 */
function run(cmd, args, { cwd, timeoutMs = 60_000 } = {}) {
  return new Promise((resolve) => {
    let child
    try {
      child = spawn(cmd, args, { cwd, windowsHide: true })
    } catch (e) {
      resolve({ ok: false, stdout: '', stderr: '', error: String((e && e.message) || e) })
      return
    }
    let stdout = ''
    let stderr = ''
    let settled = false
    const finish = (payload) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(payload)
    }
    const timer = setTimeout(() => {
      try {
        child.kill()
      } catch {
        /* ignore */
      }
      finish({ ok: false, stdout, stderr, error: `timeout after ${timeoutMs}ms` })
    }, timeoutMs)
    child.stdout?.on('data', (d) => {
      stdout += String(d)
      if (stdout.length > 1_000_000) stdout = stdout.slice(0, 1_000_000)
    })
    child.stderr?.on('data', (d) => {
      stderr += String(d)
      if (stderr.length > 200_000) stderr = stderr.slice(0, 200_000)
    })
    child.on('error', (e) => finish({ ok: false, stdout, stderr, error: String(e.message || e) }))
    child.on('close', (code) => finish({ ok: code === 0, stdout, stderr, code }))
  })
}

/** 目录体积,给"下载了多少"一个真实数字。 */
function dirBytes(dir, depth = 0) {
  let total = 0
  try {
    for (const name of readdirSync(dir)) {
      if (SKIP_DIRS.has(name)) continue
      const full = path.join(dir, name)
      let st
      try {
        st = statSync(full)
      } catch {
        continue
      }
      if (st.isDirectory()) {
        if (depth < 6) total += dirBytes(full, depth + 1)
      } else {
        total += st.size
      }
    }
  } catch {
    /* ignore */
  }
  return total
}

/** 文件树(缩进列表),跳过依赖和构建产物。 */
function treeOf(root, { maxEntries = TREE_MAX_ENTRIES, maxDepth = 3 } = {}) {
  const lines = []
  let count = 0
  const walk = (dir, depth) => {
    if (count >= maxEntries || depth > maxDepth) return
    let names
    try {
      names = readdirSync(dir).sort()
    } catch {
      return
    }
    for (const name of names) {
      if (count >= maxEntries) return
      if (SKIP_DIRS.has(name)) continue
      const full = path.join(dir, name)
      let st
      try {
        st = statSync(full)
      } catch {
        continue
      }
      const rel = path.relative(root, full).replace(/\\/g, '/')
      if (st.isDirectory()) {
        lines.push(`${'  '.repeat(depth)}${name}/`)
        count++
        walk(full, depth + 1)
      } else {
        lines.push(`${'  '.repeat(depth)}${name} (${Math.round(st.size / 1024)} KB)`)
        count++
      }
    }
  }
  walk(root, 0)
  return lines.join('\n') + (count >= maxEntries ? `\n…(超过 ${maxEntries} 条,截断)` : '')
}

/** 读一个文本文件,超过上限就截。二进制跳过。 */
function snippet(file, maxBytes = SNIPPET_MAX_BYTES) {
  try {
    const st = statSync(file)
    if (st.size > maxBytes * 4) return ''
    const buf = readFileSync(file)
    // 前 2KB 里有 NUL 就当二进制
    if (buf.subarray(0, 2048).includes(0)) return ''
    return buf.toString('utf8').slice(0, maxBytes)
  } catch {
    return ''
  }
}

/**
 * github.com 能不能直连。
 *
 * 实测(2026-12-09):这台机器上 api.github.com 正常返回 200,
 * 但 git clone 走 github.com 会在 46 秒后死在 "Recv failure: Connection was reset"。
 * 所以"API 通了"不能推断"clone 也通",要单独探,而且探完要缓存 ——
 * 一次活动里不值得为同一件事付两遍四十秒超时。
 */
let gitHubDirect
async function gitHubReachable() {
  const now = Date.now()
  if (gitHubDirect && now - gitHubDirect.at < 10 * 60_000) return gitHubDirect.reachable
  let reachable = false
  try {
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), 6000)
    const res = await fetch('https://github.com', {
      method: 'HEAD',
      signal: ctrl.signal,
      redirect: 'follow',
      headers: { 'user-agent': 'dsh-plugin-life/0.1' },
    })
    clearTimeout(timer)
    reachable = res.status < 500
  } catch {
    reachable = false
  }
  gitHubDirect = { reachable, at: now }
  return reachable
}

/** 取一个 GitHub API 端点。失败返回 undefined,不抛。 */
async function ghJson(url) {
  try {
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), 15_000)
    const res = await fetch(url, {
      signal: ctrl.signal,
      headers: {
        accept: 'application/vnd.github+json',
        'user-agent': 'dsh-plugin-life/0.1',
      },
    })
    clearTimeout(timer)
    if (!res.ok) return undefined
    return await res.json()
  } catch {
    return undefined
  }
}

/**
 * 走 REST API 把一个仓库读下来。
 *
 * 拿不到 .git 里的东西,但这个活动要的本来也不是历史 ——
 * 是"这个仓库长什么样、依赖什么、入口在哪",这三样 API 都给得到。
 */
async function repoViaApi(owner, repo, destRoot) {
  const base = `https://api.github.com/repos/${owner}/${repo}`
  const meta = await ghJson(base)
  if (!meta || meta.message) return { ok: false, error: 'api: ' + String(meta?.message ?? 'no repo meta').slice(0, 120) }

  const tree = await ghJson(`${base}/git/trees/${meta.default_branch || 'HEAD'}?recursive=1`)
  const blobs = (tree?.tree ?? []).filter((n) => n.type === 'blob' && n.path)
  const files = blobs
    .filter((n) => !n.path.split('/').some((seg) => SKIP_DIRS.has(seg)))
    .map((n) => n.path)

  const parts = [
    `# ${owner}/${repo}`,
    '',
    meta.description ? `简介:${meta.description}` : '',
    meta.language ? `主语言:${meta.language}` : '',
    `★ ${meta.stargazers_count ?? 0} · fork ${meta.forks_count ?? 0} · 文件 ${files.length} 个 · ${Math.round((meta.size ?? 0) / 1024)} MB`,
    meta.updated_at ? `最后更新:${String(meta.updated_at).slice(0, 10)}` : '',
    '',
    '## 目录',
    '',
    '```',
    files.slice(0, TREE_MAX_ENTRIES).join('\n') + (files.length > TREE_MAX_ENTRIES ? '\n…(截断)' : ''),
    '```',
    '',
  ].filter(Boolean)

  const readme = await ghJson(`${base}/readme`)
  if (readme?.content) {
    const body = Buffer.from(readme.content, 'base64').toString('utf8').slice(0, 6000)
    parts.push(`## ${readme.name ?? 'README'}`, '', body, '')
  }

  // 构建清单:先看树里有没有,有才请求 —— 每个请求都要花一次配额。
  for (const name of BUILD_FILES) {
    if (!files.includes(name)) continue
    const c = await ghJson(`${base}/contents/${encodeURIComponent(name)}`)
    if (!c?.content) continue
    const body = Buffer.from(c.content, 'base64').toString('utf8').slice(0, 4000)
    parts.push(`## ${name}`, '', '```', body, '```', '')
  }

  // 入口文件:只取最上层的,顺带看两层内的
  const entries = files.filter((f) => ENTRY_HINTS.test(f) && f.split('/').length <= 3).slice(0, 3)
  for (const file of entries) {
    const c = await ghJson(`${base}/contents/${file}`)
    if (!c?.content) continue
    const body = Buffer.from(c.content, 'base64').toString('utf8').slice(0, 3000)
    parts.push(`## ${file}`, '', '```', body, '```', '')
  }

  const text = parts.join('\n')
  const dest = path.join(destRoot, `${owner}__${repo}`)
  mkdirSync(dest, { recursive: true })
  writeFileSync(path.join(dest, 'repo.json'), JSON.stringify(meta, null, 2), 'utf8')
  const savedFile = path.join(destRoot, `${owner}__${repo}.md`)
  writeFileSync(savedFile, text.slice(0, 400_000), 'utf8')

  return {
    ok: true,
    kind: 'clone',
    via: 'api',
    title: `${owner}/${repo}`,
    url: `https://github.com/${owner}/${repo}`,
    dir: dest,
    files: files.length,
    bytes: Buffer.byteLength(text, 'utf8'),
    chars: text.length,
    text,
    savedFile,
  }
}

/**
 * 把一个仓库拿下来,并读出"这个仓库长什么样"。
 *
 * 优先 git clone(能拿到完整源码和自己的目录结构);
 * github.com 直连不通时退回 REST API —— 那台机器上这两条路一条通一条不通,
 * 不是所有时候都一样,所以每次都探。
 */
export async function cloneRepo(url, destRoot, options = {}) {
  const m = String(url).match(/github\.com[/:]([^/]+)\/([^/#?]+)/i)
  if (!m) return { ok: false, error: 'not a github url: ' + String(url).slice(0, 100) }
  const owner = m[1]
  const repo = m[2].replace(/\.git$/i, '')
  const dest = path.join(destRoot, `${owner}__${repo}`)

  if (await gitHubReachable()) {
    if (existsSync(dest)) rmSync(dest, { recursive: true, force: true })
    mkdirSync(path.dirname(dest), { recursive: true })

    const r = await run(
      'git',
      ['clone', '--depth', '1', '--single-branch', `https://github.com/${owner}/${repo}.git`, dest],
      { timeoutMs: options.timeoutMs ?? CLONE_TIMEOUT_MS },
    )
    if (r.ok && existsSync(dest)) {
      return readCloned(owner, repo, dest, destRoot, url)
    }
    // clone 失败:往下走 API。这里不把 git 的报错直接抛出去 ——
    // 它是"这条路不通",不是"这个仓库读不了"。
    gitHubDirect = { reachable: false, at: Date.now() }
  }

  const viaApi = await repoViaApi(owner, repo, destRoot)
  if (viaApi.ok) return viaApi
  return { ok: false, error: 'clone 不可达,API 也失败:' + String(viaApi.error ?? '').slice(0, 200) }
}

/** clone 成功之后,把源码里能读的东西整理成一份材料。 */
function readCloned(owner, repo, dest, destRoot, url) {
  const tree = treeOf(dest)
  const parts = [`# ${owner}/${repo}`, '', '## 目录', '', '```', tree, '```', '']

  let readme
  try {
    readme = readdirSync(dest).find((n) => /^readme(\.md|\.rst|\.txt)?$/i.test(n))
  } catch {
    readme = undefined
  }
  if (readme) {
    const body = snippet(path.join(dest, readme), 6000)
    if (body) parts.push(`## ${readme}`, '', body, '')
  }

  for (const name of BUILD_FILES) {
    const full = path.join(dest, name)
    if (!existsSync(full)) continue
    const body = snippet(full, 4000)
    if (body) parts.push(`## ${name}`, '', '```', body, '```', '')
  }

  const entries = []
  const scan = (dir, depth) => {
    if (depth > 2) return
    let names
    try {
      names = readdirSync(dir)
    } catch {
      return
    }
    for (const n of names) {
      if (SKIP_DIRS.has(n)) continue
      const full = path.join(dir, n)
      let st
      try {
        st = statSync(full)
      } catch {
        continue
      }
      if (st.isDirectory()) scan(full, depth + 1)
      else if (ENTRY_HINTS.test(full) && st.size < 120_000) entries.push(full)
    }
  }
  scan(dest, 0)
  for (const file of entries.slice(0, 4)) {
    const body = snippet(file, 3000)
    if (body) parts.push(`## ${path.relative(dest, file)}`, '', '```', body, '```', '')
  }

  const text = parts.join('\n')
  const savedFile = path.join(destRoot, `${owner}__${repo}.md`)
  writeFileSync(savedFile, text.slice(0, 400_000), 'utf8')

  return {
    ok: true,
    kind: 'clone',
    via: 'git',
    title: `${owner}/${repo}`,
    url,
    dir: dest,
    files: tree.split('\n').length,
    bytes: dirBytes(dest),
    chars: text.length,
    text,
    savedFile,
  }
}

/** ffprobe 拿时长/分辨率。 */
async function probe(file) {
  const r = await run('ffprobe', [
    '-v',
    'error',
    '-show_entries',
    'format=duration,size,bit_rate:stream=width,height,r_frame_rate,codec_name',
    '-of',
    'json',
    file,
  ], { timeoutMs: 30_000 })
  if (!r.ok) return {}
  try {
    const j = JSON.parse(r.stdout)
    const fmt = j.format ?? {}
    const vs = (j.streams ?? []).find((s) => s.width)
    return {
      duration: Number(fmt.duration) || 0,
      size: Number(fmt.size) || 0,
      bitRate: Number(fmt.bit_rate) || 0,
      width: vs?.width ?? 0,
      height: vs?.height ?? 0,
      codec: vs?.codec_name ?? '',
      fps: vs?.r_frame_rate ?? '',
    }
  } catch {
    return {}
  }
}

/**
 * 下一个视频,数它有几个镜头,再抽几张帧。
 *
 * 场景检测用 ffmpeg 的 scene 阈值,把每个切点的时间抓出来。
 * 镜头的数量、平均长度、最长最短 —— 这些是能读的数字,
 * 比"我看了一段视频"这种话有用得多。
 */
export async function videoAnalysis(url, destRoot, options = {}) {
  const py = await detectPython().catch(() => ({ ok: false }))
  if (!py.ok) return { ok: false, error: 'python unavailable' }

  const workdir = options.workdir ?? path.join(destRoot, 'video')
  mkdirSync(workdir, { recursive: true })

  // 先取元信息,不下载 —— 时长太长就直接放弃,省下几分钟
  const meta = await run(
    py.exe,
    [
      '-m',
      'yt_dlp',
      '--no-warnings',
      '--skip-download',
      '-J',
      '--no-playlist',
      String(url),
    ],
    { timeoutMs: 90_000 },
  )
  let info = {}
  try {
    const parsed = JSON.parse(meta.stdout)
    // yt-dlp 在网络不通时也会正常退出并打印 "null"。那不是元信息。
    if (parsed && typeof parsed === 'object') info = parsed
  } catch {
    info = {}
  }
  const duration = Number(info.duration) || 0
  if (duration > VIDEO_MAX_SECONDS) {
    return {
      ok: false,
      error: `视频 ${Math.round(duration / 60)} 分钟,超过一次活动能处理的 ${Math.round(VIDEO_MAX_SECONDS / 60)} 分钟`,
    }
  }

  const dl = await run(
    py.exe,
    [
      '-m',
      'yt_dlp',
      '--no-warnings',
      '--no-playlist',
      '-f',
      'bv*[height<=480][ext=mp4]+ba[ext=m4a]/b[height<=480]/b',
      '--merge-output-format',
      'mp4',
      '-o',
      path.join(workdir, 'source.%(ext)s'),
      String(url),
    ],
    { timeoutMs: options.timeoutMs ?? VIDEO_TIMEOUT_MS },
  )
  const file = existsSync(path.join(workdir, 'source.mp4'))
    ? path.join(workdir, 'source.mp4')
    : readdirSync(workdir)
        .filter((n) => /^source\./.test(n))
        .map((n) => path.join(workdir, n))[0]

  if (!file || !existsSync(file)) {
    return { ok: false, error: String(dl.error || dl.stderr || 'download failed').slice(0, 300) }
  }

  const meta2 = await probe(file)

  // 场景检测。阈值 0.3 是 ffmpeg 文档里的常用值:
  // 太低会把运镜判成切;太高会漏掉柔和的转场。
  const scene = await run(
    'ffmpeg',
    ['-hide_banner', '-i', file, '-filter:v', "select='gt(scene,0.3)',showinfo", '-f', 'null', '-'],
    { timeoutMs: 180_000 },
  )
  const cuts = []
  for (const m of String(scene.stderr).matchAll(/pts_time:([0-9.]+)/g)) {
    const t = Number(m[1])
    if (Number.isFinite(t)) cuts.push(Number(t.toFixed(2)))
  }

  // 抽帧:按时间均匀取 8 张,存成文件。她自己看不了图,
  // 但这是"确实下了这部片"的证据,也是以后能拿去用素材。
  const framesDir = path.join(workdir, 'frames')
  mkdirSync(framesDir, { recursive: true })
  const frameCount = 8
  const fps = meta2.duration ? frameCount / meta2.duration : 0
  let frames = []
  if (fps > 0) {
    const fr = await run('ffmpeg', [
      '-hide_banner',
      '-i',
      file,
      '-vf',
      `fps=${fps.toFixed(4)}`,
      '-frames:v',
      String(frameCount * 3),
      '-q:v',
      '3',
      path.join(framesDir, 'f%02d.jpg'),
    ], { timeoutMs: 120_000 })
    if (fr.ok) {
      try {
        frames = readdirSync(framesDir).slice(0, frameCount * 3)
      } catch {
        frames = []
      }
    }
  }

  const durations = []
  for (let i = 1; i < cuts.length; i++) durations.push(cuts[i] - cuts[i - 1])
  if (meta2.duration && durations.length) durations.push(meta2.duration - cuts[cuts.length - 1])
  const avg = durations.length ? durations.reduce((a, b) => a + b, 0) / durations.length : 0

  const lines = [
    `# ${info.title || file}`,
    '',
    info.uploader ? `作者:${info.uploader}` : '',
    `时长:${Math.round(meta2.duration / 60)} 分 ${Math.round(meta2.duration % 60)} 秒`,
    meta2.width ? `分辨率:${meta2.width}x${meta2.height} @ ${meta2.codec}` : '',
    `文件:${Math.round((meta2.size || dirBytes(workdir)) / 1024 / 1024)} MB`,
    '',
    `镜头:检测到 ${Math.max(0, cuts.length - 1)} 个切点`,
    durations.length
      ? `单个镜头平均 ${avg.toFixed(1)} 秒,最短 ${Math.min(...durations).toFixed(1)} 秒,最长 ${Math.max(...durations).toFixed(1)} 秒`
      : '',
    cuts.length ? `切点(秒):${cuts.slice(0, 40).join(', ')}${cuts.length > 40 ? ' …' : ''}` : '',
    '',
    frames.length ? `抽了 ${frames.length} 帧到 ${framesDir}` : '抽帧失败',
    info.description ? '' : '',
    info.description ? '简介:' + String(info.description).slice(0, 1200) : '',
  ].filter(Boolean)

  const text = lines.join('\n')
  writeFileSync(path.join(workdir, 'analysis.md'), text, 'utf8')

  return {
    ok: true,
    kind: 'video-frames',
    title: info.title || path.basename(file),
    url,
    dir: workdir,
    duration: meta2.duration,
    cuts: cuts.length,
    avgShot: Number(avg.toFixed(2)),
    frames: frames.length,
    bytes: dirBytes(workdir),
    chars: text.length,
    text,
    savedFile: path.join(workdir, 'analysis.md'),
  }
}

/** 论文原文另存,然后再抽全文。 */
export async function pdfToProject(url, destRoot, options = {}) {
  mkdirSync(destRoot, { recursive: true })
  const out = await extractPdfText(url, { timeoutMs: options.timeoutMs ?? PDF_TIMEOUT_MS })
  if (!out.ok) return { ok: false, error: String(out.error || 'pdf extraction failed').slice(0, 300) }
  const text = String(out.text ?? '')
  const name = String(url)
    .replace(/[?#].*$/, '')
    .split('/')
    .filter(Boolean)
    .slice(-2)
    .join('__')
    .replace(/[^\w.-]+/g, '_')
    .slice(0, 60) || 'paper'
  const file = path.join(destRoot, `${name}.md`)
  writeFileSync(file, text.slice(0, 400_000), 'utf8')
  return {
    ok: true,
    kind: 'pdf',
    title: name,
    url,
    dir: destRoot,
    pages: out.pages ?? 0,
    downloadBytes: out.downloadBytes ?? 0,
    bytes: out.downloadBytes ?? Buffer.byteLength(text, 'utf8'),
    chars: text.length,
    text: text.slice(0, 200_000),
    savedFile: file,
  }
}

/**
 * 执行写手指定的采集动作。
 *
 * 不认识的 type 返回 ok:false,不猜。宁可这一步记成"没做成",
 * 也不要拿着一个猜出来的动作写进记录。
 */
export async function runCollect(collect, destRoot, options = {}) {
  const type = String(collect?.type ?? '').trim().toLowerCase()
  const target = String(collect?.target ?? '').trim()
  if (!type || !target) return { ok: false, error: 'collect 缺 type 或 target' }
  if (type === 'clone') return cloneRepo(target, destRoot, options)
  if (type === 'video-frames' || type === 'video') return videoAnalysis(target, destRoot, options)
  if (type === 'pdf') return pdfToProject(target, destRoot, options)
  return { ok: false, error: 'unknown collect type: ' + type }
}
