"use strict";
// DBには A / B で保存し、画面ではこの名前で表示する
const LABEL = { A: "協力", B: "裏切り", C: "予言" };
const $ = (id) => document.getElementById(id);
let session = null, timer = null, lastLog = "", lastPhase = "", byCoins = false, lastState = null;
try { session = JSON.parse(sessionStorage.getItem("uragiri")); } catch {}

async function rpc(name, args) {
  const res = await fetch(`${CONFIG.url}/rest/v1/rpc/${name}`, {
    method: "POST",
    headers: { apikey: CONFIG.key, "Content-Type": "application/json" },
    body: JSON.stringify(args),
  });
  const text = await res.text();
  const data = text ? JSON.parse(text) : null;
  if (!res.ok) throw new Error(data?.code === "PGRST202"
    ? "データベースの準備がまだです（schema.sql を実行してください）" : data?.message || "通信エラー");
  return data;
}
const auth = () => ({ p_code: session.code, p_token: session.token });

function showError(message) {
  $("error").textContent = message || "";
  $("error").hidden = !message;
}
async function act(name, args = {}) {
  try { showError(); await rpc(name, { ...auth(), ...args }); await refresh(); return true; }
  catch (e) { showError(e.message); return false; }
}

async function enter(name, args) {
  try {
    showError();
    session = await rpc(name, args);
    try {
      sessionStorage.setItem("uragiri", JSON.stringify(session));
      localStorage.setItem("uragiri-last", JSON.stringify({ ...session, name: args.p_name.trim() }));
    } catch {}
    poll();
  } catch (e) { showError(e.message); }
}
// 閉じたタブから戻れるように、最後に入った部屋を端末に覚えておく
function saved() {
  try { return JSON.parse(localStorage.getItem("uragiri-last")); } catch { return null; }
}
function drawRejoin() {
  const last = saved();
  $("rejoin").hidden = !last;
  if (last) $("rejoin").textContent = `部屋 ${last.code} に「${last.name}」で戻る`;
}
function leave() {
  const token = session?.token;
  session = null; lastState = null; shownPhase = ""; clearTimeout(timer);
  try {
    // 別のタブで入った部屋の記録は消さない
    if (saved()?.token === token) localStorage.removeItem("uragiri-last");
    sessionStorage.removeItem("uragiri");
  } catch {}
  drawRejoin();
  $("home").hidden = false; $("game").hidden = true;
}

// 通信の往復の中間を基準に締切を端末の時計へ換算し、全員の残り秒数をそろえる
let sent = 0, applied = 0;
const TIMED = ["talk", "vote", "result"];
async function refresh() {
  const current = session, seq = ++sent, t0 = Date.now();
  const state = await rpc("get_state", auth());
  if (session !== current || seq < applied) return; // 追い越された古い応答は捨てる
  applied = seq;
  state.deadline = TIMED.includes(state.phase) ? (t0 + Date.now()) / 2 + state.seconds_left * 1000 : null;
  render(state);
}
async function poll() {
  clearTimeout(timer);
  if (!session) return;
  try { await refresh(); showErrorIfNetwork(false); }
  catch (e) {
    if (e.message.startsWith("部屋が見つからない")) { leave(); showError("部屋から退出しました（退出させられたか、部屋がなくなりました）"); return; }
    showErrorIfNetwork(true, e.message);
  }
  clearTimeout(timer);
  // 締切の直後に取りに行き、画面が切り替わるタイミングをそろえる
  const until = lastState?.deadline ? lastState.deadline - Date.now() : 1000;
  const wait = until < -1000 ? 1000 : Math.min(1000, Math.max(250, until + 100));
  if (session) timer = setTimeout(poll, wait);
}

