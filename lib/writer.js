/**
 * LLM 写手。
 *
 * 舰长的分工要求:
 *   "产生行为模式和向数据库写入数据的时候挂载真理之律者人格"
 *
 * 写手分两个职责,分别在不同时间发生:
 *
 *   composeTask(...)     执行**之前** —— 决定此刻要去网上看什么。
 *   composeFeeling(...)  执行**之后** —— 根据真实抓到的材料写记录并打分。
 *
 * ## 人格怎么进来(2026-10-27 重写)
 *
 * 以前是"手写一段记录指令 + 一份人格摘要",结果舰长一眼看出来:
 * **不像布洛妮娅自己写的,像第三方在模仿。** 这个判断是对的,而且原因在结构上:
 *
 *   1. 它就是一次独立的 llm.stream 调用,system prompt 是那段手写指令,
 *      **不是**会话里那份人格 —— 所以确实是别人在照着她的语气写日记。
 *   2. 人格摘要里塞了 "P3--Sentences you may prefer to use" 那 12 句现成台词。
 *      把可引用的话列给模型,等于让它照着腔调抄,而不是自己想。
 *   3. 摘要要求"第一人称",而人格本身写着 "Must reply in the third person '布洛妮娅'"。
 *      两种口径同时发出去,出来的是杂交语气。
 *   4. "允许提到身体是什么状态"在鼓励编造 —— 材料里没有"屏幕亮度""眼睛发涩",
 *      那是模型为了显得具体而补的。
 *
 * 现在改为:system prompt 直接用 persona.js 的 buildSystemPrompt(),
 * 与会话里的布洛妮娅**是同一份**(逐字对齐 masterprompt 的 renderPersona)。
 * 指令全部移到 user 消息,不再提供现成台词,人称跟人格自己的规则走,
 * 并明确要求"只写材料里有的"。
 */

import { callText } from './model.js'
import { buildSystemPrompt } from './persona.js'
import { loadPrompt, render } from './prompts.js'

// 兜底文本:prompts/*.md 缺失时用这一份。
// 正常情况下永远是 md 文件说了算 —— 这两份只是"文件被删了也不至于不工作"。
const TASK_FALLBACK =
  '【这一次的任务】\n决定你此刻要去网上看什么。产出是可执行的检索目标,不是散文。\n\n' +
  '现在是 {{CLOCK}}。\n此刻想做的事:「{{CATEGORY}}」。\n{{AVOID}}\n\n' +
  '要求:只输出 JSON,含 intent / searchQuery / urls / proposeNewCategory 四个字段。'

const FEELING_FALLBACK =
  '【这一次的任务】\n把刚才做完的事记下来。这是你自己的记录,不是替舰长办的事。\n\n' +
  '本来想做的事:{{TASK}}\n\n' +
  '要求:只输出 JSON,含 summary / detail / feeling / interesting / important / reason 六个字段。' +
  '另外如果有明确的后续(next),一并给出。'

const PROJECT_STEP_FALLBACK =
  '【这一次的任务】\n接着手上那个项目往下走一步。\n\n{{PROJECT}}\n\n' +
  '现在是 {{CLOCK}}。\n\n' +
  '要求:一步是一个能交代清楚的结果,不是一次读取。只输出 JSON,含 step / collect / searchQuery / urls / nextStep;collect 最多三个。'

const PROJECT_REPORT_FALLBACK =
  '【这一次的任务】\n这一步做完了。记账,然后决定这个项目接下来怎么办。\n\n{{PROJECT}}\n\n' +
  '本来这一步要做:{{STEP}}\n\n' +
  '要求:只输出 JSON,含 verdict / summary / detail / feeling / nextStep / blocked / interesting / important。'

/** 从 LLM 响应里抠出 JSON(容忍 ```json 包裹和前后废话)。 */
export function extractJson(text) {
  if (!text) return undefined
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/)
  const body = fenced ? fenced[1] : text
  const start = body.indexOf('{')
  if (start < 0) return undefined
  let depth = 0
  let inString = false
  let escape = false
  for (let i = start; i < body.length; i++) {
    const ch = body[i]
    if (escape) { escape = false; continue }
    if (ch === '\\') { escape = true; continue }
    if (ch === '"') { inString = !inString; continue }
    if (inString) continue
    if (ch === '{') depth++
    else if (ch === '}') {
      depth--
      if (depth === 0) {
        try {
          return JSON.parse(body.slice(start, i + 1))
        } catch {
          return undefined
        }
      }
    }
  }
  return undefined
}

