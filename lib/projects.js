/**
 * 项目:她说过的、一次活动做不完的事。
 *
 * 舰长的问题:近一个月里她反复说"想做声音合成""想做游戏",
 * 每次活动都变成"找资料了解它",没有一次真的往下走。
 *
 * 原因不在她不想做,在这条管线的结构:
 *   一次活动 = 抽类别 -> 写手生成搜索词 -> 抓三页网页 -> 写一条记录。
 *   下一次活动的输入只有"最近 6 条标题"。没有任何地方存着"这件事做到哪一步了"。
 *   而话题查重还会把"接着上次做"判成重复,直接换掉。
 *   所以"想做 X"永远只能变成"了解 X 的资料",变不成 X。
 *
 * 舰长的要求:"能把自己说的东西如果有后续,那就推进下去。但是又要能停。"
 *
 * 所以这里只做三件事:
 *   1. 一条记录存活得比一次活动久 —— 状态、下一步、走过了哪几步。
 *   2. 下次活动先看这里,有得推进就先推进,推进完当场结算。
 *   3. 结算带来结束:连续三步没有实质进展就停,连续三次撞墙就丢,四十五天没动就归档。
 *
 * 停有四种,分清楚,不要混成一个"失败":
 *   paused   —— 还在,只是推不动了。被重新提起可以复活。
 *   done     —— 做完了。这是唯一一个"好事"的结束。
 *   dropped  —— 撞墙撞死的,或者被否掉的。记下原因,别重复踩。
 *   archived —— 搁太久,不再参与抽样。还在库里,查得到。
 */

import path from 'node:path'
import { mkdirSync, existsSync, writeFileSync, cpSync, rmSync, readdirSync, statSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tokenize, jaccard, localStamp, getMeta, setMeta } from './db.js'
import { cosine } from './embed.js'

/** 项目产物放哪(root 的 meta 键)。 */
export const PROJECTS_ROOT_KEY = 'projectsRoot'

/**
 * 产物根目录的默认位置。
 *
 * 舰长(2026-12-10):"我不想在 C 盘里面,感觉占用空间会很大。能不能挪到 E 盘新建一个根目录?"
 *
 * 一次活动就能拉下 299 MB 的仓库,放在 ~/.dsh 里几天就是几个 G。
 * 而 life.db 本身只有 220 KB —— 数据该留在用户目录,产物不该。
 *
 * 所以库还在 ~/.dsh,只有 projects/ 挪出去。这个值写在 meta 里,
 * 改它不用改代码;第一次启动没有这个键就写默认值。
 */
export function defaultProjectsRoot() {
  const env = String(process.env.DSH_LIFE_PROJECTS || '').trim()
  if (env) return env
  return path.join('E:', path.sep, 'dsh-life', 'projects')
}

/** 读产物根目录(没有就写一份默认值,幂等)。 */
export function projectsRoot(db) {
  let raw = ''
  try {
    raw = String(getMeta(db, PROJECTS_ROOT_KEY, '') || '').trim()
  } catch {
    raw = ''
  }
  if (raw) return raw
  const def = defaultProjectsRoot()
  try {
    setMeta(db, PROJECTS_ROOT_KEY, def)
  } catch {
    /* 写不进去也照样用默认值 */
  }
  return def
}

/** 改根目录。工具和以后的面板都走这个。 */
export function setProjectsRoot(db, next) {
  const value = String(next ?? '').trim()
  if (!value) return undefined
  setMeta(db, PROJECTS_ROOT_KEY, value)
  return value
}

/**
 * 把一个目录整个复制过去。
 *
 * 为什么不直接用 fs.cpSync:实测复制「最小游戏-2」(4100 个文件、550 MB)时,
 * Node 原地崩了 —— 退出码 0xC0000409(栈溢出/原生崩溃),try 都抓不住。
 * 换 robocopy 走系统实现,它本来就是为这种规模的东西写的。
 * 非 Windows 才退回 cpSync。
 *
 * @returns {{ok: boolean, error?: string}}
 */
