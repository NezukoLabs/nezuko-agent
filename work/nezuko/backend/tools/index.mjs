// 祢豆子 Agent 的工具注册入口。服务启动时调用 createTools()，返回的数组原样交给 Pi 的 AgentHarness。
//
// 这里现在是空的：工具封装、调用上限和停止条件、审批流按项目约定由用户亲手编写。
// 后端和页面已经准备好的部分：
//   - Pi 在执行工具时发出 tool_start / tool_update / tool_end，pi-session.mjs 把它们转成 {type:'tool'} 事件；
//   - application.mjs 把每次调用写进当前回复的 tool_call 内容块（id、name、label、status、args、progress、result、refs）；
//   - 页面在回复上方显示「工具」折叠面板，刷新和重启后仍在。
//
// 一个工具就是一个对象（类型见 node_modules/@earendil-works/pi-agent-core/dist/harness/types.d.ts 的 AgentHarnessTool）：
//   name        模型看到的名字，只用小写字母、数字和下划线
//   label       页面上显示的中文名
//   description 给模型的一句话说明：什么时候该用、输入是什么、返回什么
//   parameters  TypeBox 定义的参数结构：import { Type } from '@earendil-works/pi-ai'
//   execute(toolCallId, params, onUpdate, toolContext, invocation, context)
//               返回 {content:[{type:'text',text}], details:{refs?:['upload:<文件名>' 或绝对路径]}}
//               中途可以调 onUpdate({content:[{type:'text',text:'进度文字'}],details:{}}) 报进度；失败直接 throw
//   replay      'never'（有副作用或花钱的工具，恢复时不重跑）或 'safe'
//
// 上传的文件在 backend/data/uploads/<sha256>.<ext>，消息里的引用形如 upload:<sha256>.<ext>。
export async function createTools() {
  return [];
}
