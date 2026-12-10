/**
 * 自律打卡 · 账号与同步服务器（Google Apps Script）
 *
 * 只需管理员部署一次：
 * 1. 打开 https://script.google.com → 新建项目 → 把这整段代码粘贴进去（替换原内容）
 * 2. 把下面 SETUP_CODE 改成你自己的一串“管理员初始邀请码”，Ctrl+S 保存
 * 3. 右上角「部署」→「新建部署」→ 齿轮选「网页应用」
 *    执行身份：我　｜　谁可以访问：任何人　→ 部署 → 按提示授权
 *    （出现“Google 尚未验证此应用”时点「高级」→「转至…（不安全）」，这是你自己的脚本）
 * 4. 复制「网页应用」网址（…/exec 结尾），在 App 登录页「服务器设置」里填入
 * 5. 在 App 里用 SETUP_CODE 注册第一个账号，它就是管理员；之后在「我的」里给朋友生成一次性邀请码
 *
 * 以后改了代码：「部署」→「管理部署」→ 铅笔 → 版本选「新版本」→ 部署（网址不变）
 *
 * 碎碎念发到主页后立刻更新网站（可选）：脚本属性里添加
 *   GITHUB_TOKEN = 只对 Emlikebot/em-site 有 Actions 读写权限的 GitHub 令牌
 *
 * 个人主页留言转邮件（可选）：脚本属性里添加 MESSAGE_KEY（和网站 functions/api/message.js 一致）、MESSAGE_TO（收件邮箱）
 *
 * 订阅截图识别（可选）：左侧齿轮「项目设置」→ 最下面「脚本属性」→ 添加
 *   GEMINI_API_KEY = 你的 Gemini API Key（Google AI Studio 里获取）
 *   GEMINI_MODEL   = 可不填，默认 gemini-3.5-flash-lite
 *
 * 数据位置：你 Google Drive 的「自律打卡云端」文件夹，每个账号一个子文件夹，
 *   data.json 为当前数据，data-YYYY-MM-DD.json 为每日快照（保留 30 天）。
 * 账号、密码（加盐哈希）、邀请码存在本脚本的「脚本属性」里。
 */
const SETUP_CODE = '改成你的管理员初始邀请码';
const ROOT_FOLDER = '自律打卡云端';
const KEEP_SNAPSHOTS = 30;
const TOKEN_DAYS = 365;
const HASH_ROUNDS = 400;
const GEMINI_BASE = 'https://generativelanguage.googleapis.com/v1beta';
const GEMINI_DEFAULT_MODEL = 'gemini-3.5-flash-lite';

/* ---------------- 入口 ---------------- */
function doGet(e) {
  if (e && e.parameter && e.parameter.feed === 'murmurs') return json_(publicMurmurs_());
  if (e && e.parameter && e.parameter.feed === 'photo') return json_(publicPhoto_(String(e.parameter.id || '')));
  if (e && e.parameter && e.parameter.feed === 'video') return json_(publicPhoto_(String(e.parameter.id || ''), true));
  if (e && e.parameter && e.parameter.feed === 'reactions') return json_(publicReactions_());
  return json_({ ok: true, app: 'zilv', msg: '自律打卡服务器运行中' });
}

/* 公开碎碎念（给个人主页 zhujiangonline.com 用）
 * 网址：…/exec?feed=murmurs
 * 只读管理员账号（或脚本属性 PUBLIC_USER 指定的账号）里、在 App 中打开了「发到主页」的碎碎念；
 * 只给出文字、时间、心情、主页线路，不带关联的项目。其他人的数据永远不会出现在这里。 */
