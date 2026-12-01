# 祢豆子 Agent · 月下小屋

[English](README.md) · **简体中文**

一个跑在自己电脑上的 AI 陪伴 Agent。网页里住着祢豆子：能陪你聊天，也能认真帮忙；会记住你、写日记、提醒你事情，还会画画、开口说话。

后端是本机的 Node 服务，基于 [Pi Agent Core](https://www.npmjs.com/package/@earendil-works/pi-agent-core)。模型服务默认接硅基流动，也能接兼容 OpenAI Responses 的中转站。

> 这是《鬼灭之刃》的非商业同人项目，和原作者、版权方没有任何关系。详见文末“版权与声明”。

## 界面截图

<table>
  <tr>
    <td align="center" width="50%"><img src="docs/screenshots/human.png" alt="人类时期：左边是聊天，右边是穿粉色和服、盘着发髻、微笑着的祢豆子"><br><sub><b>人类时期</b></sub></td>
    <td align="center" width="50%"><img src="docs/screenshots/demon.png" alt="鬼时期：同样的聊天界面，祢豆子长发、戴着竹筒，用动作和简短的声音回应"><br><sub><b>鬼时期</b></sub></td>
  </tr>
</table>

<sub>截图来自本地测试环境，对话是示例。人设在“设置”里切换。</sub>

## 能做什么

- **聊天和帮忙**：支持 Markdown、代码和表格；能上传图片和文档（PDF、Word、Excel、PowerPoint、TXT、CSV 等）；有深度思考开关；用 Responses 中转站时可以联网搜索。
- **两种人设**：人类时期和鬼时期，立绘和说话方式一起换。
- **记得你**：长期记忆、她的日记、“我们的回忆”、生日和纪念日。
- **陪着你**：提醒和待办、陪你专注、猜拳、晚安和睡前故事、开场问候。
- **声音**（硅基流动）：念出回复、按住说话、打电话。
- **画画**（硅基流动）：说“给我画一张……”，她就画一张。
- **场景**：背景跟着季节和当地天气变化。
- **其他**：多个对话能同时在后台生成；有用量和花费统计；登录用手机号白名单加邀请码。

所有设置都能在页面右上角的“设置”里改，大部分改完马上生效。

## 运行环境

- Windows。启动脚本是 `.cmd`，配置用记事本打开；别的系统没试过。
- Node.js 22.19 或更新。
- 一个模型服务的 API Key。默认是[硅基流动](https://cloud.siliconflow.cn)，密钥以 `sk-` 开头。

## 从源码运行

先构建出一个可以直接运行的应用文件夹：

```powershell
cd work\nezuko\backend
npm ci
cd ..\..\..
node work\package.cjs           # 生成单文件网页 outputs\祢豆子Agent.html
node work\package-backend.cjs   # 汇总成 outputs\祢豆子Agent\
```

`package-backend.cjs` 会把当前的 Git commit 写进 `release.json`，所以要求工作区没有未提交的改动。

然后在 `outputs\祢豆子Agent\` 里：

1. 建第一个管理员，生成邀请码（手机号换成你自己的；它只用来当登录名，不会发短信）：

   ```powershell
   node accounts.mjs add-admin 13800138000
   node accounts.mjs invite 13800138000
   ```

2. 双击 `启动祢豆子.cmd`。它会启动本机服务，并打开 http://127.0.0.1:4319 。用手机号和上一步打印出来的邀请码登录。
3. 打开“设置” →“模型和服务”，选好服务商，填上 API Key，点“保存设置”。也可以双击 `配置接口.cmd`，直接编辑 `config.env`。

要停止服务，双击 `停止祢豆子.cmd`。

`config.env` 里有你的密钥，`data\` 里是聊天记录、记忆和日记。这两样只存在本机：不要提交到 Git，也不要发给别人。各项配置的说明见 [`config.env.example`](work/nezuko/backend/config.env.example)。完整的用户手册和更新记录在 [`outputs/使用说明.txt`](outputs/使用说明.txt)。

## 开发

```powershell
cd work\nezuko\backend
npm test              # 单元测试和集成测试
npm run acceptance    # 浏览器验收测试，需要装 Chrome 或 Edge，约 5 分钟
```

改了页面或角色时，`npm test` 和 `npm run acceptance` 都要跑；只改后端时跑 `npm test` 就行。测试只用本地模拟的模型服务，不会读取或调用真实的 API Key。

| 位置 | 内容 |
| --- | --- |
| `work/nezuko/dist/` | 前端页面：`index.html`、`app.js`、`character.js`（立绘和动作）、`style.css` 等 |
| `work/nezuko/backend/` | 后端：入口 `server.mjs`、人设 `persona.mjs`、记忆 `memory.mjs`，以及各功能模块和测试 |
| `work/package.cjs`、`work/package-backend.cjs` | 打包脚本 |
| `outputs/*.md`、`outputs/*.txt` | 文档：用户手册、架构说明、各功能的实现说明 |
| `AGENTS.md` | 开发流程约定 |

架构、数据存储和升级流程见 [`outputs/架构与迁移说明.md`](outputs/架构与迁移说明.md)。

## 版权与声明

- 本仓库的代码和文档以 [MIT 许可证](LICENSE)发布。
- 祢豆子（灶门祢豆子）是吾峠呼世晴《鬼灭之刃》中的角色。角色的名字、形象和设定，权利属于原作者和版权方，不在 MIT 许可证的范围内。
- `work/nezuko/dist/assets/` 下的立绘是 AI 生成的同人图，提示词见 [`outputs/插画提示词.txt`](outputs/插画提示词.txt)。这些图片不适用 MIT 许可证，请勿用于商业用途。
- `work/nezuko/backend/documents/cmaps/` 是 pdf.js 使用的 Adobe CMap 文件，按该目录下的 `LICENSE` 授权。npm 依赖各自遵循自己的许可证。