const INTRO = 2; // フェーズ名を表示する秒数
let finishedAt = 0, shownPhase = "";
function drawClock() {
  const s = session && lastState;
  if (!s) { $("clock").hidden = $("banner").hidden = true; return; }
  if (s.phase !== shownPhase) {
    if (s.phase === "finished" && shownPhase) finishedAt = Date.now() + INTRO * 1000;
    shownPhase = s.phase;
  }
  const limit = { talk: 60, vote: s.closing ? 10 : s.powers === false ? 30 : 60, result: (s.result?.duration || 12) - INTRO }[s.phase];
  const left = s.deadline ? Math.max(0, (s.deadline - Date.now()) / 1000) : 0;
  const intro = (s.deadline && left > limit && !s.closing) || (s.phase === "finished" && Date.now() < finishedAt);
  $("banner").hidden = !intro;
  if (intro) {
    $("bannerSub").textContent = s.phase === "finished" ? "全ラウンド終了"
      : s.total > 1 && s.round === s.total ? "🔥 最終ラウンド（点数2倍）" : `第${s.round}ラウンド`;
    $("bannerTitle").textContent = { talk: "宣言フェーズ", vote: "選択フェーズ", result: "開票フェーズ", finished: "最終結果" }[s.phase];
  }
  const over = !s.deadline || s.phase === "result"; // 開票中は秒数を出さない
  $("clock").hidden = over;
  if (over) return;
  $("closingNote").hidden = !s.closing;
  const shown = Math.min(limit, left);
  $("seconds").textContent = Math.ceil(shown);
  $("progress").style.width = `${(shown / limit) * 100}%`;
  $("clock").classList.toggle("urgent", s.phase !== "result" && shown <= 10);
}
setInterval(drawClock, 100);
let offline = false;
function showErrorIfNetwork(failed, message) {
  if (failed) showError(message); else if (offline) showError();
  offline = failed;
}

function el(tag, text, cls) {
  const node = document.createElement(tag);
  node.textContent = text;
  if (cls) node.className = cls;
  return node;
}

// 他の人の宣言は、全員が確定してから表示する（観戦中のGMは最初から見える）
const declarationsOpen = (s) => s.phase !== "talk" || !s.me.playing || s.players.every((p) => p.decided);

let playersKey = "";
function renderPlayers(s) {
  const count = (v) => s.players.filter((p) => p.declared === v).length;
  $("rankLabel").textContent = `順位表（${s.players.length}人）`
    + (s.phase !== "talk" ? "" : declarationsOpen(s)
      ? `　宣言 協力${count("A")}・裏切り${count("B")}・予言${count("C")}`
      : `　宣言の確定 ${s.players.filter((p) => p.decided).length}/${s.players.length}人`);
  if (s.phase === "finished" && lastPhase !== "finished") $("rank").open = true;
  lastPhase = s.phase;

  // 最終結果は常に順位順（サーバーの並び）
  $("sort").hidden = s.phase === "finished";
  $("sort").textContent = byCoins ? "並び：コインの多い順（押すと参加順）" : "並び：参加順（押すとコインの多い順）";
  // 開票が終わるまで、コインは増減前で表示する
  const hidden = s.phase === "result" && reveal && reveal.shown < reveal.rows.length ? reveal.rows : [];
  const before = new Map(hidden.map((x) => [x.name, x.before ?? undefined]));
  const players = s.players.map((p) => ({ ...p, coins: before.get(p.name) ?? p.coins }));
  const list = byCoins && s.phase !== "finished" ? players.sort((x, y) => y.coins - x.coins) : players;
  const key = JSON.stringify([list, s.phase, s.me.is_gm, session.code]);
  if (key === playersKey) return;
  playersKey = key;
  $("players").replaceChildren(...list.map((p) => {
    const li = el("li", "", p.online ? "" : "off");
    let tag = "";
    if (s.phase === "talk") tag = p.declared ? LABEL[p.declared] : p.decided ? "確定済" : "考え中";
    if (s.phase === "vote") tag = p.voted ? "選択済" : "選択中";
    const mark = `${p.is_host ? "👑" : ""}${p.name === s.me.name ? "（あなた）" : ""}`;
    const coins = s.phase === "finished"
      ? `${p.rank}位 ${p.final}コイン（ボーナス+${p.bonus}）` : `${p.coins}コイン`;
    li.append(el("span", `${p.name}${mark}`), el("span", tag, s.phase === "talk" && p.declared ? `said ${p.declared}` : "tag"), el("b", coins));
    if (s.me.is_gm && p.name !== s.gm) {
      const kick = el("button", "退出", "kick");
      kick.onclick = () => { if (confirm(`${p.name}さんを退出させますか？`)) act("kick_player", { p_name: p.name }); };
      li.append(kick);
    }
    return li;
  }));
}

