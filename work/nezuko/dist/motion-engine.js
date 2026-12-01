/* Pure interaction state: source coordinates always refer to the 1024×1536 portrait. */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.NezukoMotion = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';
  const clamp = (value, min, max) => Math.max(min, Math.min(max, value));
  const mix = (a, b, t) => a + (b - a) * t;
  // Two portraits share the face, the eyes and the body, so the head, cheek and nose zones are the same.
  // The demon portrait has long loose hair and its ribbon lower down; the human portrait has its hair in a
  // bun with the ribbon at its upper right and only two short locks beside the face.
  const face = {
    crown: { x: 512, y: 93, rx: 174, ry: 76 },
    cheekLeft: { x: 388, y: 401, rx: 43, ry: 36 },
    cheekRight: { x: 635, y: 379, rx: 43, ry: 36 },
    nose: { x: 515, y: 391, rx: 27, ry: 29 }
  };
  const personaZones = {
    demon: { ...face, ribbon: { x: 705, y: 143, rx: 82, ry: 99 }, hairLeft: { x: 228, y: 719, rx: 150, ry: 365 }, hairRight: { x: 829, y: 698, rx: 140, ry: 365 } },
    human: { ...face, ribbon: { x: 707, y: 118, rx: 56, ry: 72 }, hairLeft: { x: 371, y: 484, rx: 36, ry: 52 }, hairRight: { x: 671, y: 460, rx: 32, ry: 46 } }
  };
  const zones = personaZones.demon;
  // What each portrait does differently: how far a gust moves the hair (the short locks sway less) and how much
  // of the hair's sway the sleeves pick up (the long hair lies over the sleeves; the locks do not touch them).
  // The status lines are whole sentences for the human Nezuko and little sounds for the demon one.
  // focus: what she says once when a round of focus starts; hush: her whisper when you touch her during one.
  // think: she starts thinking over your message (waiting for her first words); slow: the relay has kept her waiting a while.
  const personaStyles = {
    demon: { hair: 1, sleeveWind: [.27, .26], notices: { wind:'呼～', flower:'嗯！花…', pet:'嗯嗯～', cheek:'唔…', nose:'嗯？！', greet:'嗯嗯！', surprise:'唔！', ribbon:'嗯～', submit:'嗯嗯。', reply:'嗯！', invited:'嗯嗯！（蹭蹭）', warn:'（鼓起脸）嗯！再戳…弹！', flick:'（弹）嗯！', focus:'嗯！（坐好）', hush:'嘘…（摇头）', think:'嗯…（歪头想）', slow:'嗯…中转站…慢。还在想…', stretch:'嗯～（伸懒腰）', look:'（东张西望）嗯？', yawn:'呼啊…（揉眼睛）' } },
    human: { hair: .35, sleeveWind: [0, 0], notices: { wind:'风轻轻吹过来啦', flower:'这里也开了一朵花', pet:'嗯嗯…再摸摸头吧', cheek:'被你戳到啦', nose:'诶？鼻尖有点痒', greet:'你回来啦，欢迎', surprise:'哇，好快！', ribbon:'蝴蝶结也在和你打招呼', submit:'嗯嗯，我在听', reply:'写好了，抬头看看我吧', invited:'嘿嘿…最喜欢被你摸头了', warn:'再戳就弹你额头啦！', flick:'（弹）哼！', focus:'我陪着你，加油', hush:'嘘……先专心', think:'嗯……让我想想', slow:'中转站有点慢，我还在想', stretch:'（伸了个懒腰）嗯——', look:'（东张西望）你还在吗？', yawn:'哈啊……有点困了' } }
  };
  // Poking her cheeks or nose too often: the POKE_WARN-th poke within POKE_WINDOW gets a warning, the POKE_LIMIT-th a flick on
  // your forehead, and for FLICK_REST after it she ignores pokes. Patting her head never counts: she likes that.
  const POKE_WINDOW = 6000, POKE_WARN = 4, POKE_LIMIT = 5, FLICK_REST = 4000;
  // Idle: after AMBIENT_IDLE with nothing from you (no pointer move, press, key, wheel or typing) and nothing on her mind (not thinking,
  // no cue waiting, not asking for a pat or being patted), she does a little something, then again every AMBIENT_GAP (a random span
  // between the two), with moves she already has: by day she stretches (leans in, then smiles with her eyes closed) or looks around
  // (her eyes go to one side for half of AMBIENT_LOOK, then the other); late at night by the local clock (AMBIENT_NIGHT) she yawns
  // (the sleepy look). Never while she keeps you company or says good night, nor with the motion off (reduced motion turns it off).
  const AMBIENT_IDLE = 60000, AMBIENT_GAP = [45000, 90000], AMBIENT_LOOK = 2600;
  const AMBIENT_NIGHT = hour => hour >= 22 || hour < 5;
  // Rock, paper, scissors. She never lost to her brothers and sisters, so the game is on her side, as a joke: about seven rounds
  // in ten are hers, one in ten is a draw, two in ten are yours. random is Math.random unless a test gives one.
  const HANDS = ['rock','scissors','paper'], BEATS = {rock:'scissors',scissors:'paper',paper:'rock'};
  function rpsRound(yours, random = Math.random) {
    if (!HANDS.includes(yours)) return null;
    const roll = random(), result = roll < .7 ? 'her' : roll < .8 ? 'draw' : 'you';
    const hers = result === 'draw' ? yours : result === 'you' ? BEATS[yours] : HANDS.find(hand => BEATS[hand] === yours);
    return {yours, hers, result};
  }
  // Cues: little actions she does while her own words appear (a reply, or the opening greeting). cuesFrom reads them
  // from the text; the engine plays them one at a time (cue(), runCues()). Code blocks and inline code do not count.
  // At most CUE_LIMIT per reply, the first ones in the text, and each kind once. Each bracket action gives at most one
  // cue, the first kind in this list whose words it contains; words outside brackets are checked separately.
  // The words were tuned on replies of the real model in both personas (2026-09-29).
  // Four cues 1.2 s apart take 3.6 s, and may start 1.2 s late (after the greeting's nod): CUE_WAIT leaves room for that.
  const CUE_LIMIT = 4, CUE_GAP = 1200, CUE_WAIT = 6000, INVITE_MS = 8000;
  const CUE_NAMES = ['tilt','nod','smile','blush','lean','drowsy','startle','pat','invite'];
  const BRACKET = /[（(]([^（）()\n]{1,24})[）)]/g;
  const BRACKET_CUES = [
    // Something she does to you: pats your head or back, hugs you, holds your hands.
    ['pat', /(拍拍|摸摸|揉揉|摸了摸|拍了拍|摸一摸|拍一拍)(你|您)|拍拍(背|肩)|抱抱|抱住|抱紧|抱一下|抱了抱|抱着你|把你抱|怀里|蹭蹭你|贴贴|(拉住|捧住|握住|牵住|牵着)你的手|把你的手(捧|握)住/],
    // Asking you to pat her: waiting for it, or lowering her head for it.
    ['invite', /(等你|让你|给你|求|讨)摸|把头(凑|伸|低|靠|递)|低下了?(头|脑袋)/],
    ['startle', /惊讶|瞪大|睁大|吓了?一跳|愣住|呆住|吃惊|眼睛一?亮/],
    ['drowsy', /哈欠|揉(揉)?眼|困|睡眼|迷糊|打盹/],
    ['blush', /脸红|害羞|红了脸|脸(一|微微|有点)?红|不好意思|羞/],
    ['lean', /探出|探头|凑(过来|近|上前|到)|靠(过来|近|在你|着你)|钻出/],
    ['tilt', /歪(头|着头|了歪|歪)|晃(晃|了晃)?脑袋/],
    ['nod', /点(点|了点)?头/],
    ['smile', /笑|眯(起|着)?眼|弯起眼|开心/]
  ];
  // Outside brackets. 摸摸头嘛 / 摸摸我的头 ask you to pat her; 摸摸你的头 / 给你摸摸头 are her patting you; 被你摸摸头
  // is being patted. 嗯嗯 nods when it agrees (！～，。 after it), not when it hesitates (……) or asks (？). start: only at
  // the start of a sentence, so 青蛙 or 好哇 are not 哇, and 好呀 is agreeing, not part of 最好呀.
  const SPOKEN_CUES = [
    ['invite', /(?<!被你?|给你|帮你|替你|我来|让我)摸摸(?:我的?)?(?:头|脑袋)|(?<!被你?)摸一?摸我|(?:想|要|想要|求)(?:被)?(?:你)?摸(?:摸)?(?:头|我)|再摸(?:摸|一下)/g],
    ['pat', /(?:摸摸|拍拍|揉揉)(?:你|您)的?(?:头|脑袋)|(?:给你|帮你|替你|我来|让我)(?:摸摸|拍拍|揉揉)(?:头|脑袋)/g],
    ['nod', /嗯嗯+[！!～~，,。]/g],
    ['nod', /好(?:呀|啊|哦)(?=[\s。！？!?，,、…～~])/g, 'start'],
    ['smile', /哈哈|嘿嘿|被你?摸(?:摸)?(?:头|脑袋)/g],
    ['startle', /[诶欸][？?！!]|真的(?:吗|嘛)[？?！!]/g],
    ['startle', /哇/g, 'start'],
    ['blush', /害羞|脸红|有点不好意思|不好意思啦/g],
    ['tilt', /怎么(?:啦|了)[？?]/g],
    ['drowsy', /晚安/g]
  ];
  // Code is blanked with spaces, so positions stay the same as the text grows while it streams. An unclosed fence
  // hides the rest of the text; an unclosed backtick the rest of its line.
  const blank=part=>part.replace(/[^\n]/g,' ');
  function blankCode(text) {
    text=text.replace(/(^|\n)(```|~~~)[^\n]*(?:\n[\s\S]*?(?:\n\2[^\n]*(?=\n|$)|$)|$)/g,blank);
    return text.replace(/`[^`\n]*(?:`|$)/gm,blank);
  }
  // The cues in a reply, in the order they appear: [{name, at}], at being the position in the text. persona is
  // 'human' or 'demon'; both use the same words. While a reply streams in, the cues of a shorter text are the first
  // cues of the longer one, at the same places: a bracket still open at the end is hidden until it closes, so that
  // （轻轻摸摸你的头 is not read as spoken words first and as a bracket action again once the ） arrives.
  function cuesFrom(text, persona = 'demon') {
    text=blankCode(String(text||'')).replace(/[（(][^（）()\n]{0,24}$/,blank);
    const found=[],brackets=[];
    for (const match of text.matchAll(BRACKET)) {
      brackets.push([match.index,match.index+match[0].length]);
      const kind=BRACKET_CUES.find(([,pattern])=>pattern.test(match[1]));
      if (kind) found.push({name:kind[0],at:match.index});
    }
    const inBracket=at=>brackets.some(([start,end])=>at>=start&&at<end);
    for (const [name,pattern,where] of SPOKEN_CUES) for (const match of text.matchAll(pattern)) {
      if (where==='start'&&match.index>0&&!/[\s。！？!?，,、…～~）)]/.test(text[match.index-1])) continue;
      if (!inBracket(match.index)&&!found.some(cue=>cue.at===match.index)) found.push({name,at:match.index});
    }
    // Each kind once per reply, then the first CUE_LIMIT.
    const kinds=new Set();
    return found.sort((a,b)=>a.at-b.at).filter(cue=>!kinds.has(cue.name)&&kinds.add(cue.name)).slice(0,CUE_LIMIT);
  }
  // ---- Her replies as chat bubbles ----
  // While she is only chatting, app.js shows a reply as a few short bubbles, like separate messages in a chat app;
  // anything that looks like real help stays one message. replyParts decides, the same way for a whole reply and for
  // the part of it that has streamed in so far: the paragraphs between blank lines, when there are 2 to SPLIT_PARTS
  // of them, each at most SPLIT_CHARS characters (spaces not counted), and nothing in the reply is code, a list, a
  // heading, a table, a quote or a rule, or written on her little note (小纸条: how the demon Nezuko writes help down).
  // Otherwise null: one message, as before. Her bracket actions are ordinary words here. streaming: the reply is still
  // coming in; when its text ends with a blank line the next paragraph is on its way, so one paragraph is enough then
  // (app.js shows it with her typing after it). A finished reply needs two.
  const SPLIT_PARTS = 4, SPLIT_CHARS = 80;
  const NOT_CHAT = [/```|~~~|`/, /小纸条/, /^[ \t]{0,3}#{1,6}\s/m, /^[ \t]*(?:[-*+•][ \t]|\d+[.)][ \t]|\d+、|[一二三四五六七八九十]+、)/m, /^[ \t]*>/m, /^[ \t]*\|/m, /\|[ \t]*:?-{3,}/, /^[ \t]*(?:-{3,}|\*{3,}|_{3,}|={3,})[ \t]*$/m];
  const MORE_COMING = /\n[ \t]*\n\s*$/;
  function replyParts(text, streaming = false) {
    const raw = String(text || '').replace(/\r\n?/g, '\n'), whole = raw.trim();
    if (!whole || NOT_CHAT.some(pattern => pattern.test(raw))) return null;
    const parts = whole.split(/\n[ \t]*\n\s*/).map(part => part.trim()).filter(Boolean);
    if (parts.length < (streaming && MORE_COMING.test(raw) ? 1 : 2) || parts.length > SPLIT_PARTS) return null;
    return parts.every(part => Array.from(part.replace(/\s+/g, '')).length <= SPLIT_CHARS) ? parts : null;
  }
  // How long she seems to type a bubble: PAUSE_MIN, PAUSE_PER_CHAR more per character, at most PAUSE_MAX.
  // REPLY_WAIT: the most a reply may be held back in all.
  const PAUSE_MIN = 400, PAUSE_MAX = 1200, PAUSE_PER_CHAR = 20, REPLY_WAIT = 3000;
  function replyPause(part) { return clamp(PAUSE_MIN + Array.from(String(part || '').replace(/\s+/g, '')).length * PAUSE_PER_CHAR, PAUSE_MIN, PAUSE_MAX); }
  // The bubbles of a reply that streams in. pace is {shown, at, due, left}: how many bubbles show, when the last one
  // appeared, when the next one may (null until it has come in), and how much waiting this reply still has. The first
  // bubble shows at once. Each next one shows once it has come in and replyPause(it) has passed since the one before;
  // when the model wrote it in less time than that, the difference is waited for, out of what is left. parts are the
  // parts that have come in so far (replyParts); the last one may still be growing.
  function replyPace(now) { return { shown: 1, at: now, due: null, left: REPLY_WAIT }; }
  function replyStep(pace, parts, now) {
    let { shown, at, due, left } = pace;
    while (shown < parts.length) {
      if (due === null) { const wait = Math.min(left, Math.max(0, at + replyPause(parts[shown]) - now)); due = now + wait; left -= wait; }
      if (now < due) break;
      shown++; at = due; due = null;
    }
    return { shown, at, due, left };
  }
  // ---- Her words read aloud ----
  // With her voice on (app.js plays it; voice.mjs of the local service asks the model service for it) only what she says out
  // loud is read: not her actions in brackets, code, links, citation numbers, Markdown marks or emoji. Real help (code, a list,
  // steps, a heading, a table, a quote, her little note: NOT_CHAT; or a paragraph longer than SPEAK_PARAGRAPH, or more than
  // SPEAK_TOTAL characters in all: a long explanation) is read only up to her own opening line, the text before the first
  // such line. The demon Nezuko holds a bamboo muzzle: only her little sounds (嗯嗯！, 唔…, see HUM) are read, never her words
  // and never what she writes on her note. whole: read all of it (her good night, a bedtime story), help or not.
  // speechPlan cuts what is read into chunks, one request each: the first sentence alone, so that her voice starts early (one
  // shorter than SPEAK_FIRST, such as 嗯嗯！, takes the next sentence with it, up to SPEAK_FIRST_MAX), then the sentences of each
  // paragraph (a chat bubble) in groups up to SPEAK_CHUNK characters; a chunk never spans two paragraphs, and a sentence longer
  // than SPEAK_CHUNK is cut at its commas. The same text always gives the same chunks, so a reply read while it came in and read
  // again with the speaker button is found in the local service's cache. While a reply streams in (done false) a chunk is ready
  // once the sentence after it has started, or its paragraph has ended and SPEAK_LOOKAHEAD characters of the next one have come
  // (to see whether real help starts there); a ready chunk never changes. A chunk made only of little sounds is marked hum: the
  // local service asks for those to be hummed (a short 嗯嗯！ alone came out as a 0.1 s click on 2026-10-09). SPEAK_LIMIT: the
  // most characters one reply reads. talk (on the phone, app.js 打电话): all she says is read, never cut short as real help; it
  // still stops where real help starts (a list, a heading, code: that she writes in the chat) and before her little note.
  const SPEAK_FIRST = 6, SPEAK_FIRST_MAX = 60, SPEAK_CHUNK = 80, SPEAK_PARAGRAPH = 100, SPEAK_TOTAL = 240, SPEAK_LIMIT = 800, SPEAK_LOOKAHEAD = 3;
  const visible = text => Array.from(String(text || '').replace(/\s+/g, '')).length;
  // A line where real help starts: a heading, a list item, a quote, a table row, a rule or a code fence; and her little note.
  const HELP_LINE = /^[ \t]{0,3}(?:#{1,6}\s|>|\||(?:[-*+•][ \t]|\d+[.)][ \t]|\d+、|[一二三四五六七八九十]+、)|(?:-{3,}|\*{3,}|_{3,}|={3,})[ \t]*$|```|~~~)/;
  const NOTE = /[（(][^（）()\n]*小纸条/;
  // Her little sounds: 嗯, 唔, 呜, 呣 and 哼 on their own (not inside a word), with the punctuation after them.
  const HUM = /(?<![\p{L}\p{N}])([嗯唔呜呣哼]+)(?=[^\p{L}\p{N}]|$)([～~…！!？?。，,、]*)/gu;
  const EMOJI = /[\p{Extended_Pictographic}\u{FE0F}\u{200D}\u{20E3}\u{1F3FB}-\u{1F3FF}♡♥☆★✧✦♪♫]/gu;
  // Pictures and addresses go and a link keeps its words; before the actions in brackets go, as a link's address is in brackets too.
  const unlink = text => text.replace(/!\[[^\]]*\]\([^)]*\)/g, '').replace(/\[([^\]]+)\]\((?:[^()\s]|\([^)]*\))*\)/g, '$1')
    .replace(/<https?:\/\/[^>]*>/gi, '').replace(/https?:\/\/[^\s)）\]]+/gi, '');
  // One line of her words, plain: Markdown marks, citation numbers, HTML tags and emoji go; a tilde between words becomes a comma
  // (好呀～今天 is a pause), other tildes go.
  function plainLine(line) {
    return line
      .replace(/\[\^?\d+\]|【\d+】|\[\d+(?:[,，、]\s*\d+)+\]/g, '').replace(/<\/?[a-z][^>]*>/gi, '')
      .replace(/^[ \t]{0,3}(?:#{1,6}\s+|>\s?|[-*+•][ \t]+|\d+[.)][ \t]+|\d+、|[一二三四五六七八九十]+、)/, '')
      .replace(/\*\*|__|~~|(?<![\p{L}\p{N}])[*_](?=\S)|(?<=\S)[*_](?![\p{L}\p{N}])/gu, '').replace(/\|/g, ' ')
      .replace(EMOJI, '').replace(/[～~]+(?=[\p{L}\p{N}])/gu, '，').replace(/[～~]+/g, '');
  }
  // Spaces stay only between words in Latin letters: the speech service reads Chinese best without them.
  const tidy = text => text.replace(/\s+/g, ' ').replace(/ (?=[\p{Script=Han}\p{P}])|(?<=[\p{Script=Han}\p{P}]) /gu, '').trim();
  // A paragraph cut into sentences: each ends with 。！？!?；; (and the closing quotes after it), an ellipsis at its end, or a full
  // stop after a Latin letter. closed: something follows it, so it can no longer grow; the rest (no end yet) is never closed.
  const ENDS = '。！？!?；;', CLOSERS = '”’」』》）)"\'';
  function sentencesOf(text) {
    const out = []; let start = 0, i = 0;
    while (i < text.length) {
      const ch = text[i]; let end = -1;
      if (ENDS.includes(ch)) end = i + 1;
      else if (ch === '…') { let j = i; while (j < text.length && text[j] === '…') j++; if (j < text.length && !/\s/.test(text[j]) && !ENDS.includes(text[j]) && !CLOSERS.includes(text[j])) { i = j; continue; } end = j; }
      else if (ch === '.' && /[A-Za-z]/.test(text[i - 1] || '') && (i + 1 >= text.length || /\s/.test(text[i + 1]))) end = i + 1;
      if (end < 0) { i++; continue; }
      while (end < text.length && (ENDS.includes(text[end]) || text[end] === '…' || CLOSERS.includes(text[end]))) end++;
      out.push({ text: text.slice(start, end), closed: end < text.length }); start = i = end;
    }
    if (start < text.length && text.slice(start).trim()) out.push({ text: text.slice(start), closed: false });
    return out;
  }
  // A sentence longer than SPEAK_CHUNK, in pieces at its commas (or, without commas, every 280 characters for the service's limit).
  function cutLong(sentence) {
    if (visible(sentence) <= SPEAK_CHUNK) return [sentence];
    const pieces = [], parts = sentence.match(/[^，,、：:]+[，,、：:]*|[，,、：:]+/g) || [sentence];
    let piece = '';
    for (const part of parts) { if (piece && visible(piece + part) > SPEAK_CHUNK) { pieces.push(piece); piece = ''; } piece += part; }
    if (piece) pieces.push(piece);
    return pieces.flatMap(item => visible(item) <= 280 ? [item] : (Array.from(item).join('').match(/[\s\S]{1,280}/gu) || []));
  }
  const humsOf = text => [...text.matchAll(HUM)].map(match => match[1] + match[2].replace(/[～~]/g, '…')).join('');
  const onlyHums = text => !!text && text.replace(HUM, '').replace(/[\s\p{P}]/gu, '') === '';
  // What is read of a reply: {serious, chunks:[{text, ready, hum}]}. persona 'human' or 'demon'; done: the text is complete (a whole
  // reply, or a chat bubble that has finished); whole: read all of it.
  function speechPlan(text, persona = 'human', { done = false, whole = false, talk = false } = {}) {
    const demon = persona === 'demon';
    let raw = String(text || '').replace(/\r\n?/g, '\n');
    // Code goes (to the end of the text while a fence or a backtick is still open), and so do her actions in brackets (an open one
    // at the end too, until it closes).
    raw = raw.replace(/(^|\n)(```|~~~)[^\n]*(?:\n[\s\S]*?(?:\n\2[^\n]*(?=\n|$)|$)|$)/g, '$1\n').replace(/`[^`\n]*(?:`|$)/gm, '');
    const help = !whole && !talk && NOT_CHAT.some(pattern => pattern.test(String(text || '')));
    // The part that can be read: real help is read up to its first line of help; the demon's note is never read.
    let region = raw, regionDone = done;
    const lines = raw.split('\n'), helpAt = whole ? -1 : lines.findIndex(line => HELP_LINE.test(line));
    if (helpAt >= 0) { region = lines.slice(0, helpAt).join('\n'); regionDone = true; }
    const note = region.search(NOTE);
    if (note >= 0) { region = region.slice(0, note); regionDone = true; }
    region = unlink(region).replace(/[（(][^（）()\n]*[）)]/g, '').replace(/[（(][^（）()\n]*$/, '');
    const blocks = region.split(/\n+/), paragraphs = [];
    blocks.forEach((block, index) => {
      const words = tidy(plainLine(block)); if (!words) return;
      const last = index === blocks.length - 1, next = blocks.slice(index + 1).join('');
      // A paragraph has ended when the text goes on past it (with enough of the next one to see what it is) or the text is complete.
      paragraphs.push({ text: words, done: last ? regionDone : regionDone || visible(next) >= SPEAK_LOOKAHEAD });
    });
    const spoken = paragraphs.reduce((sum, paragraph) => sum + visible(paragraph.text), 0);
    const serious = help || !whole && !talk && (paragraphs.some(paragraph => visible(paragraph.text) > SPEAK_PARAGRAPH) || spoken > SPEAK_TOTAL);
    const chunks = [];
    if (demon) {
      // Her little sounds, one chunk per paragraph (a demon reply is a few words); ready when the paragraph has ended.
      for (const paragraph of paragraphs) { const hums = humsOf(paragraph.text); if (hums) chunks.push({ text: /[\p{P}]$/u.test(hums) ? hums : hums + '。', ready: paragraph.done, hum: true }); }
      return { serious, chunks: serious ? chunks.slice(0, 1) : chunks };
    }
    let total = 0;
    for (const [index, paragraph] of paragraphs.entries()) {
      const sentences = sentencesOf(paragraph.text).flatMap(sentence => cutLong(sentence.text).map((piece, at, all) => ({ text: piece.trim(), closed: at < all.length - 1 || sentence.closed || paragraph.done }))).filter(sentence => sentence.text);
      let at = 0;
      if (index === 0 && sentences.length) {
        // The first chunk: the first sentence, with the next one when it is tiny.
        let first = sentences[0].text, ready = sentences[0].closed; at = 1;
        if (visible(first) < SPEAK_FIRST && sentences[1]) {
          if (visible(first + sentences[1].text) <= SPEAK_FIRST_MAX) { first += sentences[1].text; ready = sentences[1].closed; at = 2; }
        } else if (visible(first) < SPEAK_FIRST && !paragraph.done) ready = false;
        chunks.push({ text: first, ready, hum: onlyHums(first) }); total += visible(first);
        if (serious) break;
      }
      while (at < sentences.length && total < SPEAK_LIMIT) {
        let group = sentences[at].text, ready = sentences[at].closed; at++;
        while (at < sentences.length && visible(group + sentences[at].text) <= SPEAK_CHUNK) { group += sentences[at].text; ready = sentences[at].closed; at++; }
        // A group that could still take the next sentence (still coming in) is not ready yet.
        if (at >= sentences.length && !paragraph.done) ready = false;
        chunks.push({ text: group, ready, hum: onlyHums(group) }); total += visible(group);
      }
      if (serious || total >= SPEAK_LIMIT) break;
    }
    return { serious, chunks };
  }
  // Talking on the phone (app.js, 打电话): when you start and when you have finished speaking, from the microphone's loudness
  // (the root mean square of a frame, 0 to 1). You start once it stays at the threshold or above for CALL_VAD.startMs; you have
  // finished after CALL_VAD.endMs below it; a turn is cut at CALL_VAD.maxMs; one shorter than CALL_VAD.minMs from start to end
  // is dropped (a cough, a click). While her voice plays the threshold is CALL_VAD.raise times higher, so that her own voice from
  // a loudspeaker is not taken for yours. callVad() keeps the state for a live microphone, one frame at a time; callSegments()
  // runs it over a list of loudnesses (one per frameMs) and gives the turns that would be sent.
  const CALL_VAD = Object.freeze({ threshold: 0.02, startMs: 150, endMs: 800, maxMs: 30000, minMs: 500, raise: 2.5 });
  function callVad(options = {}) {
    const o = { ...CALL_VAD, ...options };
    let loudSince = null, start = null, quietSince = null;
    return {
      // One frame at time `at` (ms): {type:'start', start} when you have begun, {type:'end', start, end, cut, short} when you have
      // finished (end: where the quiet began, or the moment a long turn was cut), otherwise null.
      push(at, level, { speaking = false } = {}) {
        const loud = Number(level) >= o.threshold * (speaking ? o.raise : 1);
        if (start === null) {
          if (!loud) { loudSince = null; return null; }
          if (loudSince === null) loudSince = at;
          if (at - loudSince < o.startMs) return null;
          start = loudSince; quietSince = null;
          return { type: 'start', start };
        }
        if (loud) quietSince = null; else if (quietSince === null) quietSince = at;
        const quiet = quietSince !== null && at - quietSince >= o.endMs;
        if (!quiet && at - start < o.maxMs) return null;
        const end = quiet ? quietSince : at, turn = { type: 'end', start, end, cut: !quiet, short: end - start < o.minMs };
        start = null; loudSince = null; quietSince = null;
        return turn;
      },
      // Forget a turn under way (muted, hung up).
      reset() { start = null; loudSince = null; quietSince = null; },
      get talking() { return start !== null; },
    };
  }
  function callSegments(levels, { frameMs = 20, ...options } = {}) {
    const vad = callVad(options), turns = [];
    (Array.isArray(levels) ? levels : []).forEach((level, index) => {
      const event = vad.push(index * frameMs, level);
      if (event?.type === 'end' && !event.short) turns.push({ start: event.start, end: event.end, cut: event.cut });
    });
    return turns;
  }
  // All that is read of a complete text, as one string (for the tests and the usage notes).
  const speechText = (text, persona = 'human', options = {}) => speechPlan(text, persona, { ...options, done: true }).chunks.map(chunk => chunk.text).join('');
  // The detail filled in when a message is kept as a moment ("记进回忆"): its words without the actions in brackets, code
  // blocks, pictures, addresses and Markdown marks (inline code keeps its words), on one line (lines run on after a comma when
  // they do not end in punctuation), at most max characters (cut with an ellipsis). A message that is nothing but those gives ''.
  function momentDetail(text, max = 60) {
    const raw = unlink(String(text || '').replace(/\r\n?/g, '\n').replace(/(^|\n)(```|~~~)[^\n]*(?:\n[\s\S]*?(?:\n\2[^\n]*(?=\n|$)|$)|$)/g, '$1\n').replace(/`([^`\n]*)(?:`|$)/gm, '$1'))
      .replace(/[（(][^（）()\n]*[）)]/g, '');
    const lines = raw.split(/\n+/).map(line => plainLine(line).replace(/\s+/g, ' ').trim()).filter(Boolean);
    const words = lines.reduce((all, line) => all ? all + (/\p{P}$/u.test(all) ? '' : '，') + line : line, ''), list = Array.from(words);
    return list.length > max ? list.slice(0, max - 1).join('') + '…' : words;
  }
  // ---- The focus timer ----
  // A round of focus, or the short break after it, as plain data: {id, kind:'focus'|'break', minutes, startedAt, pausedAt,
  // pausedMs}. app.js keeps it in localStorage, so a reload picks the same round up again. All times are milliseconds of one
  // clock, which the caller passes in as now. Nothing here counts ticks: what is left is always worked out from these
  // timestamps, so a tab in the background, a sleeping computer or a reload cannot make the countdown drift.
  // A round lasts FOCUS_MIN to FOCUS_MAX minutes and a break FOCUS_BREAK; a round ended early after less than FOCUS_KEEP
  // milliseconds of focus is not recorded. HUSH_GAP: she whispers her reminder at most this often.
  const FOCUS_MIN = 5, FOCUS_MAX = 120, FOCUS_BREAK = 5, FOCUS_KEEP = 5 * 60000, HUSH_GAP = 5000;
  const wholeNumber = value => Number.isSafeInteger(value) && value >= 0;
  // The minutes of a round as a whole number within the limits ("25" and 25 alike), or null.
  function focusMinutes(value) {
    const minutes = typeof value === 'string' && /^\s*\d{1,3}\s*$/.test(value) ? Number(value) : value;
    return Number.isInteger(minutes) && minutes >= FOCUS_MIN && minutes <= FOCUS_MAX ? minutes : null;
  }
  function focusStart(now, minutes, kind = 'focus', id = '') {
    return { id: String(id), kind: kind === 'break' ? 'break' : 'focus', minutes, startedAt: now, pausedAt: null, pausedMs: 0 };
  }
  const focusTotal = timer => timer.minutes * 60000;
  // Milliseconds of the round done so far: the time since it started, less the pauses, and never more than the whole round.
  function focusElapsed(timer, now) { return clamp((timer.pausedAt ?? now) - timer.startedAt - timer.pausedMs, 0, focusTotal(timer)); }
  function focusRemaining(timer, now) { return focusTotal(timer) - focusElapsed(timer, now); }
  // Pausing keeps what is left; resuming adds the pause to pausedMs. A round that is over cannot be paused.
  function focusPause(timer, now) { return timer.pausedAt !== null || focusRemaining(timer, now) <= 0 ? timer : { ...timer, pausedAt: now }; }
  function focusResume(timer, now) { return timer.pausedAt === null ? timer : { ...timer, pausedMs: timer.pausedMs + Math.max(0, now - timer.pausedAt), pausedAt: null }; }
  // What app.js stored, read back after a reload: the same timer, or null when it is not one (then the page starts idle).
  // A timer that claims to have started later than now (beyond a minute of clock difference) is not believed.
  function focusRestore(saved, now) {
    if (!saved || typeof saved !== 'object' || !['focus', 'break'].includes(saved.kind)) return null;
    const minutes = !Number.isInteger(saved.minutes) ? null : saved.kind === 'break' ? (saved.minutes >= 1 && saved.minutes <= 60 ? saved.minutes : null) : focusMinutes(saved.minutes);
    if (minutes === null || !wholeNumber(saved.startedAt) || saved.startedAt <= 0 || saved.startedAt > now + 60000 || !wholeNumber(saved.pausedMs)) return null;
    if (saved.pausedAt !== null && (!wholeNumber(saved.pausedAt) || saved.pausedAt < saved.startedAt)) return null;
    return { id: typeof saved.id === 'string' ? saved.id.slice(0, 80) : '', kind: saved.kind, minutes, startedAt: saved.startedAt, pausedAt: saved.pausedAt, pausedMs: saved.pausedMs };
  }
  // "24:59": the whole seconds still to go, rounded up, so it shows 25:00 at the start and 00:00 only when the round is over.
  function focusClock(ms) {
    const seconds = Math.max(0, Math.ceil(ms / 1000));
    return String(Math.floor(seconds / 60)).padStart(2, '0') + ':' + String(seconds % 60).padStart(2, '0');
  }
  // What the local service records about a round: when it started, how long it was meant to be, the seconds really spent
  // focusing (pauses do not count) and whether it ran to the end.
  function focusRecord(timer, now) {
    return { id: timer.id, startedAt: timer.startedAt, minutes: timer.minutes, focusedSeconds: Math.floor(focusElapsed(timer, now) / 1000), completed: focusRemaining(timer, now) <= 0 };
  }
  // The scene behind everything (app.js, "场景"): what drifts across the moonlit page, by the season, the weather and the
  // time of day. The season goes by the date (northern hemisphere): March to May cherry petals; June to August a few
  // dandelion seeds by day and fireflies at night; September and October osmanthus florets, November falling leaves;
  // December to February plum blossoms. The weather (weather.mjs's sceneWeather; only with a city set and the weather on)
  // lies over it: light, steady or heavy rain, or snow. Rain thins out the season's things and puts the fireflies away. A
  // cloudy or foggy sky dims the moon behind a thin haze; heavy rain or a thunderstorm only darkens the page a little (no
  // lightning: flashes glare, and are unsafe for people who are sensitive to light); a clear night brightens the moon. By
  // day the moon is fainter; the sky never turns blue. Everything that drifts is a CSS animation of transform and opacity.
  const SCENE_WEATHERS = ['clear', 'cloudy', 'fog', 'drizzle', 'rain', 'storm', 'snow'];
  // How many of each drift across the page: [computer, phone]. A special day doubles the season's kind; while you focus
  // there are half as many, SCENE_CALM times slower; there are never more than SCENE_CAP.
  const SCENE_COUNTS = { sakura: [12, 7], dandelion: [8, 5], firefly: [10, 6], osmanthus: [14, 8], leaves: [10, 6], plum: [12, 7], drizzle: [26, 14], rain: [44, 24], storm: [64, 32], snow: [40, 22] };
  const SCENE_CAP = [96, 48], SCENE_CALM = 1.6, DAY_MS = 86400000;
  // How each weather looks. moon: times the moon's usual brightness (a clear sky only counts at night); glow: the light
  // around the moon at night; haze: the thin fog; shade: how much heavy rain or a thunderstorm darkens the page (0 to 1).
  // none: no weather to go by (no city, or the weather is off).
  const SCENE_LOOKS = {
    none: { moon: 1, glow: 0.55, haze: 0, shade: 0 },
    clear: { moon: 1.25, glow: 1, haze: 0, shade: 0 },
    cloudy: { moon: 0.62, glow: 0.2, haze: 0.45, shade: 0 },
    fog: { moon: 0.5, glow: 0.12, haze: 1, shade: 0 },
    drizzle: { moon: 0.75, glow: 0.25, haze: 0.3, shade: 0 },
    rain: { moon: 0.6, glow: 0.12, haze: 0.4, shade: 0.35 },
    storm: { moon: 0.42, glow: 0, haze: 0.5, shade: 1 },
    snow: { moon: 0.78, glow: 0.3, haze: 0.3, shade: 0 }
  };
  // The moon's brightness by day and by night, before the weather.
  const SCENE_DAY_MOON = 0.62, SCENE_NIGHT_MOON = 1.15;
  // The season by the month: spring (3 to 5), summer (6 to 8), autumn (9 to 11), winter (12 to 2).
  function sceneSeason(date) {
    const month = date.getMonth() + 1;
    return month >= 3 && month <= 5 ? 'spring' : month >= 6 && month <= 8 ? 'summer' : month >= 9 && month <= 11 ? 'autumn' : 'winter';
  }
  // What the season sends drifting: cherry petals; dandelion seeds by day, fireflies at night; osmanthus (September and
  // October), then leaves (November); plum blossoms.
  function sceneFlora(date, day = true) {
    const season = sceneSeason(date);
    if (season === 'spring') return 'sakura';
    if (season === 'summer') return day ? 'dandelion' : 'firefly';
    if (season === 'autumn') return date.getMonth() === 10 ? 'leaves' : 'osmanthus';
    return 'plum';
  }
  // Day or night. With today's sunrise and sunset (milliseconds, from the weather) it is day between the two; the same times
  // of day count for the days around, so yesterday's answer still works just after midnight. Without them, by the clock:
  // about 6 to 18 at the equinoxes, 5 to 19 at midsummer and 7 to 17 at midwinter.
  function sceneDaytime(date, sun = null) {
    const at = date.getTime();
    if (sun && Number.isFinite(sun.rise) && Number.isFinite(sun.set) && sun.set > sun.rise && sun.set - sun.rise < DAY_MS) return ((at - sun.rise) % DAY_MS + DAY_MS) % DAY_MS < sun.set - sun.rise;
    const days = (at - new Date(date.getFullYear(), 0, 1).getTime()) / DAY_MS, half = 6 + Math.sin(2 * Math.PI * (days - 80) / 365.25);
    return Math.abs(date.getHours() + date.getMinutes() / 60 - 12) < half;
  }
  // The moon's phase from today's lunar day (农历初几, from GET /api/today): new on the first, full around the 15th or 16th.
  // A new moon falls on average halfway through the first day, so the moon's age is the lunar day less 1.5, plus the part
  // of today gone by (hours). lit: how much of its face is lit (0 to 1); waxing: growing, lit on its right as seen from the
  // northern hemisphere. Not a lunar day: null.
  const SYNODIC = 29.530588;
  function moonShape(lunarDay, hours = 12) {
    if (!Number.isInteger(lunarDay) || lunarDay < 1 || lunarDay > 30) return null;
    const age = Math.max(0, lunarDay - 1.5 + clamp(hours, 0, 24) / 24), phase = age % SYNODIC / SYNODIC;
    return { age, lit: (1 - Math.cos(2 * Math.PI * phase)) / 2, waxing: phase < 0.5 };
  }
  // How much of a circle of radius 1 another one covers when its centre lies d away (0 to 2).
  const circleOverlap = d => d >= 2 ? 0 : d <= 0 ? 1 : (2 * Math.acos(d / 2) - d / 2 * Math.sqrt(4 - d * d)) / Math.PI;
  // A CSS mask-image that shapes the moon's disc for its phase: the lit part shows whole, the dark side keeps a little of
  // the disc (dark). A crescent is the disc less a circle moved towards its dark side; a gibbous moon is where the disc and
  // a circle moved towards its lit side overlap, so the line between light and dark bulges the right way. The circle is
  // moved as far as makes the lit part as big as the phase says. A nearly full moon (or no phase): '' (no mask).
  function moonMask(shape, dark = 0.28) {
    if (!shape || shape.lit >= 0.97) return '';
    const lit = clamp(shape.lit, 0, 1), crescent = lit < 0.5, target = crescent ? 1 - lit : lit;
    let low = 0, high = 2;
    for (let step = 0; step < 32; step++) { const middle = (low + high) / 2; if (circleOverlap(middle) > target) low = middle; else high = middle; }
    const shift = (low + high) / 4 * 100, x = 50 + (crescent === shape.waxing ? -shift : shift), faint = `rgba(0,0,0,${dark})`;
    return `radial-gradient(50% 50% at ${x.toFixed(1)}% 50%, ${crescent ? faint : '#000'} 94%, ${crescent ? '#000' : faint} 100%)`;
  }
  // Everything the page draws for the scene at this moment. weather: one of SCENE_WEATHERS, or '' for none; sun: today's
  // sunrise and sunset; special: a special day (twice the season's kind); phone: a small screen (fewer of everything);
  // calm: you are focusing (half as many, slower); moving: the character's motion is on and the system does not ask for less
  // motion (when not, nothing drifts; the moon and the haze stay as they are); lunarDay: today's lunar day, for the moon.
  // Returns {season, flora, day, weather, bits:{flora, fall}, slow, moon, glow, haze, shade, mask}.
  function scenePlan({ now = new Date(), weather = '', sun = null, special = false, phone = false, calm = false, moving = true, lunarDay = 0 } = {}) {
    const day = sceneDaytime(now, sun), flora = sceneFlora(now, day), kind = SCENE_WEATHERS.includes(weather) ? weather : '';
    const count = name => SCENE_COUNTS[name][phone ? 1 : 0], cap = SCENE_CAP[phone ? 1 : 0];
    let blooms = count(flora) * (special ? 2 : 1), fall = SCENE_COUNTS[kind] ? count(kind) : 0;
    if (flora === 'firefly' && ['rain', 'storm', 'snow'].includes(kind)) blooms = 0;
    else if (kind === 'storm') blooms = Math.ceil(blooms / 4);
    else if (kind === 'rain' || flora === 'firefly' && kind === 'drizzle') blooms = Math.ceil(blooms / 2);
    if (calm) { blooms = Math.ceil(blooms / 2); fall = Math.ceil(fall / 2); }
    if (!moving) { blooms = 0; fall = 0; }
    fall = Math.min(fall, cap); blooms = Math.min(blooms, cap - fall);
    const look = SCENE_LOOKS[kind || 'none'], hundredths = value => Math.round(value * 100) / 100;
    return { season: sceneSeason(now), flora, day, weather: kind, bits: { flora: blooms, fall }, slow: calm ? SCENE_CALM : 1,
      moon: hundredths((day ? SCENE_DAY_MOON : SCENE_NIGHT_MOON) * (day && kind === 'clear' ? 1 : look.moon)), glow: day ? 0 : look.glow, haze: look.haze, shade: look.shade,
      mask: moonMask(moonShape(lunarDay, now.getHours() + now.getMinutes() / 60)) };
  }
  // A number from 0 to 1 that is always the same for one (index, salt): each bit keeps its place, size and pace whenever
  // the page draws the scene again.
  function sceneRandom(index, salt) { const x = Math.sin((index + 1) * 12.9898 + salt * 78.233) * 43758.5453; return x - Math.floor(x); }
  // How each kind looks and moves, as [low, high]: size (px; h is its height to its width), t (seconds to cross the page),
  // dx (how far it drifts sideways on the way, px), sway (to either side, px) and st (seconds for one sway), turn (whether
  // it spins a full turn each sway; leaves also flip), a (opacity). Rain: len (px) and a tilt along its drift. Fireflies:
  // low (where they hover, % from the top), roam (how far they wander, px) and blink (seconds).
  const SCENE_STYLES = {
    sakura: { size: [3, 6], h: 1.8, t: [16, 24], dx: [-170, -70], sway: [12, 28], st: [3, 5], turn: true, a: [0.26, 0.38] },
    dandelion: { size: [6, 9], h: 1, t: [24, 34], dx: [-160, 140], sway: [16, 32], st: [4, 6.5], turn: false, a: [0.32, 0.5], rise: true },
    firefly: { size: [12, 20], t: [10, 18], low: [40, 92], roam: [36, 90], blink: [2.6, 4.6], a: [0.7, 1] },
    osmanthus: { size: [6, 9], h: 1, t: [13, 20], dx: [-110, 30], sway: [8, 20], st: [2.2, 3.8], turn: true, a: [0.55, 0.8] },
    leaves: { size: [12, 18], h: 0.6, t: [11, 17], dx: [-240, -60], sway: [30, 64], st: [2.4, 3.6], turn: true, a: [0.5, 0.74] },
    plum: { size: [9, 13], h: 1, t: [15, 23], dx: [-130, 10], sway: [12, 26], st: [3, 5], turn: true, a: [0.5, 0.7] },
    snow: { size: [2.5, 6], h: 1, t: [9, 16], dx: [-70, 50], sway: [14, 34], st: [3, 5.5], turn: false, a: [0.55, 0.9] },
    drizzle: { size: [1, 1], len: [16, 26], t: [1, 1.5], dx: [-40, -18], a: [0.2, 0.32] },
    rain: { size: [1, 1.2], len: [34, 54], t: [0.62, 0.95], dx: [-95, -50], a: [0.3, 0.46] },
    storm: { size: [1.2, 1.7], len: [56, 84], t: [0.42, 0.66], dx: [-190, -120], a: [0.34, 0.52] }
  };
  // The bits of one kind, count of them; slow stretches their times (while you focus). Each one is a single element with a
  // single animation (Web Animations, element.animate(frames, {duration, delay, iterations: Infinity})): its sway and spin
  // are written into the frames, so nothing is nested and no CSS variable is read while it runs. In headless Chrome with the
  // CPU four times slower, 60 bits animated this way kept 101 frames a second where two nested CSS animations reading
  // variables kept 31. Each bit: kind, variant (0 to 2, a colour), x and y (% from the left and top of the page), width and
  // height (px), a (opacity), duration and delay (ms; the delay is negative, so they are already on their way when the page
  // opens, spread through the loop) and frames, which change only transform and opacity.
  // Falling things (and dandelion seeds rising) cross the page in 24 straight steps that sway to either side `cycles` times
  // (at most 4, so each sway has six steps or more) and spin a full turn each sway (leaves flip over too); rain falls straight along its tilt; fireflies wander a small loop
  // and blink a few times on the way round.
  const SCENE_STEPS = 24;
  function sceneBits(kind, count, slow = 1) {
    const style = SCENE_STYLES[kind], bits = [];
    if (!style) return bits;
    const span = ([low, high], r) => low + (high - low) * r, fixed = value => Math.round(value * 100) / 100;
    for (let index = 0; index < count; index++) {
      const r = salt => sceneRandom(index, salt), crossing = span(style.t, r(3)), t = crossing * slow, size = fixed(span(style.size, r(2))), a = fixed(span(style.a, r(4)));
      const bit = { kind, variant: index % 3, x: fixed((index * 0.618034 + r(1) * 0.25) % 1 * 112 - 4), y: 0, width: size, height: size, a, duration: Math.round(t * 1000), delay: -Math.round((index + r(9)) / count * t * 1000), frames: [] };
      if (style.len) {
        // A streak of rain leans the way it drifts (about 1100 px down for dx across).
        const dx = Math.round(span(style.dx, r(6))), lean = `rotate(${fixed(Math.atan2(-dx, 1100) * 180 / Math.PI)}deg)`;
        bit.height = Math.round(span(style.len, r(5)));
        bit.frames = [{ offset: 0, transform: `translate3d(0px,-12vh,0px) ${lean}`, opacity: 0 }, { offset: 0.06, transform: `translate3d(${fixed(dx * 0.06)}px,-4.8vh,0px) ${lean}`, opacity: a }, { offset: 1, transform: `translate3d(${dx}px,108vh,0px) ${lean}`, opacity: a }];
      } else if (style.roam) {
        // A figure of eight around where it hovers, the light coming and going `blinks` times on the way round.
        const reach = span(style.roam, r(13)), tall = reach * (0.4 + r(7) * 0.4), phase = r(6) * 2 * Math.PI, blinks = Math.max(2, Math.round(crossing / span(style.blink, r(14))));
        bit.y = fixed(span(style.low, r(5)));
        for (let step = 0; step <= 24; step++) {
          const turn = 2 * Math.PI * step / 24, glow = 0.5 - 0.5 * Math.cos(turn * blinks);
          bit.frames.push({ offset: fixed(step / 24), transform: `translate3d(${fixed(reach * Math.sin(turn + phase))}px,${fixed(tall * Math.sin(2 * turn + phase))}px,0px)`, opacity: fixed(0.04 + (a - 0.04) * glow) });
        }
      } else {
        const dx = Math.round(span(style.dx, r(6))), sway = Math.round(span(style.sway, r(7))), cycles = Math.min(4, Math.max(1, Math.round(crossing / span(style.st, r(8))))), phase = r(10) * 2 * Math.PI;
        const r0 = Math.round(r(11) * 360), turn = style.turn ? (r(12) < 0.5 ? -360 : 360) : 0, flip = kind === 'leaves';
        bit.height = fixed(size * style.h);
        for (let step = 0; step <= SCENE_STEPS; step++) {
          const part = step / SCENE_STEPS, x = dx * part + sway * Math.sin(2 * Math.PI * cycles * part + phase), y = style.rise ? 106 - 114 * part : -8 + 116 * part;
          const spin = turn ? ` rotate(${Math.round(r0 + turn * cycles * part)}deg)${flip ? ` rotateX(${Math.round(360 * cycles * part)}deg)` : ''}` : '';
          bit.frames.push({ offset: fixed(part), transform: `translate3d(${fixed(x)}px,${fixed(y)}vh,0px)${spin}`, opacity: step === 0 || step === SCENE_STEPS ? 0 : a });
        }
      }
      bits.push(bit);
    }
    return bits;
  }
  function inside(x, y, zone) { return Math.hypot((x-zone.x)/zone.rx, (y-zone.y)/zone.ry) <= 1; }
  function hitZone(x, y, map = zones) {
    for (const name of ['ribbon','nose','cheekLeft','cheekRight','crown','hairLeft','hairRight']) {
      if (inside(x,y,map[name])) return name;
    }
    return null;
  }
  const initialPose = () => ({ mode:'idle', gazeLX:0, gazeLY:0, gazeRX:0, gazeRY:0,
    headX:0, headY:0, tilt:0, bodyX:0, bodyY:0, scale:1,
    hairL:0, hairR:0, sleeveL:0, sleeveR:0, ribbon:0,
    closed:0, wide:0, blush:0, poke:0, pokeSide:0 });
  class MotionEngine {
    constructor(now = 0, enabled = true, persona = 'demon') {
      this.setPersona(persona);
      this.enabled=enabled; this.pose=initialPose(); this.pointer={x:512,y:340,active:false,overUI:false};
      this.lastMove=now; this.lastSample=now; this.previous=null; this.hasEntered=false;
      this.leftAt=-Infinity; this.exitTarget={x:512,y:340}; this.lookTarget=null; this.lookUntil=0;
      this.holdUntil=0; this.hoverZone=null; this.zoneSince=now; this.lastPet=0; this.petDirection=0; this.petTravel=0;
      this.petUntil=0; this.last={pet:-Infinity,cheek:-Infinity,nose:-Infinity,ribbon:-Infinity,surprise:-Infinity,greet:-Infinity,nod:-Infinity,blink:-Infinity,
        tilt:-Infinity,smile:-Infinity,blush:-Infinity,lean:-Infinity,drowsy:-Infinity,startle:-Infinity,happy:-Infinity,treat:-Infinity,flick:-Infinity,hush:-Infinity};
      // Keeping you company while you focus (setFocus): since when, and how far her slow breath has faded in (0 to 1).
      this.focusing=false; this.focusSince=now; this.breath=0;
      // Saying good night (setNight): 'off', 'awake' (she says it, or tells a bedtime story) or 'asleep', and how far her eyes
      // have closed in her sleep (0 to 1).
      this.night='off'; this.sleep=0;
      // Recent pokes on her cheeks and nose (their times), when she last warned, and until when she ignores pokes after a flick.
      this.pokes=[]; this.warnedAt=-Infinity; this.restUntil=0;
      this.pokeSide=0; this.typingUntil=0; this.inputPoint={x:512,y:850}; this.replyUntil=0;
      this.nextBlink=now+4300; this.nextIdleNod=now+6200; this.events=[];
      this.windL=0; this.windR=0; this.previousHeadX=0; this.smoothedHeadX=0;
      // Cues waiting to play, when the next may start, when you last touched her, and her invitation to pat her head.
      this.cues=[]; this.nextCue=0; this.touchedAt=-Infinity; this.inviteUntil=0; this.cueCount=0; this.cueName='';
      // Waiting for her first words (think): since when, and whether the relay has kept her waiting long (slow).
      this.thinking=false; this.thinkSince=now; this.slow=false;
      // Reading her words aloud (speak): whether she is speaking, how loud she is now (voiceLevel, 0 to 1) and its envelope (voiceEnv).
      // Listening to you talk into the microphone (listen): whether she is, and how far her listening look has eased in (0 to 1).
      this.speaking=false; this.voiceLevel=0; this.voiceEnv=0; this.listening=false; this.listenEase=0;
      // Idle (see AMBIENT_IDLE): when you last did anything, when the next little something may come, until when she looks around,
      // and how many she has done and the last one's name (for the tests).
      this.lastActivity=now; this.nextAmbient=0; this.ambientLookUntil=0; this.ambientCount=0; this.ambientName='';
    }
    setEnabled(enabled, now) {
      this.enabled=enabled; this.pose=initialPose(); this.previous=null; this.petTravel=0; this.petDirection=0;
      this.petUntil=0; this.lookUntil=0; this.holdUntil=0; this.typingUntil=0; this.replyUntil=0;
      this.windL=0; this.windR=0; this.lastMove=now; this.lastSample=now; this.nextBlink=now+4000;
      this.previousHeadX=0; this.smoothedHeadX=0; this.pokeSide=0;
      this.nextIdleNod=now+6500; this.hoverZone=null; this.events.length=0; this.lastActivity=now; this.nextAmbient=0; this.ambientLookUntil=0;
      this.cues.length=0; this.nextCue=0; this.touchedAt=-Infinity; this.inviteUntil=0; this.pokes.length=0; this.warnedAt=-Infinity; this.restUntil=0;
      Object.keys(this.last).forEach(key=>this.last[key]=-Infinity);
      // A round of focus carries on across the switch (the page runs it); her breath starts from rest again. So does a good
      // night: asleep, her eyes close again from open.
      this.focusSince=now; this.breath=0; this.sleep=0;
      if (!enabled) {this.pose.mode='paused';this.still();}
    }
    // With the motion off nothing moves, but sleeping is not a motion: her eyes stay shut while she is asleep.
    still() {
      if (this.night==='asleep') {this.pose.closed=1;this.pose.mode='sleep';}
      else if (this.pose.mode==='sleep') {this.pose.closed=0;this.pose.mode='paused';}
    }
    // Switch the portrait's touch zones, sway strength and status lines. The pose itself carries over.
    setPersona(persona) {
      this.persona=personaZones[persona] ? persona : 'demon';
      this.zones=personaZones[this.persona]; this.style=personaStyles[this.persona]; this.hoverZone=null;
    }
    // While she keeps you company the status line stays quiet: only her whispered reminder gets through. Saying good night,
    // and asleep, she says nothing of her own (app.js gives her words). ms: how long the line stays (1.6 s unless given).
    say(key,ms) { if (this.focusing && key!=='hush' || this.night!=='off') return; this.notice(this.style.notices[key],ms); }
    // Waiting for her first words (app.js sends it from the moment you send until the first words come in, or the turn ends):
    // she thinks it over, looking up a little with her head tilted, and says her "let me think" line once. slowNow(): the relay
    // has kept her waiting a while (app.js says when): she says so, and her status line stays on it until the words come.
    // Words are not motion, so the lines come with the motion off too; keeping you company or saying good night she stays as she is.
    think(on,now) {
      on=Boolean(on);
      if (on===this.thinking) return;
      this.thinking=on; this.thinkSince=now; this.slow=false;
      if (on) {this.typingUntil=0;this.say('think',2400);}
    }
    slowNow() {if(this.thinking&&!this.slow){this.slow=true;this.say('slow',6000);}}
    // Reading her words aloud (app.js plays her voice and says so with nezuko:voice; character.js passes how loud she is every frame,
    // voice(level), 0 to 1): she looks at you, nods a little on each syllable (deeper the louder, see voiceEnv in step) and breathes a
    // little deeper. Your strokes and pokes come first, and so do her cues and asking for a pat; keeping you company she stays as she
    // is; saying good night the night look stays and only the small nods go with her words. With the motion off nothing moves.
    speak(on,now) {on=Boolean(on);if(on===this.speaking)return;this.speaking=on;if(!on)this.voiceLevel=0;else this.activity(now);}
    voice(level) {this.voiceLevel=Number.isFinite(level)?clamp(level,0,1):0;}
    // Listening while you talk into the microphone (app.js sends nezuko:listen): she looks at you, leans in a little with her head
    // tilted, as if all ears. Your touches come first; keeping you company or saying good night she stays as she is.
    listen(on,now) {on=Boolean(on);if(on===this.listening)return;this.listening=on;this.activity(now);if(on)this.typingUntil=0;}
    // Keeping you company while you focus (app.js runs the timer): she looks at you quietly, breathes slowly and blinks now
    // and then. She does not follow the pointer, answer strokes and pokes, look at what you type or play cues; a touch
    // gets a whispered reminder (hush). announce: say her line, once, as a round starts; not when the page picks a running
    // round up again after a reload. The line comes even with the motion off, as words are not motion.
    setFocus(on,now,announce=true) {
      on=Boolean(on);
      if (on===this.focusing) return;
      this.focusing=on; this.focusSince=now; this.breath=0;
      this.cues.length=0; this.inviteUntil=0; this.typingUntil=0; this.replyUntil=0; this.lookUntil=0; this.holdUntil=0;
      this.petTravel=0; this.petDirection=0; this.hoverZone=null; this.pokes.length=0; this.warnedAt=-Infinity;
      this.last.hush=-Infinity; this.lastMove=now; this.nextBlink=now+2600; this.lastActivity=now; this.ambientLookUntil=0;
      if (on && announce) this.notice(this.style.notices.focus,4200);
    }
    // Touched while she keeps you company: a whispered reminder, at most every HUSH_GAP, and nothing else.
    hush(now) { if (now-this.last.hush<HUSH_GAP) return false; this.last.hush=now; this.say('hush'); return true; }
    // Saying good night (app.js runs the dimmed page and asks the local service for her words): 'awake' while she says it or
    // tells a bedtime story, looking at you quietly with a slow breath, like keeping you company; 'asleep' once she has said it:
    // her eyes close slowly, her head drops a little, she breathes slowly and does not blink; 'off' when you are not going to
    // sleep yet. Whatever the state, she does not follow the pointer, answer touches, look at what you type or play cues.
    setNight(state,now) {
      state=state==='awake'||state==='asleep'?state:'off';
      if (state===this.night) return;
      this.night=state;
      this.cues.length=0; this.inviteUntil=0; this.typingUntil=0; this.replyUntil=0; this.lookUntil=0; this.holdUntil=0;
      this.petTravel=0; this.petDirection=0; this.hoverZone=null; this.lastMove=now; this.nextBlink=now+2600; this.lastActivity=now; this.ambientLookUntil=0;
      if (!this.enabled) this.still();
    }
    // The round is over (app.js picked her line): she nods, then smiles, with a flurry of petals; the line stays a while.
    // With the motion off only the line, like a special day's.
    focusDone(text,now) {
      if (text) this.notice(text,5200);
      if (!this.enabled) return;
      this.last.nod=now; this.last.smile=now+500; this.events.push({type:'petals',x:512,y:94,count:12});
    }
    move(x,y,now,overUI=false,displayScale=1) {
      if (!Number.isFinite(x) || !Number.isFinite(y)) return;
      const old=this.previous;
      const wasAway=!this.pointer.active && this.hasEntered && now-this.leftAt>250;
      // No welcome back while she sulks after a flick: on a phone every tap comes back, and she is ignoring your pokes.
      if (wasAway && this.enabled && now>=this.restUntil) this.act('greet',now);
      this.pointer={x,y,active:true,overUI}; this.hasEntered=true;
      const movement=old ? Math.hypot(x-old.x,y-old.y) : Infinity;
      if (movement>2) {this.lastMove=now;this.activity(now);}
      // Paused, keeping you company or saying good night: the pointer is only remembered, so the next move after it starts from here.
      if (!this.enabled || this.focusing || this.night!=='off') {this.previous={x,y};this.lastSample=now;return;}
      const dt=now-this.lastSample;
      const speed=old && dt>=4 && dt<140 ? movement*displayScale/dt : 0;
      const zone=overUI ? null : hitZone(x,y,this.zones);
      if (zone!==this.hoverZone) {this.hoverZone=zone;this.zoneSince=now;}
      if (zone==='ribbon' && now-this.last.ribbon>750) this.act('ribbon',now);
      if (zone==='crown' && old && dt<180) {
        const dx=x-old.x;
        if (Math.abs(dx)>2) {
          const direction=Math.sign(dx);
          this.petTravel+=Math.abs(dx);this.touchedAt=now;
          if (direction!==this.petDirection && this.petDirection && this.petTravel>36 && now-this.lastPet<950) {
            this.act('pet',now); this.petTravel=0;
          }
          this.petDirection=direction; this.lastPet=now;
        }
      } else if (now-this.lastPet>650) {this.petTravel=0;this.petDirection=0;}
      if (!overUI && speed>.45) {
        const nearHair=zone==='hairLeft'||zone==='hairRight';
        const nearFace=Math.hypot((x-512)/330,(y-335)/260)<1.35;
        if (nearHair || nearFace) {
          const impulse=clamp((x-(old?.x??x))*.18,-12,12);
          if (x<512) this.windL=clamp(this.windL+impulse,-22,22);
          else this.windR=clamp(this.windR+impulse,-22,22);
        }
        if (speed>2.2 && movement*displayScale>24 && nearFace && now-this.last.surprise>2600 && now>this.petUntil) this.act('surprise',now);
      }
      this.previous={x,y}; this.lastSample=now;
    }
    leave(now) {
      if (!this.pointer.active) return;
      this.exitTarget={x:this.pointer.x,y:this.pointer.y};this.leftAt=now;
      this.pointer.active=false;this.previous=null;this.hoverZone=null;this.petDirection=0;this.petTravel=0;
    }
    click(x,y,now,forcedZone=null) {
      if (!this.enabled) return null;
      this.activity(now);
      const zone=forcedZone || hitZone(x,y,this.zones);
      // Saying good night the dimmed page takes the clicks; one that reaches her anyway is ignored.
      if (this.night!=='off') return zone || 'background';
      // Keeping you company: a touch gets her whispered reminder and nothing else (no poke, no count, no flick, no petting).
      // A click beside her still blooms, but she does not look at it.
      if (this.focusing) { if (zone) this.hush(now); else this.events.push({type:'flower',x,y}); return zone || 'background'; }
      this.touchedAt=now;
      if (zone==='crown') this.act('pet',now);
      else if (zone==='cheekLeft'||zone==='cheekRight'||zone==='nose') {
        // After a flick she ignores pokes for a while: no poke, no line, no count.
        const poke=this.poke(now);
        if (poke==='rest') return zone;
        if (zone==='nose') this.act('nose',now);
        else {this.pokeSide=zone==='cheekLeft'?-1:1;this.act('cheek',now);}
        if (poke==='warn') this.say('warn');
        else if (poke==='flick') this.flick(now);
      }
      else if (zone==='ribbon') this.act('ribbon',now);
      else if (zone==='hairLeft'||zone==='hairRight') {
        if (zone==='hairLeft') this.windL+=15; else this.windR-=15;
        this.say('wind');
      } else {
        this.lookTarget={x,y};this.lookUntil=now+1350;
        this.events.push({type:'flower',x,y});this.say('flower');
      }
      return zone || 'background';
    }
    act(name,now) {
      if (!this.enabled || this.focusing || this.night!=='off') return;
      const cooldown={pet:420,cheek:340,nose:500,ribbon:300,greet:1000,nod:850,surprise:2200};
      if (now-this.last[name]<(cooldown[name]||0)) return;
      this.last[name]=now;
      // Patted while she asked for it: happier than usual (longer, a deeper blush, twice the petals, her own line).
      if (name==='pet'&&now<this.inviteUntil) {this.inviteUntil=0;this.last.treat=now;this.petUntil=now+2600;this.events.push({type:'petals',x:512,y:94,count:12});this.say('invited');}
      else if (name==='pet') {this.petUntil=now+1650;this.events.push({type:'petals',x:512,y:94});this.say('pet');}
      if (name==='cheek') this.say('cheek');
      if (name==='nose') {this.last.blink=now;this.say('nose');}
      if (name==='greet') {this.last.nod=now;this.say('greet');this.nextCue=Math.max(this.nextCue,now+CUE_GAP);}
      if (name==='surprise') this.say('surprise');
      if (name==='ribbon') this.say('ribbon');
    }
    // ms: how long the line stays under the portrait (character.js shows a notice for 1.6 s unless told otherwise).
    notice(text,ms) {this.events.push({type:'notice',text,...(ms?{ms}:{})});}
    // A special day (a birthday, an anniversary, a festival; app.js sends it once a day): her line stays a while,
    // with a flurry of petals when the motion is on. The line comes even while the motion is off, as words are not motion.
    celebrate(text) {
      if (text) this.notice(text,4200);
      if (this.enabled) this.events.push({type:'petals',x:512,y:94,count:12});
    }
    // A poke on her cheeks or nose: 'rest' while she ignores pokes after a flick, else 'poke', 'warn' (the POKE_WARN-th within
    // POKE_WINDOW; she warns once, not again for POKE_WINDOW, so steady slow pokes do not repeat it) or 'flick' (the
    // POKE_LIMIT-th, which starts the rest and counts afresh).
    poke(now) {
      if (now<this.restUntil) return 'rest';
      this.pokes=this.pokes.filter(at=>now-at<POKE_WINDOW);this.pokes.push(now);
      if (this.pokes.length>=POKE_LIMIT) {this.pokes.length=0;this.restUntil=now+FLICK_REST;this.warnedAt=-Infinity;return 'flick';}
      if (this.pokes.length===POKE_WARN&&now-this.warnedAt>=POKE_WINDOW) {this.warnedAt=now;return 'warn';}
      return 'poke';
    }
    // She flicks your forehead: she leans in to do it and says so; character.js shows a "咚" and shakes the page a little.
    flick(now) {this.last.flick=now;this.last.lean=now;this.events.push({type:'flick'});this.say('flick');}
    // Rock, paper, scissors (character.js decides the round with rpsRound): she nods as she throws; a moment later she smiles
    // with her eyes closed when she wins, starts and blushes when she loses, tilts her head on a draw. Nothing while paused.
    rps(result,now) {
      if (!this.enabled) return;
      this.act('nod',now);
      const at=now+600;
      if (result==='her') this.last.smile=at;
      else if (result==='you') {this.last.startle=at;this.last.blush=at+300;}
      else this.last.tilt=at;
    }
    // Chatting works as usual while she keeps you company, but she stays as she is: no look at the input, no nod, no cues.
    typing(x,y,now) {
      this.activity(now);
      if (!this.enabled || this.focusing || this.night!=='off') return;
      this.inputPoint={x,y};this.typingUntil=now+1900;this.replyUntil=0;
    }
    submit(now) {this.activity(now);if(this.enabled&&!this.focusing&&this.night==='off'){this.typingUntil=0;this.act('nod',now);this.say('submit');}}
    // Anything from you (a key, the wheel, a press; moves, clicks, typing and sending call it too, and so do her own words coming in):
    // the idle clock starts again and she stops looking around.
    activity(now) {this.lastActivity=now;this.ambientLookUntil=0;}
    // The page pats her head (the quick reply "摸摸头"): like a click on her crown. Keeping you company she only whispers; saying good
    // night or with the motion off nothing happens. Returns whether she was patted.
    pat(now) {
      if (!this.enabled || this.night!=='off') return false;
      this.activity(now);
      if (this.focusing) {this.hush(now);return false;}
      this.touchedAt=now;this.act('pet',now);return now<this.petUntil;
    }
    // A little something while idle (see AMBIENT_IDLE): a yawn late at night, else a stretch or a look around; her line for it.
    ambientNow(now) {
      const name=AMBIENT_NIGHT(this.hourNow())?'yawn':Math.random()<.5?'stretch':'look';
      if (name==='yawn') this.last.drowsy=now;
      else if (name==='stretch') {this.last.lean=now;this.last.smile=now+700;}
      else this.ambientLookUntil=now+AMBIENT_LOOK;
      this.ambientName=name;this.ambientCount++;
      this.nextAmbient=now+AMBIENT_GAP[0]+Math.random()*(AMBIENT_GAP[1]-AMBIENT_GAP[0]);
      this.say(name);
    }
    // The local hour (a test gives its own).
    hourNow() {return new Date().getHours();}
    // Her words have come: you will be reading them, so the idle clock starts again too.
    reply(now) {this.activity(now);if(this.enabled&&!this.focusing&&this.night==='off'){this.typingUntil=0;this.replyUntil=now+1500;this.say('reply');}}
    // A cue from her words (see cuesFrom). Queued, at most CUE_LIMIT at a time; ignored while the motion is off.
    cue(name,now) {
      if (!this.enabled||this.focusing||this.night!=='off'||!CUE_NAMES.includes(name)||this.cues.length>=CUE_LIMIT) return false;
      this.cues.push({name,at:now});return true;
    }
    // One cue at a time, at least CUE_GAP apart. Yours come first: while you stroke her head, while she is being
    // petted, and for CUE_GAP after you touched her, cues wait; one that waited longer than CUE_WAIT is dropped.
    runCues(now) {
      while (this.cues.length&&now-this.cues[0].at>CUE_WAIT) this.cues.shift();
      if (!this.cues.length||now<this.nextCue||now<this.touchedAt+CUE_GAP||now<this.petUntil||this.petTravel>0) return;
      const {name}=this.cues.shift();
      this.nextCue=now+CUE_GAP;this.cueCount++;this.cueName=name;
      if (name==='nod') this.act('nod',now);
      else if (name==='pat') {this.last.happy=now;this.events.push({type:'petals',x:512,y:94});}
      else if (name==='invite') this.inviteUntil=now+INVITE_MS;
      else this.last[name]=now;
    }
    reset(now) {this.typingUntil=0;this.replyUntil=0;this.lookUntil=0;this.holdUntil=0;this.lastMove=now;this.cues.length=0;this.inviteUntil=0;this.thinking=false;this.slow=false;this.activity(now);}
    drainEvents() {return this.events.splice(0);}
    step(now,dt=16) {
      if (!this.enabled) {this.still();return this.pose;}
      dt=clamp(dt,0,50);
      this.runCues(now);
      const age=name=>(now-this.last[name])/1000;
      const pulse=(name,frequency,decay)=>{const a=age(name);return a>=0&&a<3?Math.sin(a*frequency)*Math.exp(-a*decay):0;};
      // A cue's action: 0 to 1 over rise seconds, held, back to 0 over fall seconds.
      const shape=(name,rise,hold,fall)=>{const a=age(name);return a<0||a>=rise+hold+fall?0:a<rise?a/rise:a<rise+hold?1:1-(a-rise-hold)/fall;};
      const tilted=shape('tilt',.2,.9,.45),smiling=shape('smile',.12,.75,.3),shy=shape('blush',.3,1.3,.8),leaning=shape('lean',.3,.7,.5);
      const sleepy=shape('drowsy',.5,.35,.55),startled=shape('startle',.06,.5,.45),happy=shape('happy',.12,1.1,.35),treat=shape('treat',.1,2.2,.6);
      const inviting=now<this.inviteUntil;
      const idle=this.pointer.active && now-this.lastMove>1900;
      let target=this.pointer.active ? this.pointer : {x:512,y:340};
      let mode=this.pointer.active ? 'follow' : 'idle';
      if (!this.pointer.active && now-this.leftAt<1450) {target=this.exitTarget;mode='search';}
      if (now<this.lookUntil) {target=this.lookTarget;mode='point';}
      if (this.typingUntil>now) {target=this.inputPoint;mode='typing';}
      if (this.replyUntil>now) {target={x:512,y:340};mode='reply';}
      if (idle && mode==='follow') {mode='attention';target={x:512,y:340};}
      // Idle for a long while with nothing on her mind: now and then a little something (ambientNow). Looking around, her eyes
      // go to one side, then the other.
      if ((mode==='idle'||mode==='attention')&&now-this.lastActivity>=AMBIENT_IDLE&&now>=this.nextAmbient&&!this.thinking&&!this.speaking&&!this.cues.length&&now>=this.inviteUntil&&now>=this.petUntil&&!this.focusing&&this.night==='off') this.ambientNow(now);
      if (now<this.ambientLookUntil&&(mode==='idle'||mode==='attention')) {target={x:now<this.ambientLookUntil-AMBIENT_LOOK/2?150:874,y:300};mode='search';}
      // Thinking over your message: she looks up and to one side, wherever the pointer is.
      const pondering=this.thinking&&!this.focusing&&this.night==='off'&&mode!=='typing'&&mode!=='reply'?clamp((now-this.thinkSince)/600,0,1):0;
      if (pondering>0) {target={x:420,y:40};mode=this.slow?'slow':'think';}
      // Speaking: she looks at you. The envelope of her loudness rises fast and falls slowly, so each syllable is one small nod.
      const speakingNow=this.speaking&&!this.focusing;
      this.voiceEnv=mix(this.voiceEnv,speakingNow?this.voiceLevel:0,1-Math.exp(-dt/(speakingNow&&this.voiceLevel>this.voiceEnv?40:170)));
      if (speakingNow&&this.night==='off'&&mode!=='typing') {target={x:512,y:340};mode='speak';}
      // Listening to you: she looks at you, leaning in a little with her head tilted (listenEase eases it in and out).
      const listeningNow=this.listening&&!this.focusing&&this.night==='off';
      this.listenEase=mix(this.listenEase,listeningNow?1:0,1-Math.exp(-dt/260));
      if (listeningNow) {target={x:512,y:340};mode='listen';}
      // Asking you to pat her: she looks at you until you do, or for INVITE_MS.
      if (inviting) {target={x:512,y:340};mode='invite';}
      // Keeping you company while you focus, or saying good night: she looks at you, wherever the pointer is.
      if (this.focusing) {target={x:512,y:340};mode='focus';}
      if (this.night!=='off') target={x:512,y:340};
      if (happy>0) mode='happy';
      if (age('greet')<1.35) mode='greet';
      if (age('surprise')<1.1) mode='surprise';
      if (age('cheek')<1.2) mode='cheek';
      if (age('nose')<.85) mode='nose';
      if (age('flick')<1.4) mode='flick';
      const petted=now<this.petUntil;
      if (petted) mode='pet';
      if (this.night!=='off') mode=this.night==='asleep'?'sleep':'night';
      const dx=target.x-512,dy=target.y-340,distance=Math.hypot(dx,dy);
      const strength=clamp(distance/310,0,1),fx=distance?dx/distance:0,fy=distance?dy/distance:0;
      const near=this.pointer.active && !this.pointer.overUI && distance<220 && mode==='follow';
      const converge=near?3.5*(1-distance/220):0;
      const sideHover=near&&Math.abs(dx)>65&&Math.abs(dy)<140&&now-this.zoneSince>260;
      if (sideHover && mode==='follow') mode='curious';
      const gazeX=fx*strength*15,gazeY=fy*strength*9;
      const blend=1-Math.exp(-dt/65),slow=1-Math.exp(-dt/300);
      this.pose.gazeLX=mix(this.pose.gazeLX,gazeX+converge,blend);
      this.pose.gazeRX=mix(this.pose.gazeRX,gazeX-converge,blend);
      this.pose.gazeLY=mix(this.pose.gazeLY,gazeY,blend);this.pose.gazeRY=mix(this.pose.gazeRY,gazeY,blend);
      const recoil=Math.max(0,pulse('nose',12,4.8));
      const nod=pulse('nod',10,2.6)*14 + (petted?Math.sin((now-this.last.pet)/270)*2.5+3:0) + (happy?happy*(Math.sin((now-this.last.happy)/230)*2+2):0);
      const tiltTarget=sideHover?Math.sign(dx)*.06:fx*strength*.028;
      // Keeping you company or saying good night: a slow breath, about 8 s each, that fades in from rest when it starts and out
      // when it ends. Asleep, her eyes close over a couple of seconds and her head drops a little.
      this.breath=mix(this.breath,this.focusing||this.night!=='off'?1:speakingNow?.6:0,1-Math.exp(-dt/700));
      this.sleep=mix(this.sleep,this.night==='asleep'?1:0,1-Math.exp(-dt/650));
      const breathing=this.breath*Math.sin((now-this.focusSince)/1300);
      this.pose.headX=mix(this.pose.headX,fx*strength*13,slow);
      // Cues: a shy or sleepy head drops a little, leaning in lowers it; speaking, each syllable dips it a little.
      this.pose.headY=mix(this.pose.headY,fy*strength*6+nod-recoil*8+shy*4+sleepy*7+leaning*3+breathing*1.5+this.sleep*6+this.voiceEnv*2.6+this.listenEase*2,1-Math.exp(-dt/150));
      this.pose.tilt=mix(this.pose.tilt,tiltTarget+(petted?-.035:0)+pulse('cheek',15,4)*this.pokeSide*.034+tilted*.085-shy*.025+(inviting?.03:0)+pondering*.06+this.listenEase*.045,slow);
      this.pose.bodyX=mix(this.pose.bodyX,clamp(dx/700,-1,1)*12,slow*.7);
      this.pose.bodyY=mix(this.pose.bodyY,clamp(dy/1000,-1,1)*6+leaning*10,slow*.7);
      // Leaning in brings her a little closer; a start makes her flinch back; her slow breath while she keeps you company.
      this.pose.scale=1-recoil*.017+leaning*.035-startled*.012+breathing*.004+this.listenEase*.012;
      const windDecay=Math.exp(-dt/940);this.windL*=windDecay;this.windR*=windDecay;
      const movement=this.pose.headX-this.previousHeadX;this.previousHeadX=this.pose.headX;
      const hairScale=this.style.hair,sleeveWind=this.style.sleeveWind;
      this.pose.hairL=clamp(this.windL*Math.sin(now/235)+movement*-14+Math.sin(now/1500)*.9,-28,28)*hairScale;
      this.pose.hairR=clamp(this.windR*Math.sin(now/250+.8)+movement*-13+Math.sin(now/1700+1)*.9,-28,28)*hairScale;
      this.pose.sleeveL=mix(this.pose.sleeveL,this.pose.bodyX*-.55+this.pose.hairL*sleeveWind[0],1-Math.exp(-dt/520));
      this.pose.sleeveR=mix(this.pose.sleeveR,this.pose.bodyX*-.48+this.pose.hairR*sleeveWind[1],1-Math.exp(-dt/600));
      this.pose.ribbon=pulse('ribbon',15,1.8)*.19+movement*.008;
      const eyesBusy=smiling>0||happy>0||sleepy>0;
      // She blinks every 4.4 to 6.1 s; less often, every 6.4 to 8.1 s, while she keeps you company or says good night; not asleep.
      if (now>=this.nextBlink && !petted && !eyesBusy && this.night!=='asleep' && age('surprise')>1.2) {this.last.blink=now;this.nextBlink=now+4400+(Math.floor(now/1000)%3)*850+(this.focusing||this.night!=='off'?2000:0);}
      if (idle && now>this.nextIdleNod && mode==='attention') {this.last.nod=now;this.nextIdleNod=now+7500;}
      const blinkAge=age('blink');
      let blink=0;
      if(blinkAge>=0&&blinkAge<.23) blink=blinkAge<.06?blinkAge/.06:blinkAge<.12?1:1-(blinkAge-.12)/.11;
      // Closed eyes: petted, a blink, a smile, happy, a slow sleepy blink (which never quite closes them), or asleep.
      this.pose.closed=mix(this.pose.closed,petted?1:Math.max(clamp(blink,0,1),smiling,happy,sleepy*.92,this.sleep),petted?1-Math.exp(-dt/80):.9);
      this.pose.wide=Math.max(Math.max(0,1-age('surprise')/1.15),startled)*.15;
      this.pose.blush=Math.max(petted?.3:0,clamp(1-age('cheek')/1.6,0,1),shy*.85,smiling*.2,happy*.45,treat*.9);
      this.pose.poke=pulse('cheek',18,4.5)*this.pokeSide;
      this.pose.pokeSide=this.pokeSide;
      this.pose.mode=mode;
      return this.pose;
    }
  }
  return {MotionEngine,hitZone,zones,personaZones,inside,cuesFrom,CUE_LIMIT,CUE_GAP,INVITE_MS,AMBIENT_IDLE,AMBIENT_GAP,AMBIENT_LOOK,rpsRound,POKE_WINDOW,POKE_WARN,POKE_LIMIT,FLICK_REST,
    replyParts,replyPause,replyPace,replyStep,SPLIT_PARTS,SPLIT_CHARS,PAUSE_MIN,PAUSE_MAX,REPLY_WAIT,
    speechPlan,speechText,momentDetail,SPEAK_FIRST,SPEAK_FIRST_MAX,SPEAK_CHUNK,SPEAK_PARAGRAPH,SPEAK_TOTAL,SPEAK_LIMIT,
    callVad,callSegments,CALL_VAD,
    focusMinutes,focusStart,focusElapsed,focusRemaining,focusPause,focusResume,focusRestore,focusClock,focusRecord,FOCUS_MIN,FOCUS_MAX,FOCUS_BREAK,FOCUS_KEEP,HUSH_GAP,
    scenePlan,sceneSeason,sceneFlora,sceneDaytime,sceneBits,sceneRandom,moonShape,moonMask,SCENE_WEATHERS,SCENE_COUNTS,SCENE_CAP,SCENE_CALM,SCENE_LOOKS};
});
