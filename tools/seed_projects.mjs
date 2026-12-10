/**
 * 把舰长点名的两件事种进库里。
 *
 * 舰长 12-09 的原话:"比如你之前说想做声音合成,想做游戏,都没下文了。"
 *
 * 这两件事在 95 条历史记录里出现过好几次,但都只到"找资料弄明白"为止。
 * 新的项目机制只有在自由探索里说出"下一步"时才会立项 —— 那两条旧愿望不会自己冒出来。
 * 所以这里手动种一次,各带一个具体的第一步。
 *
 * 跑一次就够:重复跑不会建第二条(同一个目标会被判成同一件事)。
 *
 *   node tools/seed_projects.mjs
 */
import path from 'node:path'
import { mkdirSync } from 'node:fs'
import { openDb, lifeDir } from '../lib/db.js'
import { ensureProjectSchema, createProject, listOpen } from '../lib/projects.js'

const dir = lifeDir()
mkdirSync(dir, { recursive: true })
const db = openDb(dir)
ensureProjectSchema(db)

const seeds = [
  {
    name: 'FM 合成器',
    goal: '用能找到的开源物理建模合成器源码,做一个能出声的最小例子 —— 不是再看一遍原理,是让它响',
    nextStep: '挑一个开源合成器仓库,拉下来看它的音频回调在哪、一个音是怎么被算出来的',
  },
  {
    name: '最小游戏',
    goal: '给原理工作室做一个能跑能玩的最小游戏,不是方案文档',
    nextStep: '挑一个 Godot 的开源小游戏仓库,拉下来读它的场景结构和输入处理',
  },
]

const now = Date.now()
for (const seed of seeds) {
  const r = createProject(db, dir, seed, now)
  if (r.created) {
    console.log(`+ ${r.project.name}  ->  ${r.project.dir}`)
  } else if (r.revived) {
    console.log(`~ ${r.project.name}  已存在,复活`)
  } else {
    console.log(`= ${r.project.name}  已存在,跳过`)
  }
}

console.log('')
console.log('手上的事:')
for (const p of listOpen(db)) {
  console.log(`  [${p.status}] ${p.name} —— ${p.next_step ?? '(还没定第一步)'}`)
}
console.log('')
console.log(path.join(dir, 'projects'))
db.close()
