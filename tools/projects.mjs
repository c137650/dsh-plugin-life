/**
 * 看和改她手上的项目。
 *
 *   node tools/projects.mjs                  列出来
 *   node tools/projects.mjs revive <id>      把一个停掉的捡回来
 *   node tools/projects.mjs drop <id>        告诉她别做了
 *   node tools/projects.mjs done <id>        标成做完
 *
 * 改的是 status 和 note,不删记录 —— 做过什么不该被抹掉,
 * 只是不该再占活动名额。
 */
import { openDb, lifeDir, localStamp } from '../lib/db.js'
import { ensureProjectSchema, listOpen, getProject, projectDir } from '../lib/projects.js'
import path from 'node:path'

const dir = lifeDir()
const db = openDb(dir)
ensureProjectSchema(db)

const [action, rawId] = process.argv.slice(2)
const id = Number(rawId)

function show() {
  const rows = db
    .prepare('SELECT * FROM projects ORDER BY CASE status WHEN \'open\' THEN 0 WHEN \'paused\' THEN 1 ELSE 2 END, COALESCE(last_touched,0) DESC')
    .all()
  if (!rows.length) {
    console.log('(还没有项目)')
    return
  }
  for (const p of rows) {
    const when = p.last_touched ? localStamp(p.last_touched).slice(0, 16) : '还没动过'
    console.log(`#${p.id}  [${p.status}] ${p.name}`)
    console.log(`     目标:${p.goal}`)
    console.log(`     下一步:${p.next_step ?? '(没定)'}`)
    console.log(`     走过 ${p.progress} 步 / 无进展 ${p.no_progress} / 撞墙 ${p.blocked_count} · ${when}`)
    if (p.note) console.log(`     备注:${p.note}`)
    console.log(`     目录:${p.dir}`)
    console.log('')
  }
}

if (!action) {
  show()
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
if (action === 'revive') {
  db.prepare("UPDATE projects SET status = 'open', no_progress = 0, blocked_count = 0, note = NULL, last_touched = ?, updated = ? WHERE id = ?").run(now, now, id)
  console.log(`revive: ${p.name} 回到 open`)
} else if (action === 'drop') {
  db.prepare("UPDATE projects SET status = 'dropped', next_step = NULL, note = '舰长说别做了', updated = ? WHERE id = ?").run(now, id)
  console.log(`drop: ${p.name}`)
} else if (action === 'done') {
  db.prepare("UPDATE projects SET status = 'done', next_step = NULL, note = '舰长标的做完', updated = ? WHERE id = ?").run(now, id)
  console.log(`done: ${p.name}`)
} else {
  console.error('只认识 revive / drop / done')
  process.exit(1)
}
db.close()
