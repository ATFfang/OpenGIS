# React 19 升级 + Chat 发送/停止按钮的液态玻璃效果

日期：2026-12-18

## React 19 升级

- `react` / `react-dom`: `^18.3.1` → `^19.3.1`；`@types/react` → `^19.3.4`，`@types/react-dom` → `^19.3.0`。
- 修复的类型变化 6 处：
  - `useRef<T>()` → `useRef<T | undefined>(undefined)`（SettingsView 的 saveTimeoutRef）；
  - React 19 `RefObject<T | null>`：`ChatHeader.titleInputRef`、`ChatSearchCapsule.inputRef`、
    `ChatComposer.textAreaRef`、`LayoutElementBox.pageRef` 的 prop 类型改为可空。
- `npm run typecheck`、`npx vitest run`（235）、`electron-vite build` 均通过。
- 未发现 findDOMNode / defaultProps / ReactDOM.render 等 React 19 移除 API 的使用（已 grep）。

## 液态玻璃发送 / 停止按钮

- 从 Liquid Glass UI（https://liquidglass.onemorethink.dev ，v3.4 Beta，MIT）的 `/r/button.json` 注册表
  **vendor 了独立玻璃层**（不引入 @ui-sdk/react）：
  `src/components/liquid-glass/{engine.ts,dom-snapshot.ts,glass-layer.tsx}`（已在 README 注明来源）。
- 新增 `src/features/chat/components/LiquidGlassIconButton.tsx`：
  - host 是普通 `<button data-glass-host>` + `<GlassLayer material="tinted" pull={false} />` 作为第一子元素；
  - tone primary → `bg-accent-primary`，danger → `bg-accent-danger`（tinted glass 从 host CSS 背景取色）；
  - `disabled` 时 GlassLayer 关闭，显示普通 host 样式（原 disabled 语义保持）；
  - 保留原有的 `title`、`aria-label`、图标（Send / Square）与 `onClick`。
- `ChatComposer.tsx` 的发送、停止两个按钮替换为 `LiquidGlassIconButton`。
- 回退：WebGL2 不可用时 GlassLayer 不绘制，host 的普通背景/边框样式保留（首帧前同理）。
- 验证：typecheck、vitest（新增 SSR smoke 测试 `lgSmoke.test.ts`：`data-glass-host` / aria / 底色 class）、
  electron-vite build 成功（renderer bundle 12.31MB → 12.88MB）。
- 未验证：真实 Electron 窗口里的视觉/悬停手感与帧率（本环境无法打开 Electron 页面）。

## Chat 输入栏整体液态玻璃化 + DSH 同款发送图标（2026-12-18 晚）

- 发送图标改为 DSH（DeepSeek Harness）InputBar 同款上箭头：16px viewBox 的 `currentColor` path，
  取自其 `dsh-client-ui-conversation/.../InputBar.tsx`。停止图标同源（10×10 圆角方形 `rx=3`）。
  新文件 `src/features/chat/components/ComposerIcons.tsx`（`SendArrowIcon` / `StopSquareIcon`）。
- `ChatComposer.tsx` 整个输入区容器加 `data-glass-host` + 第一子元素 `<GlassLayer material="tinted" swell={false} pull={false} />`：
  - tinted 读容器自己的 `bg-bg-secondary` 颜色，无 WebGL2 时退回原普通输入框样式；
  - focus 提示从 border/shadow 改为 `focus-within:outline-2 outline-accent-primary/25`（玻璃 ready 后 border-color/box-shadow 会被置空）；
  - 附件按钮也用 `LiquidGlassIconButton`（新增 `neutral` tone → bg-bg-tertiary），打开时用 primary；
  - steer / follow-up 小按钮改为 rounded-full translucent + ring + backdrop-blur；
  - 发送/停止按钮保留 primary/danger glass 并改用新的 SVG 图标（SendArrowIcon 16 / StopSquareIcon 14）。
- 验证：typecheck 通过、vitest 235 passed、electron-vite build 成功。
- 仍未验证：真实 Electron 窗口视觉（沙箱内无法启动 renderer）。

## 焦点黑边 / 用户气泡玻璃 / 发送栏内阴影（2026-12-18 晚 2）

- 去掉 `ChatComposer` 容器的 `focus-within:outline-2 outline-offset-2 …`（focus 后那圈粗边界就是它）；
  文本域本身早已 `outline-none`。改为无 focus 描边（玻璃自身的 hover/press 反馈保留）。
- 用户已发送消息气泡 `UserMessageRow`（`MessagePartRows.tsx`）加 `data-glass-host` + 第一子元素
  `<GlassLayer material="tinted" swell={false} pull={false} optics={USER_BUBBLE_OPTICS} />`：
  - 沿用原有 `bg-accent-primary/15 rounded-2xl rounded-tr-sm`（玻璃读取 host 背景色与四个圆角）；
  - 保留 files/images 子元素与文本。
- 发送栏玻璃 `optics={COMPOSER_OPTICS}`（两者同一组柔化值）：
  `{ inner: 0.25, bevel: 0.5, reflection: 0.5, caustic: 0.4 }` — 相比 kit 默认内阴影/斜面高光减半或更多，
  玻璃感保留但不压暗输入区。想再降可把 inner/bevel 继续调小。
- 验证：typecheck 通过、vitest 235 passed、electron-vite build 成功。

