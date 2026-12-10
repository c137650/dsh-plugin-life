/**
 * Python 桥:让插件借用本机已有的 Python 生态补齐三件事。
 *
 *   PDF    —— pdfplumber / PyMuPDF(fitz) 抽正文(论文原文在这里)
 *   渲染   —— Playwright 过需要 JavaScript 的页面(知乎这类直接 403 的)
 *   视频   —— yt-dlp 取公开视频的标题/简介/字幕
 *
 * 为什么不自己实现:DSH 只给了 HTTP,没有 PDF 解析、没有 JS 引擎、没有视频协议栈。
 * 本机已经装了全套(requests/bs4/playwright/pdfplumber/fitz/yt_dlp),ffmpeg 也在 PATH,
 * 直接借比重新实现现实。
 *
 * 风险与对策:
 *   - DSH 若是从图形界面启动,进程的 PATH 里可能没有 python。
 *     所以启动时做一次自检,把结果写进 status.json;探不到就整块降级,
 *     普通 HTTP 抓取照常,不会因此崩。
 *   - 每次调用都是独立进程 + 超时;脚本写到临时文件再跑,避免引号转义地狱。
 */

import { spawn } from 'node:child_process'
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

const DEFAULT_TIMEOUT_MS = 60_000

/** 探测结果缓存。 */
let env = null

/** 跑一段 Python,返回 stdout/stderr。 */
function runPython(exe, scriptPath, args = [], timeoutMs = DEFAULT_TIMEOUT_MS) {
  return new Promise((resolve) => {
    let child
    try {
      child = spawn(exe, ['-X', 'utf8', scriptPath, ...args], {
        windowsHide: true,
        env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
      })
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
    })
    child.stderr?.on('data', (d) => {
      stderr += String(d)
    })
    child.on('error', (e) => finish({ ok: false, stdout, stderr, error: String(e.message || e) }))
    child.on('close', (code) => finish({ ok: code === 0, stdout, stderr, code }))
  })
}

/** 把脚本写到临时文件执行,执行完删掉。 */
async function runScript(exe, body, args, timeoutMs) {
  let dir
  try {
    dir = mkdtempSync(path.join(tmpdir(), 'dsh-life-py-'))
    const file = path.join(dir, 'run.py')
    writeFileSync(file, body, 'utf8')
    return await runPython(exe, file, args, timeoutMs)
  } catch (e) {
    return { ok: false, stdout: '', stderr: '', error: String((e && e.message) || e) }
  } finally {
    if (dir) {
      try {
        rmSync(dir, { recursive: true, force: true })
      } catch {
        /* ignore */
      }
    }
  }
}

/** 从输出里找最后一行 JSON。 */
function lastJson(stdout) {
  const lines = String(stdout ?? '')
    .trim()
    .split(/\r?\n/)
    .filter(Boolean)
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim()
    if (!line.startsWith('{')) continue
    try {
      return JSON.parse(line)
    } catch {
      /* 继续往前找 */
    }
  }
  return undefined
}

/**
 * 探测本机 Python 与所需库。只跑一次,结果缓存。
 * @returns {Promise<{ok, exe, version, caps, error?}>}
 */
export async function detectPython(options = {}) {
  if (env && !options.force) return env

  const probe = `
import json, sys
caps = {}
def has(m):
    try:
        __import__(m); return True
    except Exception:
        return False
caps["pdf"] = has("fitz") or has("pdfplumber")
caps["pdf_engine"] = "fitz" if has("fitz") else ("pdfplumber" if has("pdfplumber") else "")
caps["playwright"] = has("playwright")
caps["ytdlp"] = has("yt_dlp")
print(json.dumps({"ok": True, "version": sys.version.split()[0], "caps": caps}))
`
  const candidates = options.candidates ?? ['python', 'python3', 'py']
  for (const exe of candidates) {
    const r = await runScript(exe, probe, [], 20_000)
    const j = lastJson(r.stdout)
    if (j && j.ok) {
      env = { ok: true, exe, version: j.version, caps: j.caps }
      return env
    }
  }
  env = { ok: false, exe: null, version: null, caps: { pdf: false, playwright: false, ytdlp: false }, error: 'no usable python found' }
  return env
}

/** 清缓存(测试用)。 */
export function resetPythonEnv() {
  env = null
}