const PUB_LINES = ['life', 'study', 'invest', 'health', 'ai', 'podcast', 'songs', 'reads'];
function publicUserName_() {
  let name = String(props_().getProperty('PUBLIC_USER') || '').trim();
  if (!name) {
    const admins = listByPrefix_('user:').filter(function (u) { return u.admin; }).sort(function (a, c) { return a.created - c.created; });
    if (!admins.length) return '';
    name = admins[0].name;
  }
  return getUser_(name) ? name : '';
}
/* 表情回应：任意单个表情（预设的或访客自己输入的），不收文字。每条碎碎念单独存一个属性 R_<id>（避免单个属性超过 9KB）。 */
const EMOJI_RE_ = /^(?:\p{Regional_Indicator}{2}|[#*0-9]\uFE0F?\u20E3|\p{Extended_Pictographic}(?:\uFE0F|\p{Emoji_Modifier}|[\u{E0020}-\u{E007F}])*(?:\u200D\p{Extended_Pictographic}(?:\uFE0F|\p{Emoji_Modifier})*)*)$/u;
function readReactions_(p) {
  const all = (p || props_()).getProperties(), out = {};
  try { const old = JSON.parse(String(all.REACTIONS || '{}')); if (old && typeof old === 'object') Object.keys(old).forEach(function (id) { out[id] = old[id]; }); } catch (e) {}
  Object.keys(all).forEach(function (k) {
    if (k.indexOf('R_') !== 0) return;
    try { const v = JSON.parse(all[k]); if (v && typeof v === 'object') out[k.slice(2)] = v; } catch (e) {}
  });
  return out;
}
/* 公开碎碎念的表情计数：…/exec?feed=reactions */
function publicReactions_() {
  const name = publicUserName_();
  const ids = name ? publicList_(readData_(name).data).map(function (m) { return m.id; }) : [];
  const all = readReactions_(), out = {};
  ids.forEach(function (id) { if (all[id]) out[id] = all[id]; });
  return { ok: true, reactions: out };
}
function notePhotoIds_(n) {
  return (Array.isArray(n.photos) ? n.photos : []).map(function (p) { return p && typeof p.id === 'string' ? p.id : ''; })
    .filter(function (id) { return /^[A-Za-z0-9_-]{10,80}$/.test(id); });
}
function noteLiveIds_(n) {
  return (Array.isArray(n.photos) ? n.photos : []).filter(function (p) { return p && p.live; })
    .map(function (p) { return typeof p.id === 'string' ? p.id : ''; })
    .filter(function (id) { return /^[A-Za-z0-9_-]{10,80}$/.test(id); });
}
function publicList_(d) {
  return (d && Array.isArray(d.notes) ? d.notes : [])
    .filter(function (n) { return n && n.id && typeof n.t === 'number' && typeof n.text === 'string' && (n.text.trim() || notePhotoIds_(n).length) && PUB_LINES.indexOf(n.pub) >= 0; })
    .map(function (n) {
      const o = { id: String(n.id), t: n.t, text: n.text, mood: n.mood || '', line: n.pub };
      const ph = notePhotoIds_(n);
      if (ph.length) o.photos = ph;
      const lv = noteLiveIds_(n);
      if (lv.length) o.live = lv;
      if (n.pin === true) o.pinned = true;
      return o;
    })
    .sort(function (a, c) { return c.t - a.t; });
}
/* 随手拍照片：…/exec?feed=photo&id=照片 id（动态照片的视频：feed=video）
 * 只给出现在公开碎碎念里的照片（App 上传前已压成 JPEG，不带拍摄信息和位置），以 base64 返回。 */
function publicPhoto_(id, video) {
  const name = publicUserName_();
  if (!name || !/^[A-Za-z0-9_-]{10,80}$/.test(id)) return { ok: false, error: '没有这张照片' };
  const pub = publicList_(readData_(name).data).some(function (m) { return ((video ? m.live : m.photos) || []).indexOf(id) >= 0; });
  if (!pub) return { ok: false, error: '没有这张照片' };
  const it = photoFolder_(name).getFilesByName(id + (video ? '.mp4' : '.jpg'));
  if (!it.hasNext()) return { ok: false, error: '没有这张照片' };
  return { ok: true, b64: Utilities.base64Encode(it.next().getBlob().getBytes()) };
}
function photoFolder_(name) {
  const user = userFolder_(name), it = user.getFoldersByName('photos');
  return it.hasNext() ? it.next() : user.createFolder('photos');
}
function publicMurmurs_() {
  const name = publicUserName_();
  if (!name) return { ok: true, murmurs: [] };
  return { ok: true, murmurs: publicList_(readData_(name).data) };
}

/* 发到主页的碎碎念有变化时，马上通知 GitHub 同步网站（约 1 分钟后上线）。
 * 需要在「项目设置 → 脚本属性」里添加 GITHUB_TOKEN：一个只对 Emlikebot/em-site 有 Actions 读写权限的 GitHub 令牌。
 * 没有令牌或通知失败都不影响 App 同步；网站仍有每 30 分钟的定时同步兜底。 */
function notifySite_() {
  const token = String(props_().getProperty('GITHUB_TOKEN') || '').trim();
  if (!token) return;
  try {
    UrlFetchApp.fetch('https://api.github.com/repos/Emlikebot/em-site/actions/workflows/murmurs.yml/dispatches', {
      method: 'post', contentType: 'application/json', muteHttpExceptions: true,
      headers: { Authorization: 'Bearer ' + token, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' },
      payload: JSON.stringify({ ref: 'main' })
    });
  } catch (err) {}
}

function doPost(e) {
  let body;
  try { body = JSON.parse(e.postData.contents); } catch (err) { return json_({ ok: false, error: '请求格式不对' }); }
  try {
    const fn = API[body.action];
    if (!fn) return json_({ ok: false, error: '未知操作' });
    return json_(Object.assign({ ok: true }, fn(body)));
  } catch (err) {
    if (err && err.userError) return json_({ ok: false, error: err.message, code: err.code || '' });
    return json_({ ok: false, error: '服务器出错：' + String(err && err.message || err) });
  }
}

const API = {
  ping: function () { return { app: 'zilv', setup: !anyAdmin_() }; },

  register: function (b) {
    const name = cleanName_(b.username), pw = String(b.password || ''), code = String(b.invite || '').trim();
    if (pw.length < 6) fail_('密码至少 6 位');
    return withLock_(function () {
      if (getUser_(name)) fail_('这个用户名已经被注册了');
      let admin = false, inv = null;
      if (!anyAdmin_()) {
        if (SETUP_CODE === '改成你的管理员初始邀请码') fail_('管理员还没在脚本里设置 SETUP_CODE');
        if (code !== SETUP_CODE) fail_('邀请码不对（第一个账号请使用脚本里的 SETUP_CODE）');
        admin = true;
      } else {
        inv = getInvite_(code.toUpperCase());
        if (!inv) fail_('邀请码不存在');
        if (inv.usedBy) fail_('这个邀请码已经被用过了');
      }
      const salt = rand_(16);
      const u = { name: name, salt: salt, hash: hash_(pw, salt), admin: admin, created: Date.now(), pv: 1, invite: admin ? 'SETUP' : code.toUpperCase(), fails: 0, lockUntil: 0 };
      putUser_(u);
      if (inv) { inv.usedBy = name; inv.usedAt = Date.now(); putInvite_(inv); }
      return { token: token_(u), user: pub_(u) };
    });
  },

  login: function (b) {
    const name = String(b.username || '').trim(), pw = String(b.password || '');
    const u = getUser_(name);
    if (!u) fail_('用户名或密码不对');
    if (u.lockUntil > Date.now()) fail_('密码错误次数太多，请 ' + Math.ceil((u.lockUntil - Date.now()) / 60000) + ' 分钟后再试');
    if (hash_(pw, u.salt) !== u.hash) {
      withLock_(function () {
        const x = getUser_(name); x.fails = (x.fails || 0) + 1;
        if (x.fails >= 5) { x.lockUntil = Date.now() + 10 * 60000; x.fails = 0; }
        putUser_(x);
      });
      fail_('用户名或密码不对');
    }
    if (u.fails) withLock_(function () { const x = getUser_(name); x.fails = 0; putUser_(x); });
    return { token: token_(u), user: pub_(u) };
  },

  me: function (b) { return { user: pub_(auth_(b.token)), rev: getRev_(auth_(b.token).name) }; },

  password: function (b) {
    const u = auth_(b.token);
    if (hash_(String(b.old || ''), u.salt) !== u.hash) fail_('原密码不对');
    if (String(b.password || '').length < 6) fail_('新密码至少 6 位');
    return withLock_(function () {
      const x = getUser_(u.name);
      x.salt = rand_(16); x.hash = hash_(String(b.password), x.salt); x.pv = (x.pv || 1) + 1;
      putUser_(x);
      return { token: token_(x) };
    });
  },

  /* 同步：客户端发来本机数据（有改动时），服务器与云端合并后返回最新数据 */
  sync: function (b) {
    const u = auth_(b.token);
    if (!b.data) {
      const rev = getRev_(u.name);
      if (Number(b.rev) === rev) return { rev: rev, same: true };
      const cur = readData_(u.name);
      return { rev: cur.rev, data: cur.data };
    }
    if (!b.data || !Array.isArray(b.data.items)) fail_('数据格式不对');
    const res = withLock_(function () {
      const cur = readData_(u.name);
      const merged = mergeData(cur.data || emptyData_(), b.data);
      if (cur.data && JSON.stringify(merged) === JSON.stringify(cur.data)) return { rev: cur.rev, data: merged };
      const rev = cur.rev + 1;
      writeData_(u.name, merged, rev, String(b.device || ''));
      const pubChanged = JSON.stringify(publicList_(cur.data)) !== JSON.stringify(publicList_(merged)) && u.name === publicUserName_();
      return { rev: rev, data: merged, pubChanged: pubChanged };
    });
    if (res.pubChanged) notifySite_();
    delete res.pubChanged;
    return res;
  },

  /* 订阅截图识别：返回截图里的订阅（名称、金额、币种、周期、下次扣费日） */
  'sub.parse': function (b) {
    auth_(b.token);
    const imgs = (Array.isArray(b.images) ? b.images : []).slice(0, 6);
    if (!imgs.length) fail_('没有收到截图');
    const key = props_().getProperty('GEMINI_API_KEY');
    if (!key) fail_('服务器还没配置 Gemini API Key（Apps Script「项目设置 → 脚本属性」里添加 GEMINI_API_KEY）', 'nokey');
    const today = Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyy-MM-dd');
    const tz = String(b.today || today);
    const prompt = '这些是订阅 / 会员 / 自动续费的截图（例如 App Store 或 Google Play 的订阅页、Netflix、Spotify、视频会员、云服务、账单邮件等）。今天是 ' + tz + '。\n' +
      '找出截图里每一个仍在生效、会自动扣费的订阅，只输出 JSON：\n' +
      '{"items":[{"name":"服务名称","amount":"金额数字，如 9.99","currency":"币种代码，如 CNY、USD、HKD、EUR、JPY","cycle":"monthly 或 yearly 或 quarterly 或 weekly","next":"下次扣费日期 YYYY-MM-DD"}]}\n' +
      '规则：只填截图里看得出来的信息，看不出来的填空字符串；「续订日期 / 下次扣费 / 续费日 / renews on / next billing」都算下次扣费日；日期没写年份时，取今天以后最近的那一天；' +
      '已取消、已过期、不会再扣费的不要；¥ 在中文截图里一般是 CNY；没有任何订阅就返回 {"items":[]}。';
    const parts = [{ text: prompt }].concat(imgs.map(function (im) {
      return { inline_data: { mime_type: String(im.mime || 'image/jpeg'), data: String(im.data || '').replace(/^data:[^,]*,/, '') } };
    }));
    const r = gemini_(key, parts);
    if (r.err) fail_('识别失败：' + r.err);
    let j = null;
    try { j = JSON.parse(r.text); } catch (e) {
      const m = String(r.text).match(/\{[\s\S]*\}/);
      try { j = m ? JSON.parse(m[0]) : null; } catch (e2) {}
    }
    if (!j || !Array.isArray(j.items)) fail_('识别结果看不懂，换一张更清楚的截图试试');
    const items = j.items.map(function (x) {
      return { name: String(x.name || '').trim().slice(0, 40), amount: String(x.amount || '').replace(/[^\d.]/g, ''),
        currency: String(x.currency || '').trim().toUpperCase().slice(0, 5),
        cycle: ['monthly', 'yearly', 'quarterly', 'weekly'].indexOf(x.cycle) >= 0 ? x.cycle : 'monthly',
        next: /^\d{4}-\d{2}-\d{2}$/.test(String(x.next || '')) ? String(x.next) : '' };
    }).filter(function (x) { return x.name; });
    return { items: items };
  },

  /* 随手拍：管理员在碎碎念里附的照片，存在「自律打卡云端/用户名/photos/」，返回照片 id。
   * App 上传的是已压缩的 JPEG（最长边 1600），画布重新编码后不带拍摄信息和 GPS 位置。 */
  'photo.upload': function (b) {
    const u = auth_(b.token);
    if (!u.admin) fail_('只有管理员可以发照片');
    const data = String(b.data || '').replace(/^data:[^,]*,/, '');
    if (!data || data.length > 4 * 1024 * 1024) fail_('照片太大或是空的');
    let bytes;
    try { bytes = Utilities.base64Decode(data); } catch (e) { fail_('照片格式不对'); }
    if (bytes.length < 100 || (bytes[0] & 255) !== 0xff || (bytes[1] & 255) !== 0xd8) fail_('照片格式不对');
    const id = Utilities.getUuid().replace(/-/g, '');
    const folder = photoFolder_(u.name);
    folder.createFile(Utilities.newBlob(bytes, 'image/jpeg', id + '.jpg'));
    // 动态照片里的那段视频（MP4），网站同步时会再转码、去掉声音和拍摄信息
    const vdata = String(b.video || '');
    let live = false;
    if (vdata && vdata.length <= 28 * 1024 * 1024) {
      try {
        const vb = Utilities.base64Decode(vdata);
        if (vb.length > 1000 && String.fromCharCode(vb[4] & 255, vb[5] & 255, vb[6] & 255, vb[7] & 255) === 'ftyp') {
          folder.createFile(Utilities.newBlob(vb, 'video/mp4', id + '.mp4'));
          live = true;
        }
      } catch (e) {}
    }
    return { id: id, live: live };
  },

  /* 主页留言：zhujiangonline.com 网站把访客留言转到这里，发邮件给屋主。
   * 需要脚本属性 MESSAGE_KEY（和网站 functions/api/message.js 里的一致）和 MESSAGE_TO（收件邮箱）。 */
  'site.message': function (b) {
    const p = props_();
    const key = String(p.getProperty('MESSAGE_KEY') || ''), to = String(p.getProperty('MESSAGE_TO') || '').trim();
    if (!key || !to || String(b.key || '') !== key) fail_('未授权');
    const text = String(b.text || '').trim().slice(0, 2000);
    if (!text) fail_('留言是空的');
    const contact = String(b.contact || '').trim().slice(0, 100);
    return withLock_(function () {
      const tz = 'America/Los_Angeles';
      const dayKey = 'msgday:' + Utilities.formatDate(new Date(), tz, 'yyyy-MM-dd');
      p.getKeys().forEach(function (k) { if (k.indexOf('msgday:') === 0 && k !== dayKey) p.deleteProperty(k); });
      const n = Number(p.getProperty(dayKey) || 0);
      if (n >= 30) fail_('今天的留言太多了');
      p.setProperty(dayKey, String(n + 1));
      const title = String(b.title || '').slice(0, 200), page = String(b.page || '').slice(0, 300);
      const body = '留言：\n' + text + '\n\n' +
        '联系方式：' + (contact || '未填写') + '\n' +
        '来自页面：' + title + '\n' + page + '\n' +
        '访客地区：' + (String(b.country || '').slice(0, 2) || '未知') + '\n' +
        '时间：' + Utilities.formatDate(new Date(), tz, 'yyyy-MM-dd HH:mm') + '（洛杉矶）';
      const mail = { to: to, subject: 'jiang 小窝新留言：' + text.replace(/\s+/g, ' ').slice(0, 30), body: body, name: 'jiang 小窝' };
      if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(contact)) mail.replyTo = contact;
      MailApp.sendEmail(mail);
      return {};
    });
  },

  /* 主页碎碎念的表情回应：网站（functions/api/react.js）带 MESSAGE_KEY 转发过来，只计数，不收文字。 */
  'site.react': function (b) {
    const p = props_();
    const key = String(p.getProperty('MESSAGE_KEY') || '');
    if (!key || String(b.key || '') !== key) fail_('未授权');
    const id = String(b.id || ''), emoji = String(b.emoji || '');
    if (emoji.length > 32 || !EMOJI_RE_.test(emoji)) fail_('只收表情');
    const name = publicUserName_();
    if (!name || !publicList_(readData_(name).data).some(function (m) { return m.id === id; })) fail_('没有这条碎碎念');
    return withLock_(function () {
      const one = readReactions_(p)[id] || {};
      if (!one[emoji] && Object.keys(one).length >= 24) fail_('这条的表情种类已满');
      one[emoji] = Math.min(999999, Number(one[emoji] || 0) + 1);
      p.setProperty('R_' + id, JSON.stringify(one));
      return { counts: one };
    });
  },

  /* ---- 管理员 ---- */
  'invite.create': function (b) {
    adminOnly_(b.token);
    return withLock_(function () {
      let code;
      do { code = randCode_(8); } while (getInvite_(code));
      const inv = { code: code, created: Date.now(), by: auth_(b.token).name, note: String(b.note || '').slice(0, 30), usedBy: '', usedAt: 0 };
      putInvite_(inv);
      return { invite: inv };
    });
  },
  'invite.list': function (b) {
    adminOnly_(b.token);
    return { invites: listByPrefix_('inv:').sort(function (a, c) { return c.created - a.created; }) };
  },
  'invite.delete': function (b) {
    adminOnly_(b.token);
    const inv = getInvite_(String(b.code || ''));
    if (!inv) fail_('邀请码不存在');
    if (inv.usedBy) fail_('已使用的邀请码不能删除');
    props_().deleteProperty('inv:' + inv.code);
    return {};
  },
  'admin.users': function (b) {
    adminOnly_(b.token);
    const users = listByPrefix_('user:').map(function (u) {
      return { name: u.name, admin: !!u.admin, created: u.created, invite: u.invite, rev: getRev_(u.name), lastSync: Number(props_().getProperty('sync:' + u.name.toLowerCase()) || 0) };
    }).sort(function (a, c) { return a.created - c.created; });
    return { users: users };
  },
  'admin.reset': function (b) {
    const me = adminOnly_(b.token);
    const name = String(b.target || '');
    if (name.toLowerCase() === me.name.toLowerCase()) fail_('不能重置自己的密码，请用「修改密码」');
    return withLock_(function () {
      const x = getUser_(name); if (!x) fail_('用户不存在');
      const tmp = randCode_(8).toLowerCase();
      x.salt = rand_(16); x.hash = hash_(tmp, x.salt); x.pv = (x.pv || 1) + 1; x.fails = 0; x.lockUntil = 0;
      putUser_(x);
      return { password: tmp };
    });
  }
};

/* ---------------- Gemini 官方 API ---------------- */
function gemini_(key, parts) {
  const model = String(props_().getProperty('GEMINI_MODEL') || GEMINI_DEFAULT_MODEL).trim().replace(/^models\//, '');
  const think = /^gemini-[12]\./.test(model) ? { thinkingBudget: 0 } : { thinkingLevel: 'minimal' };
  let r = geminiOnce_(key, model, parts, think);
  if (r.err && r.code === 400 && /think/i.test(r.err)) r = geminiOnce_(key, model, parts, null);
  return r;
}
function geminiOnce_(key, model, parts, thinking) {
  const gen = { responseMimeType: 'application/json' };
  if (thinking) gen.thinkingConfig = thinking;
  try {
    const r = UrlFetchApp.fetch(GEMINI_BASE + '/models/' + encodeURIComponent(model) + ':generateContent', {
      method: 'post', contentType: 'application/json', muteHttpExceptions: true,
      headers: { 'x-goog-api-key': key },
      payload: JSON.stringify({ contents: [{ role: 'user', parts: parts }], generationConfig: gen })
    });
    const code = r.getResponseCode(), txt = r.getContentText();
    let j = null; try { j = JSON.parse(txt); } catch (e) {}
    if (code !== 200) {
      let msg = String((j && j.error && j.error.message) || txt).slice(0, 300);
      if (code === 429 && /prepay|credit|billing/i.test(msg)) msg += '（Google AI Studio 预付模式要先充值一点余额）';
      return { code: code, err: '（' + code + '）' + msg };
    }
    const cand = j && j.candidates && j.candidates[0];
    const out = cand && cand.content && cand.content.parts
      ? cand.content.parts.filter(function (p) { return !p.thought; }).map(function (p) { return p.text || ''; }).join('') : '';
    if (!out) return { code: code, err: '模型没有返回内容（' + ((cand && cand.finishReason) || '未知原因') + '）' };
    return { text: out };
  } catch (e) {
    return { err: String(e && e.message || e).slice(0, 300) };
  }
}

/* ---------------- 合并（与 App 内的 mergeData 保持一致） ---------------- */
function mergeData(a, b) {
  a = a || {}; b = b || {};
  const del = {};
  [a.deleted || {}, b.deleted || {}].forEach(function (d) { Object.keys(d).forEach(function (k) { if (!(del[k] >= d[k])) del[k] = d[k]; }); });
  const cut = Date.now() - 365 * 86400000;
  Object.keys(del).forEach(function (k) { if (del[k] < cut) delete del[k]; });
  function lww(x, y) { return (y.u || 0) > (x.u || 0) ? y : x; }
  function list(la, lb, fn) {
    const m = {}, order = [];
    (la || []).forEach(function (x) { if (x && x.id) { if (!m[x.id]) order.push(x.id); m[x.id] = x; } });
    (lb || []).forEach(function (y) { if (y && y.id) { if (!m[y.id]) { order.push(y.id); m[y.id] = y; } else m[y.id] = fn(m[y.id], y); } });
    return order.map(function (id) { return m[id]; }).filter(function (x) { return !(del[x.id] >= (x.u || 0)); });
  }
  const items = list(a.items, b.items, function (x, y) {
    const w = lww(x, y), l = w === x ? y : x;
    if (w.type !== 'quit' || l.type !== 'quit') return w;
    const r = JSON.parse(JSON.stringify(w));
    r.checkins = Object.assign({}, l.checkins || {}, w.checkins || {});
    const wt = {}; (w.relapses || []).forEach(function (z) { wt[z.t] = 1; });
    const extra = (l.relapses || []).filter(function (z) { return !wt[z.t]; });
    r.relapses = (w.relapses || []).concat(extra).sort(function (p, q) { return q.t - p.t; });
    extra.forEach(function (z) { if (z.t > r.startTime) r.startTime = z.t; });
    r.best = Math.max(w.best || 0, l.best || 0);
    r.urges = Math.max(w.urges || 0, l.urges || 0);
    return r;
  });
  const notes = list(a.notes, b.notes, lww);
  return { v: 2, items: items, notes: notes, deleted: del };
}
function emptyData_() { return { v: 2, items: [], notes: [], deleted: {} }; }

/* ---------------- 存储 ---------------- */
function props_() { return PropertiesService.getScriptProperties(); }
function getJSON_(k) { const v = props_().getProperty(k); return v ? JSON.parse(v) : null; }
function setJSON_(k, o) { props_().setProperty(k, JSON.stringify(o)); }
function getUser_(name) { return getJSON_('user:' + String(name).toLowerCase()); }
function putUser_(u) { setJSON_('user:' + u.name.toLowerCase(), u); }
function getInvite_(code) { return code ? getJSON_('inv:' + code) : null; }
function putInvite_(inv) { setJSON_('inv:' + inv.code, inv); }
function getRev_(name) { return Number(props_().getProperty('rev:' + name.toLowerCase()) || 0); }
function anyAdmin_() { return listByPrefix_('user:').some(function (u) { return u.admin; }); }
function listByPrefix_(p) {
  const all = props_().getProperties();
  return Object.keys(all).filter(function (k) { return k.indexOf(p) === 0; }).map(function (k) { return JSON.parse(all[k]); });
}
function userFolder_(name) {
  const rootIt = DriveApp.getFoldersByName(ROOT_FOLDER);
  const root = rootIt.hasNext() ? rootIt.next() : DriveApp.createFolder(ROOT_FOLDER);
  const it = root.getFoldersByName(name.toLowerCase());
  return it.hasNext() ? it.next() : root.createFolder(name.toLowerCase());
}
function readData_(name) {
  const rev = getRev_(name);
  const it = userFolder_(name).getFilesByName('data.json');
  if (!it.hasNext()) return { rev: rev, data: null };
  const o = JSON.parse(it.next().getBlob().getDataAsString('UTF-8'));
  return { rev: rev, data: o.data || null };
}
function writeData_(name, data, rev, device) {
  const folder = userFolder_(name);
  const content = JSON.stringify({ rev: rev, savedAt: Date.now(), device: device, data: data });
  upsert_(folder, 'data.json', content);
  const day = Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyy-MM-dd');
  upsert_(folder, 'data-' + day + '.json', content);
  prune_(folder);
  props_().setProperty('rev:' + name.toLowerCase(), String(rev));
  props_().setProperty('sync:' + name.toLowerCase(), String(Date.now()));
}
function upsert_(folder, fname, content) {
  const it = folder.getFilesByName(fname);
  if (it.hasNext()) it.next().setContent(content);
  else folder.createFile(fname, content, 'application/json');
}
function prune_(folder) {
  const list = [], it = folder.getFiles();
  while (it.hasNext()) {
    const f = it.next(), m = f.getName().match(/^data-(\d{4}-\d{2}-\d{2})\.json$/);
    if (m) list.push([m[1], f]);
  }
  list.sort(function (a, b) { return a[0] < b[0] ? 1 : -1; });
  list.slice(KEEP_SNAPSHOTS).forEach(function (x) { x[1].setTrashed(true); });
}

/* ---------------- 安全 ---------------- */
function secret_() {
  let s = props_().getProperty('TOKEN_SECRET');
  if (!s) { s = Utilities.getUuid() + Utilities.getUuid(); props_().setProperty('TOKEN_SECRET', s); }
  return s;
}
function b64_(bytes) { return Utilities.base64EncodeWebSafe(bytes).replace(/=+$/, ''); }
function hash_(pw, salt) {
  const key = Utilities.newBlob(salt).getBytes();
  let h = Utilities.computeHmacSha256Signature(Utilities.newBlob(salt + ':' + pw).getBytes(), key);
  for (let i = 0; i < HASH_ROUNDS; i++) h = Utilities.computeHmacSha256Signature(h, key);
  return b64_(h);
}
function sign_(s) { return b64_(Utilities.computeHmacSha256Signature(Utilities.newBlob(s).getBytes(), Utilities.newBlob(secret_()).getBytes())); }
function token_(u) {
  const payload = b64_(Utilities.newBlob(JSON.stringify({ u: u.name.toLowerCase(), pv: u.pv, i: Date.now() })).getBytes());
  return payload + '.' + sign_(payload);
}
function auth_(tok) {
  const parts = String(tok || '').split('.');
  if (parts.length !== 2 || sign_(parts[0]) !== parts[1]) fail_('登录已失效，请重新登录', 'auth');
  let p;
  try {
    let s = parts[0]; while (s.length % 4) s += '=';
    p = JSON.parse(Utilities.newBlob(Utilities.base64DecodeWebSafe(s)).getDataAsString());
  } catch (e) { fail_('登录已失效，请重新登录', 'auth'); }
  const u = getUser_(p.u);
  if (!u || u.pv !== p.pv || Date.now() - p.i > TOKEN_DAYS * 86400000) fail_('登录已失效，请重新登录', 'auth');
  return u;
}
function adminOnly_(tok) { const u = auth_(tok); if (!u.admin) fail_('只有管理员可以这样做'); return u; }
function pub_(u) { return { username: u.name, admin: !!u.admin, created: u.created }; }
function cleanName_(n) {
  n = String(n || '').trim();
  if (!/^[A-Za-z0-9_一-龥]{2,20}$/.test(n)) fail_('用户名只能用 2–20 位中文、字母、数字或下划线');
  return n;
}
function rand_(n) { return Utilities.getUuid().replace(/-/g, '').slice(0, n); }
function randCode_(n) {
  const cs = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let s = ''; const src = Utilities.getUuid().replace(/-/g, '') + Utilities.getUuid().replace(/-/g, '');
  for (let i = 0; i < n; i++) s += cs[parseInt(src.substr(i * 2, 2), 16) % cs.length];
  return s;
}
function withLock_(fn) {
  const lock = LockService.getScriptLock();
  lock.waitLock(25000);
  try { return fn(); } finally { lock.releaseLock(); }
}
function fail_(msg, code) { const e = new Error(msg); e.userError = true; e.code = code; throw e; }
function json_(o) { return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON); }