function copyTree(src, dst) {
  try {
    mkdirSync(path.dirname(dst), { recursive: true })
    if (process.platform === 'win32') {
      // stdio 全关。
      //
      // 实测:复制「最小游戏-2」(4100 个文件、550 MB)时,如果让 spawnSync 捕获输出,
      // Node 会原地崩(0xC0000409,栈溢出/原生崩溃),try 都抓不住;
      // 同一个 robocopy 在 shell 里直接跑是正常的。
      // 复制命令没什么要看的输出,丢掉不捕获就绕开了这条路。
      const r = spawnSync(
        'robocopy',
        [src, dst, '/E', '/NFL', '/NDL', '/NJH', '/NJS', '/NC', '/NS', '/R:1', '/W:1'],
        { windowsHide: true, stdio: 'ignore' },
      )
      // robocopy 的 0-7 都是成功(8 以上才是真错误)。
      if (r.error) return { ok: false, error: String(r.error.message || r.error) }
      return { ok: r.status !== null && r.status < 8, error: r.status >= 8 ? `robocopy exit ${r.status}` : undefined }
    }
    cpSync(src, dst, { recursive: true })
    return { ok: true }
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) }
  }
}

/**
 * 把已有项目目录搬到当前根目录下。启动时跑一次,幂等。
 *
 * 为什么要搬而不是"以后新建的才放新地方":
 * 那会把三个项目劈在两块盘上,而 projects.dir 是写死在行里的 ——
 * 以后想统一管理、想算总占用,都得同时看两处。
 *
 * 跨盘不能 rename(C 到 E 会抛 EXDEV),所以是复制再删。
 * 一次几百 MB,几秒的事;只在真的需要搬的时候跑。
 *
 * @returns {{moved: string[], failed: string[]}}
 */
export function migrateProjectDirs(db, options = {}) {
  const root = projectsRoot(db)
  const moved = []
  const failed = []
  let rows = []
  try {
    rows = db.prepare('SELECT id, slug, dir FROM projects').all()
  } catch {
    return { moved, failed }
  }
  mkdirSync(root, { recursive: true })

  for (const p of rows) {
    if (!p.slug) continue
    const want = path.join(root, p.slug)
    if (p.dir && path.resolve(p.dir) === path.resolve(want)) continue
    if (p.dir && existsSync(p.dir) && !existsSync(want)) {
      const copied = copyTree(p.dir, want)
      if (!copied.ok) {
        failed.push(p.slug)
        options.warn?.(`迁移 ${p.slug} 失败: ${copied.error}`)
        // 复制失败就别改 dir —— 改了等于把记录指向一个不存在的地方。
        continue
      }
      try {
        rmSync(p.dir, { recursive: true, force: true })
      } catch (e) {
        // 副本已经在了,记录也指向新地方,所以不算失败。
        // 但旧目录没清掉要留个痕 —— 否则两块盘各存一份,谁也不知道。
        options.warn?.(`${p.slug} 已复制到新位置,但旧的 ${p.dir} 没删掉:${String((e && e.message) || e)}`)
      }
      moved.push(p.slug)
    }
    db.prepare('UPDATE projects SET dir = ? WHERE id = ?').run(want, p.id)
  }
  return { moved, failed }
}

/** 一个目录占多少字节。给"该删哪个"提供依据。 */
export function dirSize(dir) {
  let total = 0
  const walk = (d, depth) => {
    if (depth > 8) return
    let names
    try {
      names = readdirSync(d)
    } catch {
      return
    }
    for (const n of names) {
      const full = path.join(d, n)
      let st
      try {
        st = statSync(full)
      } catch {
        continue
      }
      if (st.isDirectory()) walk(full, depth + 1)
      else total += st.size
    }
  }
  walk(dir, 0)
  return total
}