const PDF_SCRIPT = `
import json, sys, os, tempfile
target = sys.argv[1]
is_url = target.lower().startswith("http")
path = target
tmp = None
out = {"ok": False}
try:
    if is_url:
        import requests
        r = requests.get(target, timeout=60, headers={
            "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124.0 Safari/537.36",
            "accept": "application/pdf,*/*",
        })
        if r.status_code >= 400:
            print(json.dumps({"ok": False, "error": "download http %d" % r.status_code}))
            sys.exit(0)
        fd, tmp = tempfile.mkstemp(suffix=".pdf")
        os.close(fd)
        with open(tmp, "wb") as fh:
            fh.write(r.content)
        path = tmp
        out["downloadBytes"] = len(r.content)

    text = None
    try:
        import fitz
        doc = fitz.open(path)
        parts = []
        for i, page in enumerate(doc):
            if i >= 80:
                break
            parts.append(page.get_text())
        text = "\\n".join(parts)
        out.update({"ok": True, "engine": "pymupdf", "pages": min(len(doc), 80)})
    except Exception as e:
        try:
            import pdfplumber
            parts = []
            with pdfplumber.open(path) as pdf:
                for i, page in enumerate(pdf.pages):
                    if i >= 80:
                        break
                    parts.append(page.extract_text() or "")
            text = "\\n".join(parts)
            out.update({"ok": True, "engine": "pdfplumber", "pages": len(parts)})
        except Exception as e2:
            out = {"ok": False, "error": "fitz: %s; pdfplumber: %s" % (e, e2)}

    if out.get("ok") and text is not None:
        out["text"] = text
except Exception as e:
    out = {"ok": False, "error": str(e)[:400]}
finally:
    if tmp:
        try:
            os.remove(tmp)
        except Exception:
            pass
print(json.dumps(out))
`

/**
 * 从 PDF 抽正文。target 可以是本地路径,也可以是 http(s) 网址。
 *
 * 网址这一路交给 Python 的 requests 下载,不用 Node 的 fetch ——
 * 实测 Node fetch 到 arxiv.org/pdf 会超时,而同一时刻 curl 一秒就下来了。
 * 让下载和解析待在同一个进程里,少一跳、少一处失败点。
 *
 * @returns {Promise<{ok, engine?, pages?, text?, downloadBytes?, error?}>}
 */
export async function extractPdfText(target, options = {}) {
  const e = await detectPython()
  if (!e.ok || !e.caps.pdf) return { ok: false, error: 'pdf capability unavailable' }
  const r = await runScript(e.exe, PDF_SCRIPT, [target], options.timeoutMs ?? 120_000)
  const j = lastJson(r.stdout)
  if (!j) return { ok: false, error: 'pdf extraction produced no output: ' + String(r.stderr).slice(0, 200) }
  if (j.ok && typeof j.text === 'string') j.text = j.text.slice(0, 400_000)
  return j
}

/** 从网址抓 PDF 并抽正文。 */
export async function pdfFromUrl(url, options = {}) {
  return extractPdfText(url, options)
}

const RENDER_SCRIPT = `
import json, sys
url = sys.argv[1]
UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36"
out = {"ok": False}
try:
    from playwright.sync_api import sync_playwright
    with sync_playwright() as p:
        b = p.chromium.launch(headless=True, args=["--no-sandbox", "--disable-dev-shm-usage"])
        pg = b.new_page(user_agent=UA, locale="zh-CN")
        pg.goto(url, wait_until="domcontentloaded", timeout=30000)
        pg.wait_for_timeout(2500)
        title = pg.title()
        text = pg.inner_text("body")
        b.close()
    out = {"ok": True, "title": title, "text": text}
except Exception as e:
    out = {"ok": False, "error": str(e)[:400]}
print(json.dumps(out))
`

/**
 * 用无头浏览器渲染一个页面,拿渲染后的正文。
 * 用于需要 JavaScript 的站点(直连 HTML 只有空壳)。
 */
export async function renderWithPlaywright(url, options = {}) {
  const e = await detectPython()
  if (!e.ok || !e.caps.playwright) return { ok: false, error: 'playwright unavailable' }
  const r = await runScript(e.exe, RENDER_SCRIPT, [url], options.timeoutMs ?? 75_000)
  const j = lastJson(r.stdout)
  if (!j) return { ok: false, error: 'render produced no output: ' + String(r.stderr).slice(0, 200) }
  if (j.ok && typeof j.text === 'string') j.text = j.text.slice(0, 400_000)
  return j
}