/**
 * 第一步:决定"现在要去网上看什么"(执行之前)。
 *
 * 人格参与的方式:决定她此刻会被什么吸引、怎么框定这件事。
 *
 * 产出的不再是"给执行者的自然语言指令",而是**可执行的目标**:
 * 一个搜索词,或者一组具体的 URL。因为真正执行的是插件自己
 * (只用 ctx.web 的 search / fetch),没有会自己理解长句子指令的执行者。
 *
 * @param input { persona, category, categoryLabel, recentTitles, clockText, userProfile }
 * @returns {Promise<{intent, searchQuery?, urls?, proposeNewCategory?}>}
 */
export async function composeTask(ctx, route, input) {
  // system 就是会话里那份人格,一字不改。任务说明全部放到 user 里。
  const system = buildSystemPrompt(input.persona?.text)

  // 任务说明从 prompts/writer-task.md 读 —— 改它不用改代码,也不用重启。
  const user = render(loadPrompt('writer-task', TASK_FALLBACK), {
    CLOCK: input.clockText,
    CATEGORY: input.categoryLabel,
    RECENT: input.recentTitles?.length
      ? `最近做过的事(不要重复):${input.recentTitles.slice(0, 6).join(' / ')}`
      : '',
    PROFILE: input.userProfile ? `你的偏好:\n${input.userProfile.slice(0, 600)}` : '',
    // 话题查重命中后重挑时用:把刚刚判定为"重复"的那几个方向明说出来。
    AVOID: input.avoidIntents?.length
      ? [
          '这几个方向最近已经做过了,这次换一个**完全不同的**方向,不要换个说法接着做同一件事:',
          ...input.avoidIntents.slice(0, 4).map((s) => `- ${String(s).slice(0, 60)}`),
        ].join('\n')
      : '',
  })
    .split('\n')
    .filter((line) => line.trim() !== '')
    .join('\n')

  const messages = [
    { role: 'system', content: [{ type: 'text', text: system }] },
    { role: 'user', content: [{ type: 'text', text: user }] },
  ]

  const call = await callText(ctx, route, messages, { maxTokens: 900 }, input.breaker)
  if (!call.ok) {
    if (call.skipped) ctx.logger?.info?.('dsh-plugin-life: composeTask skipped (quota breaker open)')
    else ctx.logger?.warn?.('dsh-plugin-life: composeTask failed: ' + call.error)
    return undefined
  }

  const parsed = extractJson(call.text)
  if (!parsed) return undefined

  const searchQuery = typeof parsed.searchQuery === 'string' ? parsed.searchQuery.trim().slice(0, 200) : ''
  const urls = Array.isArray(parsed.urls)
    ? parsed.urls.filter((u) => typeof u === 'string' && /^https?:\/\//i.test(u.trim())).map((u) => u.trim()).slice(0, 3)
    : []
  if (!searchQuery && !urls.length) return undefined

  return {
    intent: typeof parsed.intent === 'string' ? parsed.intent.trim().slice(0, 200) : searchQuery || urls[0],
    searchQuery: searchQuery || undefined,
    urls: urls.length ? urls : undefined,
    proposeNewCategory:
      typeof parsed.proposeNewCategory === 'string' ? parsed.proposeNewCategory.slice(0, 20) : undefined,
  }
}

/**
 * 第二步:根据实际发生的事写感受并打分(执行之后)。
 *
 * 这是人格唯一真正"上场"的地方:声音、锚点、以及这件事对她意味着什么。
 *
 * @param input { persona, task, output, trace, category, userProfile, recentTitles }
 * @returns {Promise<{summary, detail, feeling, interest, importance, reason}>}
 */
export async function composeFeeling(ctx, route, input) {
  // system 就是会话里那份人格,一字不改 —— 写出来的东西才真的是她写的。
  const system = buildSystemPrompt(input.persona?.text)

  // 模板在 prompts/writer-feeling.md —— 这是人格真正上场的地方。
  const user = render(loadPrompt('writer-feeling', FEELING_FALLBACK), {
    TASK: input.task,
    OUTPUT: input.output ? `实际发生的事:\n${input.output.slice(0, 1500)}` : '',
    EVIDENCE: input.evidence ? `真实抓取到的材料:\n${input.evidence.slice(0, 4000)}` : '',
    PROFILE: input.userProfile ? `你的偏好:\n${input.userProfile.slice(0, 500)}` : '',
    RECENT: input.recentTitles?.length
      ? `最近做过的其他事:${input.recentTitles.slice(0, 5).join(' / ')}`
      : '',
  })
    .split('\n')
    .filter((line) => line.trim() !== '')
    .join('\n')

  const messages = [
    { role: 'system', content: [{ type: 'text', text: system }] },
    { role: 'user', content: [{ type: 'text', text: user }] },
  ]

  const call = await callText(ctx, route, messages, { maxTokens: 1400 }, input.breaker)
  if (!call.ok) {
    if (call.skipped) ctx.logger?.info?.('dsh-plugin-life: composeFeeling skipped (quota breaker open)')
    else ctx.logger?.warn?.('dsh-plugin-life: composeFeeling failed: ' + call.error)
    // 拿不到措辞就退化为空,由调用方决定要不要入库(没有 summary 就只用事实兜底)。
    return { summary: '', detail: '', feeling: '', interest: 0.5, importance: 0.5, reason: '', next: '', degraded: true }
  }

  const parsed = extractJson(call.text)
  if (!parsed) {
    return { summary: '', detail: '', feeling: '', interest: 0.5, importance: 0.5, reason: '', next: '', degraded: true }
  }
  const clamp01 = (v) => (typeof v === 'number' && Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : 0.5)
  return {
    summary: typeof parsed.summary === 'string' ? parsed.summary.trim().slice(0, 120) : '',
    detail: typeof parsed.detail === 'string' ? parsed.detail.trim().slice(0, 3000) : '',
    feeling: typeof parsed.feeling === 'string' ? parsed.feeling.slice(0, 2000) : '',
    interest: clamp01(parsed.interesting ?? parsed.interest),
    importance: clamp01(parsed.important ?? parsed.importance),
    reason: typeof parsed.reason === 'string' ? parsed.reason.slice(0, 300) : '',
    // 这件事有没有后续。
    //
    // 舰长:"能把自己说的东西如果有后续,那就推进下去。"
    // 所以"想做声音合成"这种话不能说完就散 —— 这里给它一个落点。
    // 只收一句话的、能动手的;写手写不出具体动作就留空,不硬凑成项目。
    next: typeof parsed.next === 'string' ? parsed.next.trim().slice(0, 200) : '',
  }
}

/**
 * 项目推进:决定这一步做什么(执行之前)。
 *
 * 与 composeTask 的区别:那边是"此刻想了解什么",开放式;
 * 这边有既定目标,要的是**下一步的具体动作**,而且必须是一步能做完了的量。
 * 除此之外还要能指定采集方式 —— 下载仓库、下视频数镜头、存论文原文。
 *
 * @param input { persona, projectBrief, clockText, recentSteps, userProfile }
 * @returns {Promise<{step, collect?, searchQuery?, urls?, nextStep?}>}
 */
export async function composeProjectStep(ctx, route, input) {
  const system = buildSystemPrompt(input.persona?.text)

  const user = render(loadPrompt('writer-project', PROJECT_STEP_FALLBACK), {
    PROJECT: input.projectBrief ?? '',
    CLOCK: input.clockText ?? '',
    RECENT: input.recentTitles?.length
      ? `今天还做过:${input.recentTitles.slice(0, 4).join(' / ')}`
      : '',
    PROFILE: input.userProfile ? `你的偏好:\n${input.userProfile.slice(0, 600)}` : '',
  })
    .split('\n')
    .filter((line) => line.trim() !== '')
    .join('\n')

  const messages = [
    { role: 'system', content: [{ type: 'text', text: system }] },
    { role: 'user', content: [{ type: 'text', text: user }] },
  ]

  const call = await callText(ctx, route, messages, { maxTokens: 700 }, input.breaker)
  if (!call.ok) {
    if (call.skipped) ctx.logger?.info?.('dsh-plugin-life: composeProjectStep skipped (quota breaker open)')
    else ctx.logger?.warn?.('dsh-plugin-life: composeProjectStep failed: ' + call.error)
    return undefined
  }

  const parsed = extractJson(call.text)
  if (!parsed) return undefined

  const step = typeof parsed.step === 'string' ? parsed.step.trim().slice(0, 300) : ''
  const searchQuery = typeof parsed.searchQuery === 'string' ? parsed.searchQuery.trim().slice(0, 200) : ''
  const urls = Array.isArray(parsed.urls)
    ? parsed.urls.filter((u) => typeof u === 'string' && /^https?:\/\//i.test(u.trim())).map((u) => u.trim()).slice(0, 3)
    : []

  // 采集动作要严校验:类型不认识、地址不是 http 的,一律丢掉。
  // 宁可这一步退化成普通检索,也不要拿着一个编出来的地址去跑 git。
  //
  // 一步可以带最多三个。"把某个流程理清"经常要同时看两三个文件,
  // 只给一个文件就只能得出半个结论 —— 这是之前切得碎的一部分原因。
  const collects = []
  const rawList = Array.isArray(parsed.collect) ? parsed.collect : parsed.collect ? [parsed.collect] : []
  for (const raw of rawList.slice(0, 3)) {
    if (!raw || typeof raw !== 'object') continue
    const type = String(raw.type ?? '').trim().toLowerCase()
    const target = String(raw.target ?? '').trim()
    const known = type === 'video' ? 'video-frames' : type
    if (known === 'read') {
      // read 给的是项目里的相对路径,不是网址。
      if (target && !/^https?:\/\//i.test(target) && !target.includes('..')) {
        const path = target.replace(/^\.?\//, '')
        if (!collects.some((c) => c.type === 'read' && c.target === path)) collects.push({ type: 'read', target: path })
      }
    } else if (['clone', 'video-frames', 'pdf'].includes(known) && /^https?:\/\//i.test(target)) {
      if (!collects.some((c) => c.type === known && c.target === target)) collects.push({ type: known, target })
    }
  }

  if (!step) return undefined
  if (!collects.length && !searchQuery && !urls.length) return undefined

  return {
    step,
    collect: collects[0],
    collects: collects.length ? collects : undefined,
    searchQuery: searchQuery || undefined,
    urls: urls.length ? urls : undefined,
    nextStep: typeof parsed.nextStep === 'string' ? parsed.nextStep.trim().slice(0, 300) : '',
  }
}

/**
 * 项目推进:结算这一步(执行之后)。
 *
 * 这里的 verdict 是"能停"的入口。写手永远倾向说"有进展",
 * 所以提示词里把判定标准写成可核对的条件,并且在代码这边
 * 把不认识的值一律当 no-progress —— 含糊不算往前走了。
 *
 * @param input { persona, projectBrief, step, evidence, userProfile }
 */
export async function composeProjectReport(ctx, route, input) {
  const system = buildSystemPrompt(input.persona?.text)

  const user = render(loadPrompt('writer-project-report', PROJECT_REPORT_FALLBACK), {
    PROJECT: input.projectBrief ?? '',
    STEP: input.step ?? '',
    OUTPUT: input.output ? `实际发生的事:\n${input.output.slice(0, 1200)}` : '',
    // 20000 而不是 6000。
    //
    // 实测(08:58):read 把 PluginProcessor.cpp 的 585 行、18930 字节全拿了回来,
    // 但这里只切前 6000 字,写手看到的是"只到 processBlock 开头就断了",
    // 于是它只能确认结构、拿不到那段真正的渲染循环 —— 还得再来一步。
    // 材料给足,它就一步能走完。
    EVIDENCE: input.evidence ? `真实拿到的材料:\n${input.evidence.slice(0, 20000)}` : '',
    PROFILE: input.userProfile ? `你的偏好:\n${input.userProfile.slice(0, 500)}` : '',
  })
    .split('\n')
    .filter((line) => line.trim() !== '')
    .join('\n')

  const messages = [
    { role: 'system', content: [{ type: 'text', text: system }] },
    { role: 'user', content: [{ type: 'text', text: user }] },
  ]

  const call = await callText(ctx, route, messages, { maxTokens: 2200 }, input.breaker)
  let parsed = call.ok ? extractJson(call.text) : undefined
  if (!parsed) {
    // 重试一次。这一步的记录和结算全指望它 ——
    // 上一次实测里它空返回,整步就成了"证据兜底 + no-progress",
    // 等于白跑一次活动。
    ctx.logger?.warn?.('dsh-plugin-life: composeProjectReport 第一次没给出 JSON,重试一次')
    const again = await callText(ctx, route, messages, { maxTokens: 2200 }, input.breaker)
    if (again.ok) parsed = extractJson(again.text)
    if (!again.ok) {
      if (again.skipped) ctx.logger?.info?.('dsh-plugin-life: composeProjectReport skipped (quota breaker open)')
      else ctx.logger?.warn?.('dsh-plugin-life: composeProjectReport failed: ' + again.error)
    }
  }
  const clamp01 = (v) => (typeof v === 'number' && Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : 0.5)
  const degraded = {
    verdict: 'no-progress',
    summary: '',
    detail: '',
    feeling: '',
    nextStep: '',
    blocked: '',
    interest: 0.5,
    importance: 0.5,
    reason: '',
    degraded: true,
  }
  if (!parsed) return degraded

  const verdict = String(parsed.verdict ?? '').trim().toLowerCase()
  return {
    verdict: ['advanced', 'no-progress', 'blocked', 'done', 'dropped'].includes(verdict) ? verdict : 'no-progress',
    summary: typeof parsed.summary === 'string' ? parsed.summary.trim().slice(0, 120) : '',
    detail: typeof parsed.detail === 'string' ? parsed.detail.trim().slice(0, 3000) : '',
    feeling: typeof parsed.feeling === 'string' ? parsed.feeling.slice(0, 2000) : '',
    nextStep: typeof parsed.nextStep === 'string' ? parsed.nextStep.trim().slice(0, 300) : '',
    blocked: typeof parsed.blocked === 'string' ? parsed.blocked.trim().slice(0, 400) : '',
    interest: clamp01(parsed.interesting ?? parsed.interest),
    importance: clamp01(parsed.important ?? parsed.importance),
    reason: typeof parsed.reason === 'string' ? parsed.reason.slice(0, 300) : '',
  }
}
