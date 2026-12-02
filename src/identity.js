/** Who may talk to this gateway, and where it may send unauthenticated API calls. */

export function allowRule(env = process.env) {
  const username = String(env.OMB_TELEGRAM_ALLOW_USERNAME ?? "").trim().replace(/^@/, "").toLowerCase();
  const rawId = String(env.OMB_TELEGRAM_ALLOW_USER_ID ?? "").trim();
  if (rawId && !/^\d{1,20}$/.test(rawId)) throw new Error("OMB_TELEGRAM_ALLOW_USER_ID must be a numeric Telegram user id");
  return { username, userId: rawId };
}

/** Every configured condition must hold. A numeric id is preferred: a username can be changed or given up. */
export function isAllowedUser(from, rule) {
  if (!from || from.is_bot) return false;
  if (!rule?.username && !rule?.userId) return false;
  if (rule.userId && String(from.id ?? "") !== rule.userId) return false;
  if (rule.username && String(from.username ?? "").replace(/^@/, "").toLowerCase() !== rule.username) return false;
  return true;
}

export function describeRule(rule) {
  return [rule.userId ? `id ${rule.userId}` : "", rule.username ? `@${rule.username}` : ""].filter(Boolean).join(" + ");
}

/** The gateway calls OpenMausBot without credentials and relies on loopback, so it must not be pointed elsewhere. */
export function isLoopbackUrl(raw) {
  try {
    const url = new URL(raw);
    if (url.protocol !== "http:" && url.protocol !== "https:") return false;
    const host = url.hostname.replace(/^\[|\]$/g, "");
    return host === "localhost" || host === "::1" || /^127(\.\d{1,3}){3}$/.test(host);
  } catch {
    return false;
  }
}
