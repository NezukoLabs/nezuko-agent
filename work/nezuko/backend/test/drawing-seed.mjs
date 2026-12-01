// 测试用：往应用库里放几段“她画过画”的对话（单元测试和浏览器验收共用），不经过模型，也不连硅基流动。
// 每一段：一条用户消息“画一张……”，一条她的回复，回复里有画画工具（draw_picture）的记录：画好了的带着 upload: 引用（一张生成的 PNG，
// 存进上传文件），没画成的只有说明。missing：画好以后把图片文件删掉（像文件丢了）。几张画可以在同一条回复里（同一个 group）。
// 返回 [{conversationId, messageId, userMessageId, id（上传文件的标识，没画成是 null）, at, prompt}]。
import { randomUUID } from 'node:crypto';
import zlib from 'node:zlib';

// 一张小画：按 hue 换颜色的夜空、一个月亮、一道山坡（width×height 的 RGB PNG）。
export function drawingPng(hue = 0, width = 480, height = 360) {
  const tint = (value, shift) => Math.max(0, Math.min(255, Math.round(value + shift)));
  const sky = [[40, 28, 60], [72, 40, 90], [36, 60, 96], [90, 52, 48]][hue % 4], moonX = width * (0.3 + 0.1 * (hue % 3)), moonY = height * 0.3, moonR = height * 0.12;
  const raw = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (width * 3 + 1)] = 0;
    for (let x = 0; x < width; x++) {
      const at = y * (width * 3 + 1) + 1 + x * 3, light = (1 - y / height) * 50, hill = y > height * (0.72 + 0.08 * Math.sin(x / width * Math.PI * 2 + hue));
      const moon = Math.hypot(x - moonX, y - moonY) < moonR;
      const color = moon ? [245, 232, 205] : hill ? [30 + hue * 9 % 40, 26, 34] : sky.map(value => tint(value, light));
      raw[at] = color[0]; raw[at + 1] = color[1]; raw[at + 2] = color[2];
    }
  }
  const chunk = (type, body) => { const length = Buffer.alloc(4); length.writeUInt32BE(body.length); const typed = Buffer.concat([Buffer.from(type, 'latin1'), body]), crc = Buffer.alloc(4); crc.writeUInt32BE(zlib.crc32(typed) >>> 0); return Buffer.concat([length, typed, crc]); };
  const head = Buffer.alloc(13); head.writeUInt32BE(width, 0); head.writeUInt32BE(height, 4); head[8] = 8; head[9] = 2;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', head), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

// app 是 createNezukoServer 给的服务（app.application 是 ApplicationService）。drawings: [{title, at, prompt, shape, status ('done'|'error'),
// missing, group, hue, words（用户那句话）, reply（她的回复）}]，同一个 group 的几张画在同一条回复里。
export async function seedDrawings(app, drawings = []) {
  const store = app.application.store, made = [], groups = new Map();
  for (const [index, item] of drawings.entries()) {
    const at = item.at, group = item.group ?? `single-${index}`;
    let entry = groups.get(group);
    if (!entry) {
      const { conversation } = store.createConversation({ title: item.title || '画画', createdAt: at - 2000, updatedAt: at });
      const userMessageId = `m_seed_user_${randomUUID().slice(0, 8)}`, messageId = `m_seed_draw_${randomUUID().slice(0, 8)}`;
      store.sql("INSERT INTO messages(id,conversation_id,seq,role,content_json,text,status,backend_id,model,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)").run(userMessageId, conversation.id, 1, 'user', JSON.stringify([{ type: 'text', text: item.words || '给我画一张画吧' }]), item.words || '给我画一张画吧', 'done', 'pi', '', at - 1000);
      store.sql("INSERT INTO messages(id,conversation_id,seq,role,content_json,text,status,backend_id,model,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)").run(messageId, conversation.id, 2, 'assistant', JSON.stringify([{ type: 'text', text: item.reply || '画好啦，你看～' }]), item.reply || '画好啦，你看～', 'done', 'pi', 'mock-model', at);
      // 这段对话没有原生会话可以对账：标成已同步，打开时不去问执行后端。
      store.sql('UPDATE backend_sessions SET needs_sync=0 WHERE conversation_id=?').run(conversation.id);
      entry = { conversationId: conversation.id, messageId, userMessageId, calls: 0 };
      groups.set(group, entry);
    }
    const drawn = await attachDrawing(app, { ...item, messageId: entry.messageId, at: at - 100 + entry.calls, hue: item.hue ?? index, call: `call_seed_${index}` });
    entry.calls++;
    made.push({ conversationId: entry.conversationId, messageId: entry.messageId, userMessageId: entry.userMessageId, ...drawn });
  }
  return made;
}
// 往一条已有的回复（messageId，比如真的聊过的一轮）里加一次画画的记录：画好了的存一张图（missing 时再删掉文件），没画成的只有说明。
// at 是画好的时刻。返回 {id（上传文件的标识，没画成是 null）, at, prompt}。
export async function attachDrawing(app, { messageId, at = Date.now(), prompt = '月光下的小木屋', shape = '', status = 'done', missing = false, hue = 0, call = `call_seed_${randomUUID().slice(0, 8)}` } = {}) {
  const store = app.application.store, uploads = app.application.uploads;
  let id = null;
  if (status !== 'error') {
    id = (await uploads.save({ bytes: drawingPng(hue), mimeType: 'image/png', name: '祢豆子的画.png' })).id;
    if (missing) await uploads.remove(id);
  }
  const data = { id: call, name: 'draw_picture', label: '画画', status: status === 'error' ? 'error' : 'done', args: JSON.stringify({ prompt, ...(shape ? { shape } : {}) }), ...(status === 'error' ? { error: '这张画没能画出来：内容没通过硅基流动的审核，换个说法或者换个画面试试。' } : { result: '画好了，这张画已经显示给对方了。', refs: [`upload:${id}`] }), startedAt: at - 5000, endedAt: at };
  const row = store.sql('SELECT content_json FROM messages WHERE id=?').get(messageId), blocks = JSON.parse(row.content_json);
  store.sql('UPDATE messages SET content_json=? WHERE id=?').run(JSON.stringify([...blocks, { type: 'tool_call', data }]), messageId);
  return { id, at, prompt };
}