// 観戦中のGM向け：「名前：協力」の答えの部分をリアルタイムで書き換える
let watchKey = "";
function renderWatch(s) {
  const list = s.watch;
  $("watch").hidden = !list;
  if (!list) return;
  const key = JSON.stringify([session.code, s.phase, list]);
  if (key === watchKey) return; // 変化がない時は作り直さない
  watchKey = key;
  const voting = s.phase === "vote";
  const count = (v) => list.filter((p) => (voting ? p.vote : p.declared) === v).length;
  $("watchCount").textContent = `現在の状況　協力 ${count("A")}・裏切り ${count("B")}・予言 ${count("C")}・${voting ? "未選択" : "未宣言"} ${count(null)}`;
  $("watchList").replaceChildren(...list.map((p) => {
    const li = el("li", "", voting && p.vote && betrayed(p) ? "betray" : "");
    const now = voting ? p.vote : p.declared;
    li.append(el("span", `${p.name}：`), el("b", LABEL[now] || (voting ? "未選択" : "考え中"), `pick ${now || "none"}`));
    const notes = [];
    if (voting) notes.push(`宣言 ${LABEL[p.declared] || "なし"}`);
    if (p.accuse) notes.push(`🔎 ${p.accuse}さんを告発`);
    if (p.ride) notes.push(`🚣 ${p.ride}さんに便乗`);
    if (notes.length) li.append(el("small", notes.join("　")));
    return li;
  }));
}

let draft = { key: "", choice: null }; // 確定前の宣言
let partnerKey = "";
function renderPromise(s) {
  const pr = s.promise;
  const talking = s.phase === "talk";
  $("incoming").replaceChildren(...(talking && pr && s.rights.promise ? pr.incoming : []).map((x) => {
    const box = el("div", "", "panel ask");
    const pair = el("div", "", "pair");
    for (const [label, ok] of [["約束する", true], ["断る", false]]) {
      const button = el("button", label, ok ? "" : "sub");
      button.onclick = () => act("answer_promise", { p_id: x.id, p_accept: ok });
      pair.append(button);
    }
    box.append(el("b", `🤝 ${x.from}さんから「2人で${LABEL[x.choice]}」の約束`), pair);
    return box;
  }));
  $("promise").hidden = !pr || !s.rights.promise || !["talk", "vote"].includes(s.phase) || (s.phase === "vote" && !pr.list.length);
  if (!pr) return;
  $("promises").replaceChildren(...pr.list.map((x) => el("li", `${x.from} 🤝 ${x.to}：2人で${LABEL[x.choice]}`)));
  const joined = pr.list.some((x) => x.from === s.me.name || x.to === s.me.name); // このラウンドの約束
  $("promiseForm").hidden = !talking || pr.used || joined || !s.me.playing;
  $("promiseNote").textContent = !talking || !s.me.playing ? "" : joined ? "このラウンドは約束が成立しています" : pr.used ? "あなたはもう約束に誘いました"
    : pr.outgoing ? `${pr.outgoing.to}さんの返事待ち（2人で${LABEL[pr.outgoing.choice]}）` : "相手を選んで申し込もう";
  const names = s.players.map((p) => p.name).filter((n) => n !== s.me.name && !pr.taken.includes(n));
  const key = JSON.stringify(names);
  if (key !== partnerKey) { // 選んでいる最中に作り直さない
    partnerKey = key;
    const chosen = $("partner").value;
    $("partner").replaceChildren(...names.map((n) => new Option(n, n)));
    if (names.includes(chosen)) $("partner").value = chosen;
  }
}

const itemKeys = {};
function renderItems(s) {
  $("items").hidden = s.phase !== "vote" || !s.items || !s.me.playing || !(s.rights.accuse || s.rights.ride);
  if ($("items").hidden) return;
  $("accuseBox").hidden = !s.rights.accuse;
  $("rideBox").hidden = !s.rights.ride;
  for (const [kind, label] of [["accuse", "告発する"], ["ride", "便乗する"]]) {
    const item = s.items[kind], select = $(`${kind}Target`), button = $(kind);
    // 1ラウンドに使える権利は1つ（自分が誘った約束が成立したラウンドも含む）
    const other = s.items[kind === "accuse" ? "ride" : "accuse"].target
      || s.promise.list.some((x) => x.from === s.me.name);
    const blocked = !item.used && !item.target && Boolean(other);
    const names = s.players.filter((p) => p.name !== s.me.name && (kind === "ride" || p.declared)).map((p) => p.name);
    const key = JSON.stringify(names);
    if (key !== itemKeys[kind]) { // 選んでいる最中に作り直さない
      itemKeys[kind] = key;
      const chosen = select.value;
      select.replaceChildren(...names.map((n) => new Option(n, n)));
      if (names.includes(chosen)) select.value = chosen;
    }
    if (item.target) select.value = item.target;
    select.disabled = item.used || blocked || Boolean(item.target);
    button.disabled = item.used || blocked || (!item.target && !names.length);
    button.textContent = item.used ? "使用済み" : item.target ? "取り消す" : blocked ? "次回以降" : label;
    button.classList.toggle("sub", Boolean(item.target));
    button.onclick = () => act("use_item", { p_kind: kind, p_to: item.target ? null : select.value });
  }
}

