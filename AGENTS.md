## Solid 2.0 Migration & Coding Rules
本项目正在/已使用 Solid 2.0 (`solid-js@^2.0.0` + `@solidjs/web@^2.0.0`)。组件函数只运行一次，没有重渲染。
在修改任何 `.ts`/`.tsx` 文件前，必须先读取：
- `node_modules/solid-js/skills/solid-2.0/SKILL.md`
- `node_modules/solid-js/CHEATSHEET.md`（尤其是文末的 "What changed from 1.x"）

核心铁律：
1. 严禁解构 `props`，必须在 JSX / memo / effect 内通过 `props.xxx` 读取；传值而非 accessor。
2. `createEffect(compute, apply)` 必须传两个函数（第一个追踪读取并返回结果，第二个执行副作用并可返回 cleanup）；单参数会报错。
3. Store 使用 draft 模式修改：`setStore(draft => { draft.a = 1 })`，严禁旧版路径传参和 `produce`。
4. 信号写入默认微任务批处理（已移除 `batch`）：在 `setX(val)` 后同一同步tick内读取 `x()` 返回旧值；非测试/特殊边界不要滥用 `flush()`，应复用局部变量。
5. 严禁在组件顶层、memo 或 effect 的 compute 函数中写入信号或读取响应式值（无追踪作用域）。
6. 事件处理器必须驼峰（如 `onClick`），严禁小写 `onclick={fn}`。
7. 若运行/测试出现带方括号的诊断码（如 `[REACTIVE_WRITE_IN_OWNED_SCOPE]` 或 `[MISSING_EFFECT_FN]`），严禁抑制警告，必须查阅 `node_modules/solid-js/skills/reactivity-diagnostics/SKILL.md` 修复。