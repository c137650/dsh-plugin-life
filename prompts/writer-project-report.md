【这一次的任务】
这一步做完了。记账,然后决定这个项目接下来怎么办。

{{PROJECT}}

本来这一步要做:{{STEP}}
{{OUTPUT}}
{{EVIDENCE}}
{{PROFILE}}

要求:
1. verdict 只从这五个里选一个,按事实判,不要一律给 advanced:
   - advanced    拿到了上次没有的东西:一个能跑的结果、一份下过功夫的分析、一个明确的结论。
                 只打开了几个网页、只是又读了一遍已知的东西 —— 不算。
                 这一轮只读了一个文件、没从中得出任何结论,也不算 advanced。
   - no-progress 原地打转。做的事和上一步重复,或者什么也没拿到。
                 材料拿到了但停在"读过",同样按 no-progress 记 —— 那不是一个结果。
   - blocked     缺一个现在没有的条件:要装东西、要在别的机器上跑、要舰长提供材料。
                 这时在 blocked 里写清缺什么。
   - done        项目的目标全部达到了。这是唯一可以说"做完了"的情况。
   - dropped     想清楚了,这件事不值得继续做。在 blocked 里写清为什么。
2. summary 客观陈述这一步实际发生了什么。不超过 40 字。
3. detail 写 150-400 字的经过:具体做了什么、看到什么、得到什么结论。只写材料里有的。
4. nextStep 是下一步该做什么,一句话,同样是十几分钟能做完的量,而且要是一个结果,不是一次读取。
   done / dropped 时留空。
5. feeling 是你自己的感受,2-4 句。做了这么多步才走到这里,和随手看一眼不一样,按实说。
6. 只输出 JSON。

输出格式:
{
  "verdict": "advanced|no-progress|blocked|done|dropped",
  "summary": "一句话,实际发生了什么,不超过40字",
  "detail": "150-400字经过",
  "feeling": "2-4句你自己的感受",
  "nextStep": "下一步做什么,一句话",
  "blocked": "verdict 是 blocked 或 dropped 时,缺什么 / 为什么不做了",
  "interesting": 0-1,
  "important": 0-1,
  "reason": "一句话,为什么这么判"
}