// 開票：1人ずつ公開する。サーバーの残り時間を基準にするので全員の画面がほぼ揃う
const FIRST = 1000, STEP = 2000;
let reveal = null;

// 開票が出そろったら「次に進む」を表示する。全員が押すと次へ
function renderNext(s) {
  const done = s?.phase === "result" && reveal && reveal.shown === reveal.rows.length;
  $("nextBox").hidden = !done;
  if (!done) return;
  const waiting = s.players.filter((p) => !p.ready);
  const agreed = s.me.playing && !waiting.some((p) => p.name === s.me.name);
  $("next").hidden = !s.me.playing;
  $("next").disabled = agreed;
  $("next").textContent = agreed ? "同意しました" : s.round < s.total ? "次に進む" : "最終結果へ";
  $("nextNote").textContent = `同意 ${s.players.length - waiting.length}/${s.players.length}人`
    + (waiting.length ? `（待っている人：${waiting.map((p) => p.name).join("、")}）` : "");
}

function renderResult(s) {
  const r = s.result;
  if (!r) { clearInterval(reveal?.timer); reveal = null; $("result").replaceChildren(); return; }
  const key = `${session.code}:${s.round}`;
  if (reveal?.key === key) return;
  clearInterval(reveal?.timer);
  const duration = r.duration || 12;
  const elapsed = s.phase === "finished" ? Infinity : (duration - INTRO) * 1000 - (s.deadline - Date.now());
  reveal = { key, rows: r.rows, shown: 0, start: Date.now() - elapsed };
  const head = el("h2", ""), sub = el("p", ""), list = el("ul", "", "reveal");
  $("result").replaceChildren(head, sub, list);
  const tick = () => {
    const due = Math.max(0, Math.min(r.rows.length, Math.floor((Date.now() - reveal.start - FIRST) / STEP) + 1));
    const added = due > reveal.shown;
    while (reveal.shown < due) list.prepend(card(r.rows[reveal.shown++]));
    const open = r.rows.slice(0, reveal.shown);
    const done = reveal.shown === r.rows.length;
    const votes = (v) => open.filter((x) => x.vote === v).length;
    head.textContent = !done ? `開票中… ${reveal.shown}/${r.rows.length}`
      : r.b === 0 ? (r.c ? "裏切りなし！予言は外れ" : "全員協力！")
      : r.b <= r.a ? ((r.c || 0) >= r.b ? "裏切りは見破られた！" : "裏切り成功！")
      : "裏切りすぎ！全員損";
    sub.textContent = `協力 ${votes("A")}票 ／ 裏切り ${votes("B")}票 ／ 予言 ${votes("C")}票 ／ 寝返り ${open.filter(betrayed).length}人`;
    list.classList.toggle("done", done);
    if (done) { clearInterval(reveal.timer); renderNext(lastState); }
    if (added && lastState) renderPlayers(lastState);
  };
  reveal.timer = setInterval(tick, 200);
  tick();
}

const betrayed = (row) => Boolean(row.vote && row.declared && row.vote !== row.declared);

