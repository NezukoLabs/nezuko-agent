# Nezuko Agent · 月下小屋

**English** · [简体中文](README.zh-CN.md)

An AI companion agent that runs on your own computer. Nezuko lives in a web page: she chats with you and also helps with real work. She remembers you, keeps a diary and reminds you of things, and she can draw and talk too.

The backend is a local Node service built on [Pi Agent Core](https://www.npmjs.com/package/@earendil-works/pi-agent-core). By default it uses [SiliconFlow](https://cloud.siliconflow.cn) for models, and it can also use a relay that is compatible with the OpenAI Responses API.

> **The app's interface is in Chinese.** This README explains it in English; Chinese labels are kept in brackets so you can find them on screen.
>
> This is a non-commercial fan project based on *Demon Slayer: Kimetsu no Yaiba*, with no connection to the original author or the rights holders. See [Copyright and notices](#copyright-and-notices) at the end.

## Screenshots

<table>
  <tr>
    <td align="center" width="50%"><img src="docs/screenshots/human.png" alt="Human persona: the chat on the left, and on the right Nezuko in a pink kimono with her hair tied up, smiling"><br><sub><b>Human Nezuko</b> (人类时期)</sub></td>
    <td align="center" width="50%"><img src="docs/screenshots/demon.png" alt="Demon persona: the same chat, with Nezuko's long hair and the bamboo muzzle; she answers with actions and short sounds"><br><sub><b>Demon Nezuko</b> (鬼时期)</sub></td>
  </tr>
</table>

<sub>Taken in a local test run; the conversation is a sample. Switch personas in Settings (设置).</sub>

## What it does

- **Chat and help**: replies with Markdown, code and tables; upload images and documents (PDF, Word, Excel, PowerPoint, TXT, CSV and more); a deep-thinking switch; web search when you use a Responses relay.
- **Two personas**: human Nezuko and demon Nezuko. Her portraits and the way she talks change together.
- **She remembers you**: long-term memory, her diary, "our memories" and your birthdays and anniversaries.
- **She keeps you company**: reminders and to-dos, focus sessions, rock-paper-scissors, good-night wishes and bedtime stories, and a greeting when you arrive.
- **Voice** (SiliconFlow): reads replies aloud, hold-to-talk, and a phone-call mode.
- **Drawing** (SiliconFlow): say "draw me a …" and she draws it.
- **Scenery**: the background follows the season and your local weather.
- **Also**: several conversations can generate in the background at once; usage and cost statistics; sign-in with a phone-number whitelist plus invite codes.

Every setting can be changed under Settings (设置) at the top right of the page, and most changes take effect straight away.

## Requirements

- Windows. The launch scripts are `.cmd` files and the config opens in Notepad; other systems haven't been tried.
- Node.js 22.19 or newer.
- An API key for a model service. The default is [SiliconFlow](https://cloud.siliconflow.cn), whose keys start with `sk-`.

## Run from source

First build a folder that contains the ready-to-run app:

```powershell
cd work\nezuko\backend
npm ci
cd ..\..\..
node work\package.cjs           # builds the single-file page outputs\祢豆子Agent.html
node work\package-backend.cjs   # gathers everything into outputs\祢豆子Agent\
```

`package-backend.cjs` writes the current Git commit into `release.json`, so the working tree must have no uncommitted changes.

Then, in `outputs\祢豆子Agent\`:

1. Create the first admin and an invite code. Use your own phone number: it is only the login name, and no text message is sent.

   ```powershell
   node accounts.mjs add-admin 13800138000
   node accounts.mjs invite 13800138000
   ```

2. Double-click `启动祢豆子.cmd` (start). It starts the local service and opens http://127.0.0.1:4319 . Sign in with the phone number and the invite code printed in step 1.
3. Open Settings (设置) → Models and services (模型和服务), choose a provider, enter your API key and click Save settings (保存设置). Or double-click `配置接口.cmd` to edit `config.env` directly.

To stop the service, double-click `停止祢豆子.cmd` (stop).

`config.env` holds your keys, and `data\` holds chat history, memories and the diary. Both stay on your computer only: don't commit them to Git or send them to anyone. Every setting is explained in [`config.env.example`](work/nezuko/backend/config.env.example). The full user manual and changelog are in [`outputs/使用说明.txt`](outputs/使用说明.txt) (in Chinese).

## Development

```powershell
cd work\nezuko\backend
npm test              # unit and integration tests
npm run acceptance    # browser acceptance tests; needs Chrome or Edge, about 5 minutes
```

If you change the page or the character, run both `npm test` and `npm run acceptance`; for backend-only changes `npm test` is enough. The tests use a local mock of the model service and never read or call a real API key.

| Path | Contents |
| --- | --- |
| `work/nezuko/dist/` | Front end: `index.html`, `app.js`, `character.js` (portraits and motion), `style.css` and more |
| `work/nezuko/backend/` | Back end: entry point `server.mjs`, persona `persona.mjs`, memory `memory.mjs`, plus the feature modules and tests |
| `work/package.cjs`, `work/package-backend.cjs` | Build scripts |
| `outputs/*.md`, `outputs/*.txt` | Docs (in Chinese): user manual, architecture notes, how each feature is built |
| `AGENTS.md` | Development workflow rules |

Architecture, data storage and the upgrade process are described in [`outputs/架构与迁移说明.md`](outputs/架构与迁移说明.md) (in Chinese).

## Copyright and notices

- The code and documentation in this repository are released under the [MIT License](LICENSE).
- Nezuko (Kamado Nezuko) is a character from *Demon Slayer: Kimetsu no Yaiba* by Koyoharu Gotouge. The rights to the character's name, appearance and setting belong to the original author and the rights holders, and are not covered by the MIT License.
- The portraits in `work/nezuko/dist/assets/` are AI-generated fan art; their prompts are in [`outputs/插画提示词.txt`](outputs/插画提示词.txt). These images are not under the MIT License and must not be used commercially.
- `work/nezuko/backend/documents/cmaps/` holds the Adobe CMap files used by pdf.js, licensed under the `LICENSE` file in that folder. npm dependencies follow their own licenses.
