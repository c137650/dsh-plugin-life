/**
 * 项目生命周期的测试。
 *
 * 要证明的是舰长那句"有后续就推进,但是又要能停":
 *   说了要做 -> 进库 -> 下次活动先推它 -> 推不动的会自己停 -> 停了的不会一直被推
 *
 * 用法: node test/projects.test.mjs
 */
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, rmSync, existsSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import {
  ensureProjectSchema,
  createProject,
  pickProject,
  recordStep,
  getProject,
  reviveProject,
  projectBrief,
  projectIsOverdue,
  NO_PROGRESS_LIMIT,
  BLOCKED_LIMIT,
  FORCE_HOURS,
} from '../lib/projects.js'

let failures = 0
const check = (name, cond, detail = '') => {
  if (cond) console.log('  PASS  ' + name)
  else {
    failures++
    console.log('  FAIL  ' + name + (detail ? '  -> ' + detail : ''))
  }
}

const root = mkdtempSync(path.join(tmpdir(), 'life-projects-test-'))
const db = new DatabaseSync(path.join(root, 'life.db'))
ensureProjectSchema(db)

const t0 = Date.UTC(2026, 0, 1, 9, 0, 0)

console.log('立项')
const made = createProject(db, root, { goal: '用 Rust 写一个能出声的 FM 合成器', name: 'FM 合成器' }, t0)
check('建得出来', made.created === true)
check('目录建好了', existsSync(made.project.dir), made.project.dir)
check('PROJECT.md 写了', existsSync(path.join(made.project.dir, 'PROJECT.md')))
check('初始状态是 open', made.project.status === 'open', made.project.status)

const again = createProject(db, root, { goal: '用 Rust 写一个能出声的 FM 合成器', name: 'FM 合成器' }, t0 + 1000)
check('同一个目标不建第二个', again.created === false && again.project.id === made.project.id)

console.log('\n抽样')
const picked = pickProject(db, t0 + 2000)
check('抽得到', picked && picked.id === made.project.id)
check('还有下一步可写', projectBrief(db, picked).includes('还没定'))

console.log('\n推进')
let p = recordStep(
  db,
  root,
  getProject(db, made.project.id),
  { verdict: 'advanced', step: '把示例工程建起来,跑一遍看有没有声音', nextStep: '换成自己的包络参数' },
  t0 + 3600_000,
)
check('advanced 之后 progress=1', p.progress === 1, String(p.progress))
check('还在 open', p.status === 'open', p.status)
check('下一步写进去了', p.next_step === '换成自己的包络参数', String(p.next_step))

// 六小时内不算逾期,过了才算
check('刚推过不算逾期', projectIsOverdue(db, t0 + 3600_000 + 60_000) === false)
check(
  `超过 ${FORCE_HOURS} 小时算逾期`,
  projectIsOverdue(db, t0 + 3600_000 + FORCE_HOURS * 3600_000 + 1000) === true,
)

console.log('\n推不动会停')
for (let i = 1; i <= NO_PROGRESS_LIMIT; i++) {
  p = recordStep(
    db,
    root,
    getProject(db, made.project.id),
    { verdict: 'no-progress', step: '又把文档看了一遍' },
    t0 + 7200_000 + i * 60_000,
  )
}
check(`连续 ${NO_PROGRESS_LIMIT} 次没进展就 paused`, p.status === 'paused', p.status)
check('停了要留原因', Boolean(p.note), String(p.note))
check('暂停之后不再被抽样', pickProject(db, t0 + 8000_000) === undefined)

console.log('\n复活')
const back = reviveProject(db, made.project.id, t0 + 9000_000)
check('复活回 open', back.status === 'open', back.status)
check('no_progress 清零', back.no_progress === 0, String(back.no_progress))
check('复活之后又抽得到', pickProject(db, t0 + 9000_000)?.id === made.project.id)

console.log('\n撞墙会丢')
for (let i = 1; i <= BLOCKED_LIMIT; i++) {
  p = recordStep(
    db,
    root,
    getProject(db, made.project.id),
    { verdict: 'blocked', step: '要装 64 位工具链', blocked: '本机只有 32 位工具链' },
    t0 + 10_000_000 + i * 60_000,
  )
}
check(`连续 ${BLOCKED_LIMIT} 次 blocked 就 dropped`, p.status === 'dropped', p.status)
check('丢了要留原因', /工具链/.test(String(p.note ?? '')), String(p.note))

console.log('\n做完')
const doneOne = createProject(db, root, { goal: '把上一版的分镜导出成 24fps', name: '分镜导出' }, t0 + 11_000_000)
let d = recordStep(
  db,
  root,
  getProject(db, doneOne.project.id),
  { verdict: 'done', step: '导出了,帧数对上了' },
  t0 + 11_100_000,
)
check('done 之后状态对', d.status === 'done', d.status)
check('做完了不再带下一步', d.next_step === null, String(d.next_step))
check('做完的不会被抽样', (pickProject(db, t0 + 11_200_000) ?? {}).id !== doneOne.project.id)

console.log('\nPROJECT.md 跟着状态走')
const doc = readFileSync(path.join(doneOne.project.dir, 'PROJECT.md'), 'utf8')
check('文档里写着 done', doc.includes('done'), doc.slice(0, 80))

console.log('\n归档')
const old = createProject(db, root, { goal: '做一个三个月前就搁置的东西', name: '旧事' }, t0)
const far = t0 + 60 * 86400_000
check('四十五天没动之后抽不到', (pickProject(db, far) ?? {}).id !== old.project.id)
check('但还在库里', getProject(db, old.project.id).status === 'archived', getProject(db, old.project.id).status)

db.close()
try {
  rmSync(root, { recursive: true, force: true })
} catch {
  /* ignore */
}

console.log('')
if (failures) {
  console.log(`${failures} 项失败`)
  process.exit(1)
}
console.log('全部通过')
