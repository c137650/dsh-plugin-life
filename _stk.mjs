import { cloneRepo } from "./lib/collect.js"
const dest = "C:\\Users\\34230\\.dsh\\dsh-plugin-life\\projects\\FM-合成器-1\\src"
const t = Date.now()
const r = await cloneRepo("https://github.com/thestk/stk", dest)
console.log("ok=", r.ok, "via=", r.via, "ms=", Date.now()-t, "files=", r.files, "chars=", r.chars, "err=", String(r.error ?? "").slice(0,200))
if (r.ok) { console.log("--- head of material ---"); console.log(r.text.slice(0, 1500)) }