function card(row) {
  const kind = !row.declared ? "宣言なし" : betrayed(row) ? "🗡 寝返り！" : "宣言どおり";
  const li = el("li", "", betrayed(row) ? "betray" : "");
  const top = el("div", "", "who");
  top.append(el("b", row.name), el("span", kind), el("b", `${row.delta > 0 ? "+" : ""}${row.delta}`, "delta"));
  const flow = el("div", "", "flow");
  const chip = (title, v, cls) => {
    const box = el("div", "", `chip ${v || "none"} ${cls}`);
    box.append(el("small", title), el("b", LABEL[v] || "なし"));
    return box;
  };
  flow.append(chip("宣言", row.declared, ""), el("span", "➜", "arrow"), chip("投票", row.vote, "late"));
  li.append(top, flow);
  for (const x of row.items || []) {
    const text = x.type === "ride" ? `🚣 ${x.who}に便乗`
      : x.type === "accuse" ? `🔎 ${x.who}を告発 → ${x.hit ? "当たり！" : "外れ"}`
      : `🔎 ${x.who}に告発された → ${x.hit ? "見破られた！" : "潔白！"}`;
    const line = el("div", `${text} `, "pline");
    line.append(el("b", `${x.pts > 0 ? "+" : ""}${x.pts}`, "delta"));
    li.append(line);
  }
  if (row.promise) {
    const x = row.promise, line = el("div", `🤝 ${x.partner}と「2人で${LABEL[x.choice]}」→ ${x.kept ? "守った" : "破った！"} `, x.kept ? "pline" : "pline broke");
    line.append(el("b", `${x.pts > 0 ? "+" : ""}${x.pts}`, "delta"));
    li.append(line);
  }
  if (row.base !== undefined) li.append(breakdown(row));
  return li;
}

const signed = (n) => `${n > 0 ? "+" : n < 0 ? "" : "±"}${n}`;

// 得点の増減の内訳（タップで開閉）
function breakdown(row) {
  const rows = [
    [`基本の点数（${LABEL[row.vote]}）`, row.base],
    [row.vote === row.declared ? "宣言どおり" : "宣言と違う", row.bonus],
    ...(row.items || []).map((x) => [x.type === "ride" ? "便乗" : x.type === "accuse" ? "告発" : "告発された", x.pts]),
    ...(row.promise ? [["約束", row.promise.pts]] : []),
    ["合計", row.delta],
  ];
  const box = el("details", "", "breakdown"), table = el("table", "");
  for (const [label, n] of rows) {
    const tr = el("tr", "");
    tr.append(el("td", label), el("td", signed(n)));
    table.append(tr);
  }
  box.append(el("summary", "内訳を見る"), table);
  return box;
}