const VIDEO_SCRIPT = `
import json, sys, os, glob
url = sys.argv[1]
workdir = sys.argv[2]
out = {"ok": False}
try:
    import yt_dlp
    opts = {
        "skip_download": True,
        "quiet": True,
        "no_warnings": True,
        "writesubtitles": True,
        "writeautomaticsub": True,
        "subtitleslangs": ["zh-Hans", "zh-CN", "zh", "en"],
        "subtitlesformat": "vtt",
        "outtmpl": os.path.join(workdir, "%(id)s.%(ext)s"),
    }
    with yt_dlp.YoutubeDL(opts) as ydl:
        info = ydl.extract_info(url, download=True)

    subs = []
    for f in glob.glob(os.path.join(workdir, "*.vtt")):
        with open(f, "r", encoding="utf-8", errors="replace") as fh:
            subs.append(fh.read())

    def vtt_to_text(vtt):
        lines = []
        for line in vtt.splitlines():
            s = line.strip()
            if not s or s == "WEBVTT" or "-->" in s or s.isdigit():
                continue
            if s.startswith("NOTE") or s.startswith("Kind:") or s.startswith("Language:"):
                continue
            lines.append(s)
        seen, dedup = None, []
        for s in lines:
            if s != seen:
                dedup.append(s)
                seen = s
        return " ".join(dedup)

    text = "\\n\\n".join(vtt_to_text(v)[:200000] for v in subs)
    out = {
        "ok": True,
        "title": info.get("title") or "",
        "uploader": info.get("uploader") or "",
        "duration": info.get("duration") or 0,
        "description": (info.get("description") or "")[:4000],
        "subtitles": text[:200000],
        "subtitleFiles": len(subs),
    }
except Exception as e:
    out = {"ok": False, "error": str(e)[:400]}
print(json.dumps(out))
`

/**
 * 取公开视频的元信息与字幕。
 * 需要 yt-dlp;没有字幕时 ok 仍为 true,但 subtitles 为空。
 */
export async function videoSubtitles(url, options = {}) {
  const e = await detectPython()
  if (!e.ok || !e.caps.ytdlp) return { ok: false, error: 'yt-dlp unavailable' }
  let dir
  try {
    dir = mkdtempSync(path.join(tmpdir(), 'dsh-life-video-'))
    const r = await runScript(e.exe, VIDEO_SCRIPT, [url, dir], options.timeoutMs ?? 120_000)
    const j = lastJson(r.stdout)
    if (!j) return { ok: false, error: 'video probe produced no output: ' + String(r.stderr).slice(0, 200) }
    return j
  } finally {
    if (dir) {
      try {
        rmSync(dir, { recursive: true, force: true })
      } catch {
        /* ignore */
      }
    }
  }
}

/**
 * 用真浏览器开一次搜索页,把结果抽成结构化的。
 *
 * 为什么需要它:tavily 覆盖不到中文小众站和站内搜索,
 * 而写手的提示词又只列了几个"能直接读的站点" —— 两边一夹,
 * 她能碰到的地方就那么几个。这不合理。
 *
 * 实测(2026-12-09),同一个查询"Godot 4 自定义着色器 教程":
 *   bing  14.8 秒,8 条里 6 条是官网首页和下载页 —— 干净但泛,基本没命中要的东西
 *   百度  5.5 秒,8 条全是着色器教程(CSDN / 百度文库 / B站) —— 准,但 URL 是跳转链
 *         (www.baidu.com/link?url=…),要跟随一次才能拿到真实地址;
 *         落在 wenku.baidu.com 的那几条直接 403,那是文库的付费墙,不是反爬
 *   知乎  能打开,但正文就是 40362 反爬拦截页 —— 浏览器救不了它,别指望
 *   ddg   在这台机器超时
 *
 * 所以两个都留,不选一个。bing 的候选能抓,bai 的候选对 —— 合起来才够用。
 * 调用方(webactivity)负责合并去重。
 */
