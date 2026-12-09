/**
 * Local browser collection: job status lines and failure reasons, kept as en/zh pairs and
 * merged into translateUi (i18n.ts). The runner stores codes; the API translates them per request.
 * Every `error.collect_failed.<reason>` matches a reason in browser-collect-events.ts.
 */
const MESSAGES = {
  'collect.starting': { en: 'Starting local browser…', zh: '正在启动本机浏览器…' },
  'collect.opening': { en: 'Opening browser ({total} items)…', zh: '正在打开浏览器（共 {total} 项）…' },
  'collect.preparing': {
    en: 'Browser ready. Preparing question 1 of {total}…',
    zh: '已打开浏览器，正在准备第 1 题（共 {total} 项）…',
  },
  'collect.asking': { en: 'Asking {engine} ({index}/{total})', zh: '正在 {engine} 提问（第 {index}/{total} 项）' },
  'collect.waitingAnswer': {
    en: 'Waiting for AI answer ({index}/{total})',
    zh: '正在等待 AI 生成回答（第 {index}/{total} 项）',
  },
  'collect.saving': {
    en: 'Answer captured. Analyzing and saving ({index}/{total})',
    zh: '已获取网页回答，正在分析并入库（第 {index}/{total} 项）',
  },
  'collect.cooldown': {
    en: 'Pacing cooldown {seconds}s ({done}/{total} done)…',
    zh: '防风控安全间隔倒计时 {seconds}s（已完成 {done}/{total}）…',
  },
  'collect.alreadyCollected': {
    en: 'All questions in this batch are already collected.',
    zh: '这些问题在当前批次均已采集完成，无需重复运行。',
  },
  'collect.needsHandoff': {
    en: 'Complete quick verification or sign-in in the open browser window, then click Resume.',
    zh: '请在打开的浏览器窗口完成一次页面验证或登录，完成后点击继续。',
  },
  'collect.needsHandoff.sign_in': {
    en: '{engine} needs you signed in. Sign in in the browser window that opened, then click Resume.',
    zh: '{engine} 需要先登录。请在打开的浏览器窗口登录，然后点击继续。',
  },
  'collect.needsHandoff.robot_check': {
    en: 'The site wants to confirm you are not a robot. Finish the check in the browser window, then click Resume.',
    zh: '网站要求确认你不是机器人。请在浏览器窗口完成验证，然后点击继续。',
  },
  'collect.needsHandoff.personalization': {
    en: '{engine} Temporary Chat is still set to Personalized. Switch it to Unpersonalized in the browser window, then click Resume.',
    zh: '{engine} 临时聊天仍处于「个性化」模式。请在打开的浏览器窗口将其切换为「不个性化」，然后点击继续。',
  },
  'collect.resumed': {
    en: 'Resumed browser collection. Continuing current question…',
    zh: '已恢复浏览器采集，正在继续当前问题…',
  },
  'collect.stopped': {
    en: 'Browser collection stopped. Captured answers were kept.',
    zh: '已停止浏览器采集。已保存的回答保留在项目记录中。',
  },
  'collect.completed': { en: 'Answers saved: {saved} of {total}.', zh: '已保存 {saved}/{total} 条回答。' },
  'collect.completedPartial': {
    en: 'Answers saved: {saved} of {total}. Skipped: {skipped}. Run again to fill them in.',
    zh: '已保存 {saved}/{total} 条回答，{skipped} 条没采到。再运行一次即可补采。',
  },
  'error.collect_already_running': {
    en: 'A local browser collection is already running or waiting for verification. Finish or stop it first.',
    zh: '当前已有本机浏览器采集正在运行或等待验证，请先完成或点击停止。',
  },
  'error.collect_script_missing': {
    en: 'Local browser collection script scripts/browser-collect.mjs was not found.',
    zh: '未找到本地浏览器采集脚本 scripts/browser-collect.mjs。',
  },
  'error.collect_spawn_failed': {
    en: 'Could not start the local browser collection process.',
    zh: '无法启动本机浏览器采集进程。',
  },
  'error.collect_failed': {
    en: 'Browser collection did not finish (exit code {exitCode}).',
    zh: '浏览器采集未完成（退出码 {exitCode}）。',
  },
  'error.collect_failed.handoff': {
    en: 'Collection ended while waiting for a sign-in or robot check. Start it again; saved answers are skipped.',
    zh: '采集在等待登录或人机验证时结束了。重新开始即可，已保存的回答会自动跳过。',
  },
  'error.collect_failed.answer_timeout': {
    en: 'The AI answer took too long to finish loading.',
    zh: 'AI 回答迟迟没有加载完，已停止等待。',
  },
  'error.collect_failed.no_answer': {
    en: 'No usable AI answer was found on the page.',
    zh: '页面上没有找到可用的 AI 回答。',
  },
  'error.collect_failed.model_not_configured': {
    en: 'Reading answers needs a model. Add your model API key in Settings, then start again.',
    zh: '读取回答需要用到模型。请先在设置里填好模型 API Key，再重新开始。',
  },
  'error.collect_failed.page_read_failed': {
    en: 'The model could not read the answer page. Check your model settings, then try again.',
    zh: '模型没能读出回答页面。请检查模型设置后再试。',
  },
  'error.collect_failed.save_failed': {
    en: 'The answer was captured but could not be saved.',
    zh: '回答已采到，但没能保存。',
  },
  'error.collect_failed.app_unreachable': {
    en: 'The collector could not reach OpenGEO. Make sure the app is still running, then start again.',
    zh: '采集程序连不上 OpenGEO。请确认应用仍在运行，再重新开始。',
  },
  'error.collect_failed.no_questions': {
    en: 'There are no confirmed questions to ask yet. Confirm your questions first.',
    zh: '还没有已确认、可以提问的问题。请先确认问题。',
  },
  'error.collect_failed.browser_not_found': {
    en: 'Chrome, Edge or Chromium was not found on this computer. Install Google Chrome, then start again.',
    zh: '这台电脑上没有找到 Chrome、Edge 或 Chromium。请先安装 Google Chrome，再重新开始。',
  },
  'error.collect_failed.browser_profile_in_use': {
    en: 'The OpenGEO browser window from an earlier run is still open. Close it, then start again.',
    zh: '上一轮打开的 OpenGEO 浏览器窗口还开着。请先关掉，再重新开始。',
  },
  'error.collect_failed.browser_launch_failed': {
    en: 'The browser could not start. Close any other OpenGEO browser windows and try again.',
    zh: '浏览器没能启动。请关掉其他 OpenGEO 浏览器窗口后再试。',
  },
  'error.collect_failed.browser_closed': {
    en: 'The browser window was closed, so collection stopped. Saved answers are kept.',
    zh: '浏览器窗口被关掉了，采集已停止。已保存的回答都还在。',
  },
  'error.collect_failed.unknown': {
    en: 'The browser run hit an unexpected problem.',
    zh: '浏览器采集遇到了意外问题。',
  },
} as const;

export type CollectMessageKey = keyof typeof MESSAGES;

function pickLanguage(lang: 'en' | 'zh'): Record<CollectMessageKey, string> {
  const out = {} as Record<CollectMessageKey, string>;
  for (const key of Object.keys(MESSAGES) as CollectMessageKey[]) out[key] = MESSAGES[key][lang];
  return out;
}

export const COLLECT_MESSAGES_ZH = pickLanguage('zh');
export const COLLECT_MESSAGES_EN = pickLanguage('en');