function render(s) {
  for (const x of s.players) x.decided ??= !!x.declared;
  const on = s.powers !== false; // SQLを更新する前は、まとめてオン・オフ
  s.rights ??= { promise: on, accuse: on, ride: on };
  s.me.playing ??= !s.me.is_gm; // SQLを更新する前でも今まで通り動くように
  lastState = s;
  drawClock();
  $("home").hidden = true; $("game").hidden = false;
  $("roomCode").textContent = session.code;
  const roundName = s.total > 1 && s.round === s.total ? "🔥最終R（2倍）" : `第${s.round}/${s.total}R `;
  $("status").textContent = {
    lobby: `プレイヤー ${s.players.length}/20`,
    talk: `${roundName}宣言フェーズ`,
    vote: `${roundName}選択フェーズ`,
    result: `${roundName}開票フェーズ`,
    finished: "最終結果",
  }[s.phase];
  $("gmLine").textContent = s.gm ? `🎩 ゲームマスター：${s.gm}${s.me.is_gm ? "（あなた）" : ""}${s.players.some((p) => p.name === s.gm) ? "・プレイ" : "・観戦"}` : "";
  $("choiceLabel").hidden = !s.me.playing;
  $("lobby").hidden = s.phase !== "lobby";
  $("start").hidden = $("roundsLabel").hidden = $("powersLabel").hidden = $("coinsLabel").hidden = !s.me.is_host;
  $("start").disabled = s.players.length < 2;
  $("choice").hidden = !["talk", "vote"].includes(s.phase) || (s.phase === "vote" && !s.me.playing);
  // 時間切れでも、全員の宣言がそろうまでは次へ進まない
  const waiting = s.phase === "talk" && s.seconds_left <= 0;
  const missing = waiting ? s.players.filter((p) => !p.decided).map((p) => p.name) : [];
  $("waiting").hidden = !missing.length;
  $("waiting").textContent = `⏳ 宣言を待っています：${missing.join("、")}`
    + (s.me.is_gm ? "（戻らない人は順位表の「退出」で外せます）" : "");
  $("skip").hidden = !(s.phase === "talk" && s.me.is_host) || waiting;
  // 宣言も選択も、ボタンで選んでから「確定」を押すまで送らない（選択は締め切りまで変更できる）
  const pickKey = `${session.code}:${s.round}:${s.phase}`;
  if (draft.key !== pickKey) draft = { key: pickKey, choice: null };
  const fixed = s.phase === "talk" && !!s.me.declared;
  const current = s.phase === "talk" ? s.me.declared : s.me.vote; // 確定済みの答え
  const picked = fixed ? current : draft.choice || current;
  const pending = Boolean(draft.choice && draft.choice !== current);
  $("confirm").hidden = !(["talk", "vote"].includes(s.phase) && s.me.playing && !fixed);
  $("confirm").disabled = !pending;
  $("confirm").textContent = pending
    ? (s.phase === "talk" ? `「${LABEL[draft.choice]}」で宣言を確定` : `「${LABEL[draft.choice]}」${current ? "に変更して" : "で"}確定`)
    : current ? `「${LABEL[current]}」で確定済み` : "選んでから確定してください";
  $("choiceLabel").textContent = s.phase === "talk"
    ? (fixed ? `宣言を確定しました：${LABEL[s.me.declared]}` : "何を選ぶか宣言しよう（ウソでもOK）")
      + (declarationsOpen(s) ? "" : "\n他の人の宣言は、全員が確定すると表示されます")
    : `${s.me.vote ? `確定：${LABEL[s.me.vote]}（締め切りまで変えられます）` : "本当の票を入れよう"}\n（あなたの宣言：${LABEL[s.me.declared] || "なし"}）`;
  // ボタンには、その答えを「宣言した」人を表示する（本当の選択は開票まで秘密）
  for (const [id, v] of [["a", "A"], ["b", "B"], ["c", "C"]]) {
    $(id).classList.toggle("on", picked === v);
    $(id).disabled = !s.me.playing || fixed;
    const names = s.players.filter((p) => p.declared === v).map((p) => p.name);
    $(id).querySelector("small").textContent = declarationsOpen(s)
      ? `宣言 ${names.length}人${names.length ? `\n${names.join("\n")}` : ""}` : "";
  }
  $("again").hidden = !(s.phase === "finished" && s.me.is_host);

  $("gmPlayLabel").hidden = !s.me.is_gm;
  $("gmPlay").checked = s.me.playing;

  renderWatch(s);
  renderPromise(s);
  renderItems(s);
  renderResult(s);
  renderNext(s);

  renderPlayers(s);

  const log = JSON.stringify(s.messages);
  if (log !== lastLog) {
    lastLog = log;
    $("log").replaceChildren(...s.messages.map((m) => el("li", `${m.name}：${m.body}`)));
    $("log").scrollTop = $("log").scrollHeight;
  }
}

$("sort").onclick = () => { byCoins = !byCoins; render(lastState); };
for (const [id, v] of [["promiseA", "A"], ["promiseB", "B"], ["promiseC", "C"]]) {
  $(id).onclick = () => act("propose_promise", { p_to: $("partner").value, p_choice: v });
}
$("rejoin").onclick = () => {
  const last = saved();
  if (!last) return drawRejoin();
  showError();
  session = { code: last.code, token: last.token };
  try { sessionStorage.setItem("uragiri", JSON.stringify(session)); } catch {}
  poll();
};
drawRejoin();
// 全角で入力しても同じコードになるようにそろえる
const cleanCode = (v) => v.normalize("NFKC").replace(/\s/g, "").toUpperCase();
$("create").onclick = () => {
  const code = cleanCode($("newCode").value);
  enter("create_room", { p_name: $("name").value, ...(code && { p_code: code }) });
};
$("join").onclick = () => enter("join_room", { p_code: cleanCode($("code").value), p_name: $("name").value });
$("start").onclick = () => {
  const text = $("coins").value.trim(), coins = Number(text);
  if (!text || !Number.isInteger(coins) || coins < 0 || coins > 5000) return alert("最初のコインは0〜5000の整数で入力してください");
  const rights = { p_promise: $("usePromise").checked, p_accuse: $("useAccuse").checked, p_ride: $("useRide").checked };
  const values = Object.values(rights), any = values.some(Boolean);
  // 全部オン・全部オフの時は従来の指定だけ送る
  act("start_game", { p_rounds: Number($("rounds").value), p_powers: any, p_coins: coins, ...(any && !values.every(Boolean) && rights) });
};
$("skip").onclick = () => act("skip_talk");
$("next").onclick = () => act("ready_next");
$("gmPlay").onchange = () => act("set_gm_play", { p_play: $("gmPlay").checked });
$("rulesOpen").onclick = () => { $("rulesDialog").showModal(); $("rulesDialog").scrollTop = 0; };
$("rulesClose").onclick = () => $("rulesDialog").close();
$("again").onclick = () => act("play_again");
for (const [id, v] of [["a", "A"], ["b", "B"], ["c", "C"]]) {
  $(id).onclick = () => {
    draft.choice = v;
    render(lastState);
  };
}
$("confirm").onclick = () => { if (draft.choice) act("choose", { p_choice: draft.choice }); };
$("leave").onclick = async () => {
  if (lastState && !["lobby", "finished"].includes(lastState.phase)
      && !confirm("退出すると、このゲームには戻れません。退出しますか？")) return;
  try { await rpc("leave_room", auth()); } catch {}
  leave(); showError();
};
$("say").onsubmit = async (e) => {
  e.preventDefault();
  const body = $("msg").value.trim();
  if (body && await act("send_message", { p_body: body })) $("msg").value = "";
};
$("invite").onclick = async () => {
  const link = `${location.origin}${location.pathname}?room=${encodeURIComponent(session.code)}`;
  try { await navigator.clipboard.writeText(link); $("invite").textContent = "コピーしました"; }
  catch { prompt("このリンクを共有してください", link); }
};