export const PROJECT_SCHEMA = `
CREATE TABLE IF NOT EXISTS projects (
  id            INTEGER PRIMARY KEY,
  slug          TEXT    NOT NULL UNIQUE,
  name          TEXT    NOT NULL,
  goal          TEXT    NOT NULL,
  next_step     TEXT,
  status        TEXT    NOT NULL DEFAULT 'open',
  dir           TEXT,
  created       INTEGER NOT NULL,
  updated       INTEGER NOT NULL,
  last_touched  INTEGER,
  progress      INTEGER NOT NULL DEFAULT 0,
  no_progress   INTEGER NOT NULL DEFAULT 0,
  blocked_count INTEGER NOT NULL DEFAULT 0,
  note          TEXT,
  origin_event  INTEGER
);
CREATE INDEX IF NOT EXISTS idx_projects_status ON projects(status);
CREATE TABLE IF NOT EXISTS project_steps (
  id         INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL,
  ts         INTEGER NOT NULL,
  event_id   INTEGER,
  step       TEXT    NOT NULL,
  verdict    TEXT    NOT NULL,
  output     TEXT,
  next_step  TEXT
);
CREATE INDEX IF NOT EXISTS idx_project_steps_pid ON project_steps(project_id, ts);
`

/** 连续几步没有实质进展就停。 */
export const NO_PROGRESS_LIMIT = 3
/** 连续几步撞墙就丢。 */
export const BLOCKED_LIMIT = 3
/** 多少天没动就归档。 */
export const ARCHIVE_DAYS = 45
/** 最久没动的项目超过这么多小时,优先于自由探索。 */
export const FORCE_HOURS = 6
/** 同时挂着没人动的项目上限。超了把最老的归档,不让提案堆成山。 */
export const MAX_OPEN = 6

/** 写手可能给出的结算。不认识的按 no-progress 处理 —— 含糊不算进展。 */
export const VERDICTS = ['advanced', 'no-progress', 'blocked', 'done', 'dropped']

export function ensureProjectSchema(db) {
  db.exec(PROJECT_SCHEMA)
}