## 去掉输入栏下方提示行

`ChatComposer` 底部原本常驻的「↵ 发送 · ⇧↵ 换行 … 就绪」提示行已删除（含 `t.chat.sendHint` /
`t.chat.newLineHint` / `t.chat.ready` 与绿色圆点）。仅 `isBusy` 时保留一行右对齐的 streaming / cancelling 状态，
不 busy 时不再渲染底部行。typecheck / vitest 235 / electron-vite build 通过。

## 深色模式：用户消息气泡的液态玻璃优化（2026-12-18）

- 根因：Tailwind v3 的 `accent` 颜色是 CSS 变量（`var(--accent-primary)`，无 `<alpha-value>`），
  `bg-accent-primary/15` / `border-accent-primary/25` 根本不会生成 CSS → 气泡 host 背景实际为透明，
  tinted glass 只能取到页面 surface(#151515)，暗色下整颗气泡几乎看不见、只剩一圈亮边。
- 修复：新增主题 token（`src/theme/globals.css`）
  - 暗色 `--user-bubble-surface: #223044`（蓝色 smoked glass）；浅色 `#eaf1fd`（原来的淡蓝气泡感）
  - `UserMessageRow` host 改为 `bg-[var(--user-bubble-surface)]`
- 暗色专用 optics（`MessagePartRows.tsx`）：`USER_BUBBLE_OPTICS_DARK = { inner: 0.3, bevel: 0.55,
  reflection: 0.55, caustic: 0.4, rim: 0.55 }`（rim 0.55 柔化亮边）。
  新 hook `src/lib/useIsDarkTheme.ts` 观察 `<html class="light">` 的 MutationObserver 来切换 optics。
- 验证：headless Chrome + SwiftShader WebGL（`--use-angle=swiftshader`）对真实 `UserMessageRow`
  截图：暗色气泡从“透明+白边”变成蓝色玻璃；浅色仍为淡蓝玻璃。typecheck、vitest 235、electron-vite build 通过。
- 上一轮“侧边栏/地图工具栏液态化 + 删除运行记录”的改动已回滚：
  Sidebar/MapView/ExportButton 恢复；RunsPanel 从 git 恢复后按当前 runsStore 去掉了已不存在的
  replay/queue 引用（typecheck 通过）。

## 分类渲染器：全软件顶部居中液态玻璃弹窗（2026-12-18 晚 3）

- 原 `GraduatedStylePanel` 的 `fixed inset-0` 挂在 LayerPanel 的 `animate-slide-up` 容器里（transform
  会成为 fixed 的包含块），所以弹窗被限制在侧栏里；现在用 `createPortal(..., document.body)`
  挂到 `<body>`，`z-[10000]` 位于整个软件最上层（高于 DialogHost 的 z-9999）。
- 位置：`fixed inset-0 flex items-start justify-center pt-[6vh]` —— 水平居中、靠上（顶部居中弹窗）；
  点遮罩或按 Esc 关闭；Cmd/Ctrl+Enter 应用；dialog 有 role="dialog" aria-modal aria-label，挂载聚焦/卸载还原焦点。
- UI：`data-glass-host` + `<GlassLayer material="tinted" swell={false} pull={false}
  optics={CLASSIFICATION_OPTICS} />`；圆角 2xl、w= min(560px, 100vw-2rem)、max-h calc(100vh-12vh)，
  body 独立滚动；标题 + layer.name 副标题；模式切换改成分段 pill；Confirm 主按钮。
- 已有功能保留（分类型/分级、字段、方法、分类数、色带、legends、common style、visual variables、图层顺序、重置）。
- 截图验证：headless Chrome + SwiftShader WebGL 渲染 demo layer → 深/浅主题均正常；typecheck 通过、
  vitest 26 files / 241 passed、electron-vite build 成功。

## 分类弹窗 polish：slider / 边缘 / 玻璃按钮（2026-12-18）

- Slider：新增 `RangeSlider` 组件 + `.og-range` CSS（globals.css）—— 5px 轨道、按 value 百分比填充 accent
  渐变/未填充灰色、14px 玻璃球 knob（径向高光 + accent 边 + hover/active 缩放 + focus-visible ring）。
  替换了面板内全部 7 个原生 `<input type=range>`（classes / strokeWidth / radius / fillOpacity /
  maxCategories / visual-variable 内的 range）。
- 弹窗边缘：`CLASSIFICATION_OPTICS` 调低 rim 0.45 → 0.25、bevel 0.5 → 0.35、fresnel 0.7、
  inner 0.2 / reflection 0.45 / caustic 0.3 / shadowSoftness 1.2 → 暗色下白边明显变淡。
- 按钮液态玻璃化：新增 `DialogGlassButton`（data-glass-host + GlassLayer tinted + 圆角胶囊，
  tone: primary / neutral / danger）→ 关闭 X、Reset、Cancel、Confirm、4 个图层顺序按钮
  （原 OrderButton）全部换成玻璃按钮。`DIALOG_BUTTON_OPTICS` 比弹窗略亮一点。
- 滚动条：新增 `.og-scroll`（8px、accent 半透明 thumb、hover 更亮），用于弹窗 body 与分类图例列表。
- 验证：headless Chrome + SwiftShader 截图（dark）确认 knob/玻璃按钮/边缘；typecheck、vitest 241、build 通过。