$("code").value = new URLSearchParams(location.search).get("room") || "";
if (session && $("code").value && $("code").value.toUpperCase() !== session.code) session = null;
poll();

// ボタンの効果音（音声ファイルなしで、その場で作る）
let audio = null, muted = false;
try { muted = localStorage.getItem("uragiri-muted") === "1"; } catch {}
function beep(from, to, length = 0.09) {
  if (muted) return;
  try {
    audio ||= new (window.AudioContext || window.webkitAudioContext)();
    audio.resume(); // iPhoneではタップの中で再開する必要がある
    const t = audio.currentTime, osc = audio.createOscillator(), gain = audio.createGain();
    osc.type = "triangle";
    osc.frequency.setValueAtTime(from, t);
    osc.frequency.exponentialRampToValueAtTime(to, t + length);
    gain.gain.setValueAtTime(0.18, t);
    gain.gain.exponentialRampToValueAtTime(0.001, t + length);
    osc.connect(gain).connect(audio.destination);
    osc.start(t); osc.stop(t + length);
  } catch {} // 音が出せない環境ではそのまま遊べるようにする
}
// ノイズの高さを一気に上げて「シュッ」という音を作る
function swish(length = 0.22) {
  if (muted) return;
  try {
    audio ||= new (window.AudioContext || window.webkitAudioContext)();
    audio.resume();
    const t = audio.currentTime;
    const buffer = audio.createBuffer(1, Math.ceil(audio.sampleRate * length), audio.sampleRate);
    const data = buffer.getChannelData(0);
    for (let i = 0; i < data.length; i++) data[i] = Math.random() * 2 - 1;
    const noise = audio.createBufferSource(), filter = audio.createBiquadFilter(), gain = audio.createGain();
    noise.buffer = buffer;
    filter.type = "bandpass";
    filter.Q.value = 1.2;
    filter.frequency.setValueAtTime(600, t);
    filter.frequency.exponentialRampToValueAtTime(6000, t + length);
    gain.gain.setValueAtTime(0.001, t);
    gain.gain.exponentialRampToValueAtTime(0.5, t + length * 0.4);
    gain.gain.exponentialRampToValueAtTime(0.001, t + length);
    noise.connect(filter).connect(gain).connect(audio.destination);
    noise.start(t);
  } catch {}
}
const SOUNDS = { a: [520, 880, 0.14], b: [330, 150, 0.18], c: [600, 1200, 0.22], start: [440, 990, 0.25] };
function drawMute() { $("mute").textContent = muted ? "🔇 音：オフ" : "🔊 音：オン"; }
document.addEventListener("click", (e) => {
  const button = e.target.closest("button, summary");
  if (!button) return;
  if (button.id === "mute") {
    muted = !muted;
    try { localStorage.setItem("uragiri-muted", muted ? "1" : "0"); } catch {}
    drawMute();
  }
  // 順位表の開閉は「シュッ」
  if (button.id === "rankLabel") { swish(); return; }
  beep(...(SOUNDS[button.id] || [660, 720]));
}, true);
drawMute();