const SEARCH_SCRIPT = `
import json, sys
from urllib.parse import quote
query = sys.argv[1]
engine = sys.argv[2] if len(sys.argv) > 2 else "bing"
want = int(sys.argv[3]) if len(sys.argv) > 3 else 8
UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36"
out = {"ok": False, "engine": engine, "results": [], "pageTitle": ""}
try:
    from playwright.sync_api import sync_playwright
    with sync_playwright() as p:
        b = p.chromium.launch(headless=True, args=["--no-sandbox", "--disable-dev-shm-usage"])
        pg = b.new_page(user_agent=UA, locale="zh-CN", viewport={"width": 1366, "height": 900})
        if engine == "baidu":
            url = "https://www.baidu.com/s?wd=" + quote(query)
        else:
            url = "https://www.bing.com/search?q=" + quote(query) + "&setlang=zh-Hans"
        pg.goto(url, wait_until="domcontentloaded", timeout=45000)
        pg.wait_for_timeout(2200)
        title = ""
        try:
            title = pg.title()
        except Exception:
            pass
        results = []
        body_len = 0
        try:
            body_len = pg.evaluate("document.body ? document.body.innerText.length : 0")
        except Exception:
            pass
        if engine == "baidu":
            for el in pg.query_selector_all("div.result, div.result-op, div.c-container"):
                if len(results) >= want:
                    break
                a = el.query_selector("h3 a")
                if not a:
                    continue
                href = (a.get_attribute("href") or "").strip()
                if not href.startswith("http"):
                    continue
                t = (a.inner_text() or "").strip()
                if not t:
                    continue
                snip = ""
                for sel in ["div.c-abstract", "span.content-right_8Zs40", "div.c-span-last p", "p"]:
                    s = el.query_selector(sel)
                    if s:
                        snip = (s.inner_text() or "").strip()
                        if snip:
                            break
                results.append({"url": href, "title": t[:200], "snippet": snip[:300]})
        else:
            for el in pg.query_selector_all("li.b_algo"):
                if len(results) >= want:
                    break
                a = el.query_selector("h2 a")
                if not a:
                    continue
                href = (a.get_attribute("href") or "").strip()
                if not href.startswith("http"):
                    continue
                if "bing.com" in href or "microsoft.com/en-us/bing" in href:
                    continue
                t = (a.inner_text() or "").strip()
                snip = ""
                for sel in ["div.b_caption p", "p.b_lineclamp2", "p.b_lineclamp3", "p"]:
                    s = el.query_selector(sel)
                    if s:
                        snip = (s.inner_text() or "").strip()
                        if snip:
                            break
                results.append({"url": href, "title": t[:200], "snippet": snip[:300]})
        b.close()

    # 百度的结果是跳转链,跟随一次拿真实地址。
    # 这一步失败不要紧 —— 留着跳转链,抓取阶段用浏览器打开中转页也能过去。
    if engine == "baidu" and results:
        try:
            import requests
            sess = requests.Session()
            sess.headers.update({"user-agent": UA, "referer": "https://www.baidu.com/"})
            for r in results:
                if "baidu.com/link" not in r["url"]:
                    continue
                try:
                    resp = sess.get(r["url"], timeout=8, allow_redirects=True)
                    if resp.url and "baidu.com/link" not in resp.url:
                        r["realUrl"] = resp.url
                        r["status"] = resp.status_code
                except Exception:
                    pass
        except Exception:
            pass

    out = {"ok": bool(results), "engine": engine, "results": results, "pageTitle": title}
    if not results:
        # 空结果要留证据,否则"bing 不行"是一句无法排查的话。
        # 实测 bing 会隔一阵返回一个没有结果节点的页面(3.3 秒就回来了),
        # 那是被限流的特征,不是选择器写错 —— 这两件事要用 bodyLen 分开。
        out["error"] = "empty result list: pageTitle=" + str(title)[:80] + " bodyLen=" + str(body_len)
except Exception as e:
    out = {"ok": False, "engine": engine, "results": [], "error": str(e)[:400]}
print(json.dumps(out, ensure_ascii=False))
`

/**
 * 开浏览器搜一次。
 *
 * @param query 搜索词
 * @param options { engine: 'bing'|'baidu', max: 8, timeoutMs }
 * @returns {Promise<{ok, engine, results: [{url,title,snippet,realUrl?}], error?}>}
 */
export async function browserSearch(query, options = {}) {
  const e = await detectPython()
  if (!e.ok || !e.caps.playwright) return { ok: false, results: [], error: 'playwright unavailable' }
  const q = String(query ?? '').trim()
  if (!q) return { ok: false, results: [], error: 'empty query' }
  const r = await runScript(
    e.exe,
    SEARCH_SCRIPT,
    [q, options.engine ?? 'bing', String(options.max ?? 8)],
    options.timeoutMs ?? 90_000,
  )
  const j = lastJson(r.stdout)
  if (!j) return { ok: false, results: [], error: 'search produced no output: ' + String(r.stderr).slice(0, 200) }
  return j
}

/** 环境是否支持某一档能力。 */
export async function capability(name) {
  const e = await detectPython()
  if (!e.ok) return false
  return Boolean(e.caps?.[name])
}
