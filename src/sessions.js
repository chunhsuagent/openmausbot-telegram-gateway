/** Telegram-side conversation (thread) selection for one pinned OpenMausBot bot.
 * Every function here is pure so the routing rules can be tested without a server. */

export const SESSION_LIST_LIMIT = 8;
const TITLE_MAX = 80;
const LABEL_MAX = 40;

/** `/cmd@BotName arg` → { name, arg }. Unknown commands come back with name "". */
export function parseCommand(text, botUsername = "") {
  const raw = String(text ?? "").trim();
  const match = /^\/([A-Za-z_]+)(?:@([A-Za-z0-9_]+))?(?:\s+([\s\S]*))?$/.exec(raw);
  if (!match) return { name: "", arg: "" };
  const [, cmd, target, rest] = match;
  if (target && botUsername && target.toLowerCase() !== String(botUsername).toLowerCase()) {
    return { name: "", arg: "" };
  }
  const known = {
    start: "menu",
    bots: "menu",
    help: "menu",
    stop: "stop",
    new: "new",
    sessions: "sessions",
    session: "sessions",
  };
  return { name: known[cmd.toLowerCase()] ?? "", arg: String(rest ?? "").trim() };
}

/** A title the server accepts and a person can read on a phone. */
export function cleanTitle(raw) {
  return String(raw ?? "")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, TITLE_MAX);
}

export function shortLabel(title, max = LABEL_MAX) {
  const text = cleanTitle(title) || "（未命名對話）";
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** Threads a person may pick from Telegram: the bot's own, not archived, not a teammate's work hand-off. */
export function listableTasks(bot, limit = SESSION_LIST_LIMIT) {
  const tasks = Array.isArray(bot?.tasks) ? bot.tasks : [];
  const own = tasks.filter((task) => task?.threadId && !task.archivedAt && !task.openedBy);
  own.sort((a, b) => (b.updatedAt ?? b.createdAt ?? 0) - (a.updatedAt ?? a.createdAt ?? 0));
  const main = bot?.mainThreadId ? own.find((task) => task.threadId === bot.mainThreadId) : undefined;
  const rest = own.filter((task) => task !== main);
  return (main ? [main, ...rest] : rest).slice(0, limit);
}

export function taskTitle(bot, threadId) {
  const task = (bot?.tasks ?? []).find((item) => item.threadId === threadId);
  if (!task) return "";
  if (threadId === bot?.mainThreadId && !task.title) return "主對話";
  return cleanTitle(task.title) || "（未命名對話）";
}

export function threadBelongs(bot, threadId) {
  if (!bot || typeof threadId !== "string" || !/^[\w-]+$/.test(threadId)) return false;
  if (threadId === bot.threadId || threadId === bot.mainThreadId) return true;
  return (bot.tasks ?? []).some((task) => task.threadId === threadId);
}

/** The thread a Telegram message goes to: a reply to a linked message wins, then the saved choice, then the main thread.
 * A thread that no longer belongs to the pinned bot is never used. */
export function resolveTargetThread(bot, { replyThreadId, activeThreadId } = {}) {
  if (replyThreadId && threadBelongs(bot, replyThreadId)) return { threadId: replyThreadId, via: "reply" };
  if (activeThreadId && threadBelongs(bot, activeThreadId)) return { threadId: activeThreadId, via: "active" };
  const fallback = bot?.mainThreadId && threadBelongs(bot, bot.mainThreadId) ? bot.mainThreadId : bot?.threadId;
  return { threadId: fallback, via: "default" };
}

/** Inline keyboard: one button per thread, the active one marked. callback_data stays under Telegram's 64 bytes. */
export function sessionsKeyboard(bot, activeThreadId, limit = SESSION_LIST_LIMIT) {
  const rows = listableTasks(bot, limit).map((task) => {
    const mark = task.threadId === activeThreadId ? "✅ " : "";
    const busy = task.busy ? " ⏳" : "";
    const title = task.threadId === bot.mainThreadId ? `🏠 ${shortLabel(task.title || "主對話", 32)}` : shortLabel(task.title);
    return [{ text: `${mark}${title}${busy}`, callback_data: `ses:${task.threadId}` }];
  });
  rows.push([{ text: "🆕 新對話", callback_data: "ses:new" }]);
  return rows;
}

/** Buttons for /stop when the active thread is idle but other threads are running. */
export function stopKeyboard(bot) {
  return (bot?.tasks ?? [])
    .filter((task) => task.busy && !task.openedBy)
    .slice(0, SESSION_LIST_LIMIT)
    .map((task) => [{ text: `🛑 ${shortLabel(task.title)}`, callback_data: `stop:${task.threadId}` }]);
}

/** Which thread /stop means. Reply target first, then the active thread if it is running. Otherwise ask. */
export function stopTarget(bot, { replyThreadId, activeThreadId } = {}) {
  const busy = (threadId) => (bot?.tasks ?? []).some((task) => task.threadId === threadId && task.busy);
  if (replyThreadId && threadBelongs(bot, replyThreadId)) return { threadId: replyThreadId };
  if (activeThreadId && busy(activeThreadId)) return { threadId: activeThreadId };
  const running = (bot?.tasks ?? []).filter((task) => task.busy && !task.openedBy);
  if (running.length === 1) return { threadId: running[0].threadId };
  if (running.length > 1) return { choose: true };
  return { threadId: activeThreadId && threadBelongs(bot, activeThreadId) ? activeThreadId : bot?.mainThreadId ?? bot?.threadId, idle: true };
}

/** A visible label on replies from a thread the person is not currently in. */
export function threadPrefix(title, isActive) {
  if (isActive) return "";
  return `〔${shortLabel(title, 30)}〕\n`;
}