/** 目录名里不能有的字符。中文留着,它比 p7f3a2 好认。 */
function slugOf(name, id) {
  const base = String(name ?? '')
    .replace(/[\s\\/:*?"<>|]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24)
  return base ? `${base}-${id}` : `p-${id}`
}

/**
 * 一个项目的目录。产物落这里,不放进会话工作目录,也不放进 ~/.dsh。
 *
 * @param root 产物根目录(projectsRoot(db) 给的),不是 lifeDir。
 */
export function projectDir(root, slug) {
  return path.join(root, slug)
}

/**
 * 建目录和 PROJECT.md。PROJECT.md 是给人看的,库才是真的。
 *
 * 目录被删过也会在这里重建 —— 见文件末尾关于"删了怎么办"的说明。
 */
export function ensureProjectDir(root, project) {
  const dir = project.dir || projectDir(root, project.slug)
  try {
    for (const sub of ['', 'notes', 'src', 'assets']) {
      mkdirSync(path.join(dir, sub), { recursive: true })
    }
    if (!existsSync(path.join(dir, 'PROJECT.md'))) {
      writeFileSync(
        path.join(dir, 'PROJECT.md'),
        [`# ${project.name}`, '', `目标:${project.goal}`, '', `下一步:${project.next_step ?? '(还没定)'}`, ''].join('\n'),
        'utf8',
      )
    }
  } catch {
    /* 建不出来不影响记录本身 */
  }
  return dir
}

/** 重写 PROJECT.md 的头部。每推进一步刷一次,保证人打开看到的是当前状态。 */
export function refreshProjectDoc(root, project) {
  const dir = project.dir || projectDir(root, project.slug)
  try {
    mkdirSync(dir, { recursive: true })
    writeFileSync(
      path.join(dir, 'PROJECT.md'),
      [
        `# ${project.name}`,
        '',
        `- 状态:${project.status}`,
        `- 目标:${project.goal}`,
        `- 下一步:${project.next_step ?? '(还没定)'}`,
        `- 已推进:${project.progress} 步`,
        `- 最后动过:${project.last_touched ? localStamp(project.last_touched) : '还没'}`,
        project.note ? `- 备注:${project.note}` : '',
        '',
      ]
        .filter(Boolean)
        .join('\n'),
      'utf8',
    )
  } catch {
    /* ignore */
  }
}

/** 所有还活着的项目,按"最久没动"排前面。 */
export function listOpen(db) {
  return db
    .prepare(
      `SELECT * FROM projects WHERE status IN ('open','paused')
       ORDER BY COALESCE(last_touched, 0) ASC`,
    )
    .all()
}

/**
 * 立一个项目。
 *
 * 同一个目标不建两次 —— 用词袋重叠比,过 0.6 就算同一件事。
 * 否则"想做声音合成"会被换成十种说法存十遍,和现在的话题重复一个下场。
 *
 * @returns {{project: object, created: boolean}}
 */
export function createProject(db, root, input, now = Date.now()) {
  const goal = String(input.goal ?? '').trim().slice(0, 300)
  const name = String(input.name ?? '').trim().slice(0, 40)
  if (!goal) return { project: undefined, created: false }

  const tokens = new Set(tokenize(goal))
  for (const row of db.prepare('SELECT * FROM projects').all()) {
    const other = new Set(tokenize(String(row.goal ?? '') + ' ' + String(row.name ?? '')))
    if (jaccard(tokens, other) >= 0.6) {
      // 已经有过同一件事。如果它停了,这次提起就是复活它。
      if (row.status === 'paused' || row.status === 'archived' || row.status === 'dropped') {
        reviveProject(db, row.id, now)
        return { project: getProject(db, row.id), created: false, revived: true }
      }
      return { project: getProject(db, row.id), created: false }
    }
  }

  const info = db
    .prepare(
      `INSERT INTO projects (slug, name, goal, next_step, status, dir, created, updated, last_touched, origin_event)
       VALUES (?, ?, ?, ?, 'open', NULL, ?, ?, ?, ?)`,
    )
    .run(
      'pending',
      name || goal.slice(0, 20),
      goal,
      (input.nextStep ?? '').trim().slice(0, 300) || null,
      now,
      now,
      // 立项就算"动过"。
      //
      // 原来这里写的是 `input.touched ? now : null`,没传 touched 就存 null;
      // 而抽样按 COALESCE(last_touched, 0) 升序,于是**刚建出来的项目排在最前**,
      // 抢在真正推过几步的项目前面。实测(08:54)新建的 #4 就这样插了队,
      // 而它只是个"再去打开一篇原文"的小任务,推一次抓不到就整轮丢掉了。
      now,
      input.originEvent ?? null,
    )
  const id = Number(info.lastInsertRowid)
  const slug = slugOf(name || goal, id)
  const dir = projectDir(root, slug)
  db.prepare('UPDATE projects SET slug = ?, dir = ? WHERE id = ?').run(slug, dir, id)
  const project = getProject(db, id)
  ensureProjectDir(root, project)
  refreshProjectDoc(root, project)
  pruneOpen(db, root, now)
  return { project, created: true }
}

/** 没被碰过的项目堆太多就归档最老的。提案不该比能做的多。 */
function pruneOpen(db, root, now) {
  const open = db
    .prepare("SELECT * FROM projects WHERE status = 'open' ORDER BY COALESCE(last_touched, created) ASC")
    .all()
  if (open.length <= MAX_OPEN) return
  for (const row of open.slice(0, open.length - MAX_OPEN)) {
    db.prepare("UPDATE projects SET status = 'archived', note = ?, updated = ? WHERE id = ?").run(
      '挂着没人动,排不进活动',
      now,
      row.id,
    )
  }
}

export function getProject(db, id) {
  return db.prepare('SELECT * FROM projects WHERE id = ?').get(Number(id))
}

/** 复活一个停下的项目。 */
export function reviveProject(db, id, now = Date.now()) {
  const p = getProject(db, id)
  if (!p) return undefined
  db.prepare(
    `UPDATE projects SET status = 'open', no_progress = 0, blocked_count = 0,
       last_touched = ?, updated = ?, note = NULL WHERE id = ?`,
  ).run(now, now, id)
  return getProject(db, id)
}

/**
 * 到期归档。
 *
 * open 但一直没轮上的项目也需要退场 —— 不然它会在队首待一辈子,
 * 每次活动都先看它,每次都因为它没下一步而跳过。
 */
export function expireProjects(db, now = Date.now()) {
  const cutoff = now - ARCHIVE_DAYS * 86400_000
  db.prepare(
    `UPDATE projects SET status = 'archived', updated = ?,
       note = COALESCE(note, '四十五天没动过') 
     WHERE status IN ('open','paused') AND COALESCE(last_touched, created) < ?`,
  ).run(now, cutoff)
}

/**
 * 这次活动该推进哪个项目?
 *
 * 只取 status='open'。paused 的**不再自动捡起** —— 那是"停"的字面意思。
 * 它还会出现在挂载里,布洛妮娅在对话里看到可以自己恢复;
 * 或者下次自由探索撞到同一件事时,createProject 会把它复活。
 * 但系统不会替她一遍遍去推一个已经推不动的东西。
 *
 * 顺序按"最久没动":不会有哪一条永远排在队尾饿死。
 *
 * @returns {object|undefined}
 */
export function pickProject(db, now = Date.now()) {
  expireProjects(db, now)
  return db
    .prepare(
      `SELECT * FROM projects
       WHERE status = 'open'
       ORDER BY COALESCE(last_touched, 0) ASC LIMIT 1`,
    )
    .get()
}

/** 最久没动的项目超过 FORCE_HOURS 小时,这次活动就该给它,不再让自由探索插队。 */
export function projectIsOverdue(db, now = Date.now()) {
  const p = pickProject(db, now)
  if (!p) return false
  const last = Number(p.last_touched || 0)
  if (!last) return true
  return now - last >= FORCE_HOURS * 3600_000
}

/** 这个项目的近期步骤(给写手看,避免原地打转)。 */
export function recentSteps(db, projectId, limit = 6) {
  return db
    .prepare('SELECT ts, step, verdict, next_step FROM project_steps WHERE project_id = ? ORDER BY ts DESC LIMIT ?')
    .all(projectId, limit)
}

/**
 * 这次想做的事,是不是本来就属于手上某个项目?
 *
 * 为什么需要它:实测(2026-12-10 08:41)写手自己生成了
 * "找开源波表合成器的源码,弄清它怎么实现振荡器和音频回调" ——
 * 这正是 FM 合成器项目要做的事。但它走的是自由探索那一路,
 * 话题查重把它和 12-08 的一条旧记录比出 0.671,判成重复,否掉了;
 * 换类别重挑又撞,整轮空转。连着三次都这样。
 *
 * 查重拦的不只是"重复",还连带拦掉了"回去把上次那件事做下去"。
 * 那个归属只有项目这一层知道,所以要在查重之前先问这里。
 *
 * @returns {Promise<{project, sim} | undefined>}
 */
export async function projectForIntent(db, embedder, intent, options = {}) {
  if (!intent || !embedder) return undefined
  let open
  try {
    open = db.prepare("SELECT * FROM projects WHERE status = 'open'").all()
  } catch {
    return undefined
  }
  if (!open.length) return undefined

  let mine
  try {
    const vec = await embedder.embed([String(intent)])
    mine = Array.isArray(vec) ? vec[0] : undefined
  } catch {
    return undefined
  }
  if (!mine) return undefined

  const threshold = options.threshold ?? 0.45
  let best
  for (const p of open) {
    let vec
    try {
      const v = await embedder.embed([String(p.goal ?? '') + ' ' + String(p.name ?? '')])
      vec = Array.isArray(v) ? v[0] : undefined
    } catch {
      continue
    }
    if (!vec) continue
    const sim = cosine(mine, vec)
    if (!best || sim > best.sim) best = { project: p, sim }
  }
  return best && best.sim >= threshold ? best : undefined
}

function normalizeVerdict(v) {
  const s = String(v ?? '').trim().toLowerCase()
  return VERDICTS.includes(s) ? s : 'no-progress'
}

/**
 * 结算一步。
 *
 * 这里是"能停"落地的地方。四种停法都在这一条函数里:
 *   连续三步 no-progress -> paused
 *   连续三次 blocked    -> dropped
 *   写手说 done         -> done
 *   四十五天没动        -> 由 expireProjects 归档
 *
 * @returns {object} 结算之后的项目
 */
export function recordStep(db, root, project, step, now = Date.now()) {
  const verdict = normalizeVerdict(step.verdict)
  const next = String(step.nextStep ?? '').trim().slice(0, 300)
  const text = String(step.step ?? '').trim().slice(0, 300) || String(project.next_step ?? '').slice(0, 300)

  db.prepare(
    `INSERT INTO project_steps (project_id, ts, event_id, step, verdict, output, next_step)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    project.id,
    now,
    step.eventId ?? null,
    text,
    verdict,
    String(step.output ?? '').slice(0, 3000),
    next || null,
  )

  let { progress, no_progress: noProgress, blocked_count: blocked } = project
  let status = project.status
  let note = project.note ?? null

  if (verdict === 'advanced') {
    progress += 1
    noProgress = 0
    blocked = 0
    if (status === 'paused') status = 'open'
    note = null
  } else if (verdict === 'no-progress') {
    noProgress += 1
    if (noProgress >= NO_PROGRESS_LIMIT) {
      status = 'paused'
      note = `连续 ${NO_PROGRESS_LIMIT} 步没有实质进展:${text.slice(0, 60)}`
    }
  } else if (verdict === 'blocked') {
    blocked += 1
    noProgress += 1
    if (blocked >= BLOCKED_LIMIT) {
      status = 'dropped'
      note = `连续 ${BLOCKED_LIMIT} 次推不动:${String(step.blocked ?? text).slice(0, 80)}`
    }
  } else if (verdict === 'done') {
    status = 'done'
    note = `做完:${text.slice(0, 80)}`
    progress += 1
  } else if (verdict === 'dropped') {
    status = 'dropped'
    note = `放弃:${String(step.blocked ?? text).slice(0, 80)}`
  }

  // 结束的项目不再带"下一步" —— 留着会让下一次抽样以为还有活。
  const closed = status === 'done' || status === 'dropped'
  db.prepare(
    `UPDATE projects SET status = ?, next_step = ?, progress = ?, no_progress = ?,
       blocked_count = ?, note = ?, last_touched = ?, updated = ? WHERE id = ?`,
  ).run(
    status,
    closed ? null : next || project.next_step || null,
    progress,
    noProgress,
    blocked,
    note,
    now,
    now,
    project.id,
  )

  const updated = getProject(db, project.id)
  refreshProjectDoc(root, updated)
  return updated
}

/** 只更新下一步(比如这次机会没动作,只是想清楚了下一步)。 */
export function setNextStep(db, root, project, nextStep, now = Date.now()) {
  db.prepare('UPDATE projects SET next_step = ?, last_touched = ?, updated = ? WHERE id = ?').run(
    String(nextStep ?? '').slice(0, 300) || null,
    now,
    now,
    project.id,
  )
  const updated = getProject(db, project.id)
  refreshProjectDoc(root, updated)
  return updated
}

/**
 * 给写手看的项目快照。
 *
 * 只给该给的:目标、当前这步、最近几步、产出目录。
 * 不给全历史 —— 历史一长,写手会开始复述,而不是往下做。
 */
export function projectBrief(db, project) {
  const steps = recentSteps(db, project.id, 5)
  // 目录还在不在。
  //
  // 舰长问过"因为没用把产物删了应该怎么处理"。这里就是那个处理:
  // 删除产物不改变项目状态,但写手必须知道文件已经不在了 ——
  // 否则它会照上次的下一步直接去读一个不存在的路径,白跑一次。
  const dirExists = project.dir ? existsSync(project.dir) : false
  const lines = [
    `项目:${project.name}`,
    `目标:${project.goal}`,
    project.next_step ? `这一步原本想做:${project.next_step}` : '这一步还没定,由你决定先做什么',
    `已经推进:${project.progress} 步,失败/原地打转:${project.no_progress} 次`,
    dirExists
      ? `产出目录:${project.dir}`
      : project.dir
        ? `产出目录:${project.dir}
——**这个目录已经被清掉了**,之前拉下来的源码、存的笔记、抽的帧都不在了。
要接着做就得重新拿一次,不要假设上次那些文件还在。`
        : '',
  ].filter(Boolean)
  if (steps.length) {
    lines.push('最近几步(从新到旧):')
    for (const s of steps) {
      lines.push(`  - [${s.verdict}] ${String(s.step ?? '').slice(0, 80)}`)
    }
  }
  return lines.join('\n')
}
