/**
 * 看和改她手上的项目。
 *
 *   node tools/projects.mjs                    列出来(带占用和目录状态)
 *   node tools/projects.mjs root               看在哪儿
 *   node tools/projects.mjs move E:\other\dir  改根目录并把已有项目搬过去
 *   node tools/projects.mjs prune <id>         删掉产物,保留记录
 *   node tools/projects.mjs revive <id>        把停掉的捡回来
 *   node tools/projects.mjs drop <id>          告诉她别做了
 *   node tools/projects.mjs done <id>          标成做完
 *
 * ## 删掉产物和"不做了"是两件事
 *
 * 直接删目录不会改变项目状态 —— 库里那条还在,下次推进会照旧挑中它,
 * 只是产出目录会被重新建成空的。这是故意的:清空间不该等于把一件还没做完的事判死。
 *
 * 想让它真的停,用 drop。想告诉它"这东西没用"但还想留个念想,也用 drop,
 * 原因写在 note 里。想清空间又继续做,用 prune。
 */
import path from 'node:path'
import { rmSync, existsSync } from 'node:fs'
import { openDb, lifeDir, localStamp } from '../lib/db.js'
import {
  ensureProjectSchema,
  projectsRoot,
  setProjectsRoot,
  migrateProjectDirs,
  listOpen,
  getProject,
  dirSize,
} from '../lib/projects.js'

const dir = lifeDir()
const db = openDb(dir)
ensureProjectSchema(db)

const [action, arg] = process.argv.slice(2)
const id = Number(arg)

function humanBytes(n) {
  if (n > 1024 * 1024 * 1024) return (n / 1024 / 1024 / 1024).toFixed(2) + ' GB'
  if (n > 1024 * 1024) return (n / 1024 / 1024).toFixed(1) + ' MB'
  return Math.round(n / 1024) + ' KB'
}

function show() {
  const root = projectsRoot(db)
  console.log(`根目录:${root}`)
  console.log('')
  const rows = db
    .prepare(
      `SELECT * FROM projects
       ORDER BY CASE status WHEN 'open' THEN 0 WHEN 'paused' THEN 1 ELSE 2 END,
                COALESCE(last_touched, 0) DESC`,
    )
    .all()
  if (!rows.length) {
    console.log('(还没有项目)')
    return
  }
  let total = 0
  for (const p of rows) {
    const onDisk = p.dir && existsSync(p.dir)
    const size = onDisk ? dirSize(p.dir) : 0
    total += size
    const when = p.last_touched ? localStamp(p.last_touched).slice(0, 16) : '还没动过'
    console.log(`#${p.id}  [${p.status}] ${p.name}   ${onDisk ? humanBytes(size) : '(目录不在)'}`)
    console.log(`     目标:${p.goal}`)
    console.log(`     下一步:${p.next_step ?? '(没定)'}`)
    console.log(`     走过 ${p.progress} 步 / 无进展 ${p.no_progress} / 撞墙 ${p.blocked_count} · ${when}`)
    if (p.note) console.log(`     备注:${p.note}`)
    console.log(`     目录:${p.dir ?? '(没建)'}`)
    console.log('')
  }
  console.log(`合计:${humanBytes(total)}`)
}

if (!action) {
  show()
  db.close()
  process.exit(0)
}

if (action === 'root') {
  console.log(projectsRoot(db))
  db.close()
  process.exit(0)
}

if (action === 'move') {
  if (!arg) {
    console.error('给一个目标目录,比如 move E:\\dsh-life\\projects')
    process.exit(1)
  }
  const from = projectsRoot(db)
  setProjectsRoot(db, arg)
  const r = migrateProjectDirs(db, { warn: (m) => console.error('  ' + m) })
  console.log(`根目录:${from}`)
  console.log(`     -> ${arg}`)
  console.log(r.moved.length ? `搬了 ${r.moved.length} 个:${r.moved.join(', ')}` : '没有要搬的')
  if (r.failed.length) console.log(`失败 ${r.failed.length} 个:${r.failed.join(', ')}(记录没改,还在原处)`)
  db.close()
  process.exit(0)
}

if (!Number.isFinite(id)) {
  console.error('要给项目编号,先不带参数跑一次看看有哪些')
  process.exit(1)
}
const p = getProject(db, id)
if (!p) {
  console.error(`没有 #${id}`)
  process.exit(1)
}

const now = Date.now()

if (action === 'prune') {
  if (!p.dir || !existsSync(p.dir)) {
    console.log(`${p.name} 的目录本来就不在,没什么可删的`)
    db.close()
    process.exit(0)
  }
  const size = dirSize(p.dir)
  rmSync(p.dir, { recursive: true, force: true })
  db.prepare("UPDATE projects SET note = ?, updated = ? WHERE id = ?").run(
    `产物已清空(${humanBytes(size)}),记录保留`,
    now,
    id,
  )
  console.log(`prune: ${p.name} 删掉 ${humanBytes(size)},记录还在`)
  if (p.next_step) {
    console.log(`  下一步还是:「${p.next_step}」`)
    console.log('  如果那一步要读具体文件,下次会先失败一次 —— 因为文件没了,得重新拉。')
  }
  db.close()
  process.exit(0)
}

if (action === 'revive') {
  db.prepare(
    "UPDATE projects SET status = 'open', no_progress = 0, blocked_count = 0, note = NULL, last_touched = ?, updated = ? WHERE id = ?",
  ).run(now, now, id)
  console.log(`revive: ${p.name} 回到 open`)
} else if (action === 'drop') {
  db.prepare("UPDATE projects SET status = 'dropped', next_step = NULL, note = '舰长说别做了', updated = ? WHERE id = ?").run(
    now,
    id,
  )
  console.log(`drop: ${p.name}`)
  console.log(`  产物还在:${p.dir ?? '(没建)'} —— 想清空间另跑 prune ${id}`)
} else if (action === 'done') {
  db.prepare("UPDATE projects SET status = 'done', next_step = NULL, note = '舰长标的做完', updated = ? WHERE id = ?").run(
    now,
    id,
  )
  console.log(`done: ${p.name}`)
} else {
  console.error('只认识 root / move / prune / revive / drop / done')
  process.exit(1)
}
db.close()
