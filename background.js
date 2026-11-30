"use strict";

const MENU_ASK_SELECTION = "deepseek-ask-selection";
const MENU_SUMMARIZE_PAGE = "deepseek-summarize-page";
const MAX_SELECTION_CHARS = 12000;
const MAX_PAGE_CHARS = 24000;
const MAX_PAGE_FRAMES = 8;
const MAX_FRAME_TEXT_CHARS = 6000;
const MIN_FRAME_TEXT_CHARS = 20;
const MAX_QUIZ_FRAMES = 24;
const MAX_QUIZ_QUESTIONS = 30;
const MAX_QUIZ_PAGE_TEXT = 12000;
const MAX_QUIZ_FRAME_TEXT = 6000;
const QUIZ_SCAN_RETRY_DELAYS = [700, 1500];
const PAGE_ACCESS_ERROR =
  "当前页面不允许扩展读取。请确认地址栏是普通 http/https 网页（edge://、扩展商店、PDF 阅读器等受保护页面不支持），刷新页面后重试；如果扩展刚更新，请关闭并重新打开侧边栏。";

function configureSidePanel() {
  if (!chrome.sidePanel || !chrome.sidePanel.setPanelBehavior) return;
  chrome.sidePanel
    .setPanelBehavior({ openPanelOnActionClick: true })
    .catch(() => {
      // The action still works on browsers that persist the setting themselves.
    });
}

function createContextMenus() {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create(
      {
        id: MENU_ASK_SELECTION,
        title: "用 DeepSeek 解释选中内容",
        contexts: ["selection"]
      },
      () => void chrome.runtime.lastError
    );
    chrome.contextMenus.create(
      {
        id: MENU_SUMMARIZE_PAGE,
        title: "用 DeepSeek 总结此页面",
        contexts: ["page", "frame"]
      },
      () => void chrome.runtime.lastError
    );
  });
}

function createId() {
  if (crypto.randomUUID) return crypto.randomUUID();
  return "ctx-" + Date.now() + "-" + Math.random().toString(36).slice(2, 10);
}

function getFriendlyScriptError(error) {
  const message = String((error && error.message) || error || "");
  if (/cannot access|missing host permission|not allowed/i.test(message)) {
    return PAGE_ACCESS_ERROR;
  }
  if (/no tab with id|frame was removed/i.test(message)) {
    return "页面已经发生变化，请重新打开网页后重试。";
  }
  return "读取页面内容失败，请刷新页面后重试。";
}

function collectPageContent() {
  const article = document.querySelector("article");
  const main = document.querySelector("main, [role='main']");
  // Read innerText once per candidate; it forces a layout and is not free.
  const articleText = article ? (article.innerText || "").trim() : "";
  const mainText = main ? (main.innerText || "").trim() : "";
  const root =
    article && articleText.length > 200
      ? article
      : main && mainText.length > 200
        ? main
        : document.body;
  const rootText =
    root === article
      ? articleText
      : root === main
        ? mainText
        : String((root && root.innerText) || "");
  const descriptionNode = document.querySelector('meta[name="description"]');
  const text = rootText
    .replace(/\u00a0/g, " ")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return {
    title: document.title || "",
    url: location.href,
    description: (descriptionNode && descriptionNode.content) || "",
    text
  };
}

function mergeFrameContents(frameResults) {
  const frames = (frameResults || [])
    .map((entry) => {
      const result = entry && entry.result;
      if (!result || typeof result.text !== "string") return null;
      return {
        frameId:
          entry && Number.isInteger(entry.frameId) ? entry.frameId : 0,
        title: result.title || "",
        url: result.url || "",
        description: result.description || "",
        text: result.text.trim()
      };
    })
    .filter((frame) => frame && frame.text.length >= MIN_FRAME_TEXT_CHARS)
    .sort((left, right) => {
      if (left.frameId === 0 && right.frameId !== 0) return -1;
      if (right.frameId === 0 && left.frameId !== 0) return 1;
      return left.frameId - right.frameId;
    });

  const blocks = [];
  const seen = new Set();
  let total = 0;
  let included = 0;
  let truncated = false;

  for (const frame of frames) {
    if (included >= MAX_PAGE_FRAMES) {
      truncated = true;
      break;
    }
    if (seen.has(frame.text)) continue;
    seen.add(frame.text);
    included += 1;

    let text = frame.text;
    const frameLimit =
      frame.frameId === 0 ? MAX_PAGE_CHARS : MAX_FRAME_TEXT_CHARS;
    if (text.length > frameLimit) {
      text = text.slice(0, frameLimit);
      truncated = true;
    }

    const label =
      frame.frameId === 0
        ? ""
        : "\n\n[嵌入框架] " +
          (frame.title ? frame.title + " — " : "") +
          (frame.url || "") +
          "\n";
    const block = label + text;
    if (total + block.length > MAX_PAGE_CHARS) {
      const room = MAX_PAGE_CHARS - total;
      if (room > 0) blocks.push(block.slice(0, room));
      truncated = true;
      break;
    }
    blocks.push(block);
    total += block.length;
  }

  const top = frames.find((frame) => frame.frameId === 0) || frames[0] || null;
  return {
    title: (top && top.title) || "",
    url: (top && top.url) || "",
    description: (top && top.description) || "",
    text: blocks.join("").trim(),
    truncated,
    frameCount: frames.length
  };
}

async function extractTabContent(tabId) {
  let results;
  try {
    results = await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      func: collectPageContent
    });
  } catch (_error) {
    // Protected or sandboxed frames can make allFrames fail; fall back to the
    // top frame so ordinary pages still work.
    results = await chrome.scripting.executeScript({
      target: { tabId },
      func: collectPageContent
    });
  }
  if (!results || !results.length) throw new Error("无法读取页面内容");
  return mergeFrameContents(results);
}

function buildPageContext(page, fallbackUrl) {
  const rawText = String((page && page.text) || "").trim();
  const text = rawText.slice(0, MAX_PAGE_CHARS);
  const frameCount = Math.max(1, Number(page && page.frameCount) || 1);
  return {
    id: createId(),
    kind: "page",
    title: (page && page.title) || "",
    url: (page && page.url) || fallbackUrl || "",
    description: (page && page.description) || "",
    text,
    truncated:
      Boolean(page && page.truncated) || rawText.length > MAX_PAGE_CHARS,
    frameCount,
    prompt: "请总结这个页面，并提炼关键信息。"
  };
}

async function captureActivePage() {
  const tabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  const tab = tabs && tabs[0];
  if (!tab || !tab.id) throw new Error("找不到当前网页");
  const page = await extractTabContent(tab.id);
  return buildPageContext(page, tab.url);
}

function getFriendlyQuizError(error) {
  const message = String((error && error.message) || error || "");
  if (
    /cannot access|missing host permission|not allowed|extensions gallery cannot be scripted/i.test(
      message
    )
  ) {
    return PAGE_ACCESS_ERROR;
  }
  if (/receiving end does not exist|could not establish connection/i.test(message)) {
    return "答题脚本没有连接到页面。请刷新练习页面，再关闭并重新打开侧边栏后重试。";
  }
  if (/no tab with id|frame was removed/i.test(message)) {
    return "页面已经关闭或切换，请重新打开练习页面。";
  }
  return message || "页面识别失败，请刷新后重试。";
}

function isQuizFrameUrl(url) {
  const value = String(url || "");
  if (!value) return true;
  if (/^https?:/i.test(value)) return true;
  return /^about:(blank|srcdoc)$/i.test(value);
}

async function listQuizFrames(tabId) {
  if (!chrome.webNavigation || !chrome.webNavigation.getAllFrames) return null;

  let frames;
  try {
    frames = await chrome.webNavigation.getAllFrames({ tabId });
  } catch (_error) {
    return null;
  }
  if (!Array.isArray(frames) || !frames.length) return null;

  const seen = new Set();
  const list = [];
  for (const frame of frames) {
    if (!frame || !Number.isInteger(frame.frameId)) continue;
    if (seen.has(frame.frameId)) continue;
    if (!isQuizFrameUrl(frame.url)) continue;
    seen.add(frame.frameId);
    list.push({ frameId: frame.frameId, url: frame.url || "" });
  }
  if (!list.length) return null;
  if (!list.some((frame) => frame.frameId === 0)) {
    list.unshift({ frameId: 0, url: "" });
  }
  list.sort(compareQuizFrames);
  return list.slice(0, MAX_QUIZ_FRAMES);
}

function compareQuizFrames(left, right) {
  if (left.frameId === 0 && right.frameId !== 0) return -1;
  if (right.frameId === 0 && left.frameId !== 0) return 1;
  return left.frameId - right.frameId;
}

async function injectPageAgent(tabId, frameId) {
  try {
    await chrome.scripting.executeScript({
      target: { tabId, frameIds: [frameId] },
      files: ["page-agent.js"]
    });
    return true;
  } catch (_error) {
    return false;
  }
}

// Used when webNavigation is unavailable (for example before the extension is
// reloaded after an update). The frame ids come from the injection results.
async function injectPageAgentAllFrames(tabId) {
  let results;
  try {
    results = await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      files: ["page-agent.js"]
    });
  } catch (_error) {
    return [];
  }
  const frameIds = [];
  const seen = new Set();
  for (const result of results || []) {
    const frameId = result && result.frameId;
    if (!Number.isInteger(frameId) || seen.has(frameId)) continue;
    seen.add(frameId);
    frameIds.push(frameId);
  }
  frameIds.sort((left, right) =>
    compareQuizFrames({ frameId: left }, { frameId: right })
  );
  return frameIds;
}

// `inject: false` skips eager script injection and relies on
// requestQuizScanFrame / sendFrameMessage to inject on demand. Polling scans
// use it so repeated polls do not re-inject the agent into every frame.
async function prepareQuizFrames(tabId, options) {
  const inject = !options || options.inject !== false;
  const navigationFrames = await listQuizFrames(tabId);

  if (!navigationFrames) {
    // Without webNavigation the frame ids can only come from injection.
    const frameIds = await injectPageAgentAllFrames(tabId);
    if (frameIds.length) {
      return frameIds.map((frameId) => ({ frameId, url: "" }));
    }
    if (await injectPageAgent(tabId, 0)) return [{ frameId: 0, url: "" }];
    return [];
  }

  if (!inject) return navigationFrames;

  const injected = [];
  await Promise.all(
    navigationFrames.map(async (frame) => {
      if (await injectPageAgent(tabId, frame.frameId)) injected.push(frame);
    })
  );
  injected.sort(compareQuizFrames);
  return injected;
}

// Send a message to one frame, injecting the agent first only when the frame
// has no live listener (for example after a navigation). The common case skips
// the injection entirely.
async function sendFrameMessage(tabId, frameId, message) {
  try {
    return await chrome.tabs.sendMessage(tabId, message, { frameId });
  } catch (error) {
    if (!(await injectPageAgent(tabId, frameId))) throw error;
    return chrome.tabs.sendMessage(tabId, message, { frameId });
  }
}

async function requestQuizScanFrame(tabId, frame, light) {
  const scanMessage = light
    ? { type: "deepseek:page-scan", light: true }
    : { type: "deepseek:page-scan" };
  const sendScan = () =>
    chrome.tabs.sendMessage(tabId, scanMessage, { frameId: frame.frameId });

  let firstError = null;
  try {
    const response = await sendScan();
    if (response && response.ok && response.data) {
      return { frame, data: response.data };
    }
    firstError = new Error((response && response.error) || "页面识别失败");
  } catch (error) {
    firstError = error;
  }

  // The frame may have navigated after the initial injection. Inject once more
  // and retry before giving up on this frame.
  if (await injectPageAgent(tabId, frame.frameId)) {
    try {
      const retry = await sendScan();
      if (retry && retry.ok && retry.data) {
        return { frame, data: retry.data };
      }
    } catch (_error) {
      // Keep the original error below.
    }
  }
  return { frame, error: firstError };
}

function quizFramePrefix(frameId) {
  return "f" + frameId + "_";
}

function mergeQuizScanResults(frameResults, tab) {
  const successes = (frameResults || [])
    .filter((entry) => entry && entry.frame && entry.data)
    .sort((left, right) => compareQuizFrames(left.frame, right.frame));
  const top = successes.find((entry) => entry.frame.frameId === 0) || null;

  const allQuestions = [];
  for (const entry of successes) {
    const { frame, data } = entry;
    const prefix = quizFramePrefix(frame.frameId);
    const list = Array.isArray(data.questions) ? data.questions : [];
    for (const question of list) {
      if (!question || !question.id) continue;
      allQuestions.push({
        id: prefix + question.id,
        type: question.type,
        text: String(question.text || ""),
        fieldLabel: String(question.fieldLabel || ""),
        source: String(question.source || "native"),
        frameId: frame.frameId,
        frameTitle: String(data.title || ""),
        frameUrl: String(data.url || frame.url || ""),
        options: Array.isArray(question.options)
          ? question.options
              .filter((option) => option && option.id)
              .map((option) => ({
                id: prefix + option.id,
                text: String(option.text || "")
              }))
          : []
      });
    }
  }

  const questionLimitReached =
    allQuestions.length > MAX_QUIZ_QUESTIONS ||
    successes.some((entry) => Boolean(entry.data.questionLimitReached));
  const questions = allQuestions
    .slice(0, MAX_QUIZ_QUESTIONS)
    .map((question, index) => ({ ...question, index: index + 1 }));

  const framesWithQuestions = new Set(
    questions.map((question) => question.frameId)
  );
  const tokenParts = [];
  for (const entry of successes) {
    if (!framesWithQuestions.has(entry.frame.frameId)) continue;
    const token = String(entry.data.scanToken || "");
    if (token) tokenParts.push(entry.frame.frameId + ":" + token);
  }

  const blocks = [];
  let total = 0;
  let textTruncated = false;
  for (const entry of successes) {
    const { frame, data } = entry;
    const frameLimit =
      frame.frameId === 0 ? MAX_QUIZ_PAGE_TEXT : MAX_QUIZ_FRAME_TEXT;
    let text = String(data.pageText || "").trim();
    if (!text) continue;
    if (text.length > frameLimit) {
      text = text.slice(0, frameLimit);
      textTruncated = true;
    }
    const label =
      frame.frameId === 0
        ? ""
        : "\n\n[嵌入框架] " +
          (data.title ? String(data.title) + " — " : "") +
          String(data.url || frame.url || "") +
          "\n";
    const block = label + text;
    if (total + block.length > MAX_QUIZ_PAGE_TEXT) {
      const room = MAX_QUIZ_PAGE_TEXT - total;
      if (room > 0) blocks.push(block.slice(0, room));
      textTruncated = true;
      break;
    }
    blocks.push(block);
    total += block.length;
  }

  return {
    title: String((top && top.data.title) || (tab && tab.title) || ""),
    url: String((top && top.data.url) || (tab && tab.url) || ""),
    questions,
    pageText: blocks.join("").trim(),
    truncated:
      textTruncated || successes.some((entry) => Boolean(entry.data.truncated)),
    questionLimitReached,
    relaxed: successes.some(
      (entry) =>
        Boolean(entry.data.relaxed) &&
        Array.isArray(entry.data.questions) &&
        entry.data.questions.length > 0
    ),
    scanToken: tokenParts.join("|"),
    frameCount: successes.length,
    skippedFrameCount: (frameResults || []).filter(
      (entry) => entry && entry.error
    ).length,
    iframeQuestionCount: questions.filter(
      (question) => question.frameId !== 0
    ).length
  };
}

function parseQuizQuestionId(value) {
  const match = /^f(\d+)_([\s\S]+)$/.exec(String(value || ""));
  if (!match) return null;
  return { frameId: Number(match[1]), localId: match[2] };
}

function parseQuizScanToken(value) {
  const tokens = new Map();
  for (const part of String(value || "").split("|")) {
    const separator = part.indexOf(":");
    if (separator <= 0) continue;
    const frameId = Number(part.slice(0, separator));
    const token = part.slice(separator + 1);
    if (!Number.isInteger(frameId) || !token) continue;
    tokens.set(frameId, token);
  }
  return tokens;
}

function getFrameFillError(error) {
  const message = String((error && error.message) || error || "");
  if (/receiving end does not exist|could not establish connection|message port closed/i.test(message)) {
    return "页面或嵌入框架已刷新，请重新识别题目后再填入。";
  }
  if (/no tab with id|frame was removed/i.test(message)) {
    return "页面已经关闭或切换，请重新打开练习页面。";
  }
  return getFriendlyQuizError(error);
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function scanQuizFramesOnce(tab, options) {
  const light = Boolean(options && options.light);
  const frames = await prepareQuizFrames(tab.id, { inject: !light });
  if (!frames.length) {
    return { frames: [], data: null, error: new Error("页面识别失败") };
  }

  const frameResults = await Promise.all(
    frames.map((frame) => requestQuizScanFrame(tab.id, frame, light))
  );
  const scanned = frameResults.filter((entry) => entry && entry.data);
  if (!scanned.length) {
    const failure = frameResults.find((entry) => entry && entry.error);
    return {
      frames,
      data: null,
      error: failure && failure.error ? failure.error : new Error("页面识别失败")
    };
  }

  return {
    frames,
    data: mergeQuizScanResults(frameResults, tab),
    error: null
  };
}

async function scanActiveQuiz(tabIdOverride, options) {
  const light = Boolean(options && options.light);
  let tab = null;
  const overrideId = Number(tabIdOverride);
  if (Number.isInteger(overrideId) && overrideId > 0) {
    try {
      tab = await chrome.tabs.get(overrideId);
    } catch (_error) {
      tab = null;
    }
    if (!tab) throw new Error("页面已经关闭或切换，请重新打开练习页面");
  } else {
    const tabs = await chrome.tabs.query({
      active: true,
      lastFocusedWindow: true
    });
    tab = tabs && tabs[0];
  }
  if (!tab || !tab.id) throw new Error("找不到当前网页");
  if (
    tab.url &&
    /^(edge|chrome|about|chrome-extension|edge-extension|devtools|view-source):/i.test(
      tab.url
    )
  ) {
    throw new Error(
      "当前页面是浏览器内部页面，扩展无法读取。请打开普通的 http/https 练习网页后重试。"
    );
  }

  let result = await scanQuizFramesOnce(tab, { light });

  if (!result.frames.length) {
    throw new Error(PAGE_ACCESS_ERROR);
  }

  // Questions are often rendered asynchronously or inside an iframe that is
  // still loading. Retry before surfacing the empty state, re-enumerating the
  // frame tree each time so newly created iframes are included. The light
  // polling scans skip these delays because the caller polls again itself.
  if (!light && (!result.data || !result.data.questions.length)) {
    for (const wait of QUIZ_SCAN_RETRY_DELAYS) {
      await delay(wait);
      const retry = await scanQuizFramesOnce(tab, { light: false });
      if (retry.frames.length) result = retry;
      if (retry.data && retry.data.questions.length) break;
    }
  }

  if (!result.data) {
    throw new Error(
      getFriendlyQuizError(result.error || new Error("页面识别失败"))
    );
  }

  return {
    ok: true,
    tabId: tab.id,
    data: result.data
  };
}

async function fillQuizAnswers(message) {
  const tabId = Number(message.tabId);
  if (!Number.isInteger(tabId) || tabId <= 0) {
    throw new Error("页面标签页信息无效，请重新识别题目");
  }
  if (!Array.isArray(message.answers) || !message.answers.length) {
    throw new Error("没有可填入的答案");
  }
  if (!message.scanToken) {
    throw new Error("识别会话已失效，请重新识别题目");
  }

  const tokensByFrame = parseQuizScanToken(message.scanToken);
  const groups = new Map();
  const results = [];

  for (const answer of message.answers) {
    const questionId = String(
      (answer && answer.questionId) || ""
    );
    const parsed = parseQuizQuestionId(questionId);
    if (!parsed) {
      results.push({
        questionId,
        ok: false,
        error: "题目不属于可识别的页面框架，请重新识别"
      });
      continue;
    }
    const token = tokensByFrame.get(parsed.frameId);
    if (!token) {
      results.push({
        questionId,
        ok: false,
        error: "识别会话已失效，请重新识别题目"
      });
      continue;
    }

    const prefix = quizFramePrefix(parsed.frameId);
    let group = groups.get(parsed.frameId);
    if (!group) {
      group = { frameId: parsed.frameId, token, answers: [] };
      groups.set(parsed.frameId, group);
    }
    group.answers.push({
      questionId: parsed.localId,
      optionIds: (Array.isArray(answer.optionIds) ? answer.optionIds : []).map(
        (optionId) => {
          const value = String(optionId);
          return value.startsWith(prefix)
            ? value.slice(prefix.length)
            : value;
        }
      ),
      text: answer.text
    });
  }

  for (const group of groups.values()) {
    const prefix = quizFramePrefix(group.frameId);
    let response = null;
    let failure = "";

    try {
      response = await chrome.tabs.sendMessage(
        tabId,
        {
          type: "deepseek:page-fill",
          answers: group.answers,
          scanToken: group.token
        },
        { frameId: group.frameId }
      );
    } catch (error) {
      failure = getFrameFillError(error);
    }

    if (failure || !response || !response.ok) {
      const errorText =
        failure || (response && response.error) || "答案填入失败";
      for (const answer of group.answers) {
        results.push({
          questionId: prefix + answer.questionId,
          ok: false,
          error: errorText
        });
      }
      continue;
    }

    const frameResults = Array.isArray(response.data && response.data.results)
      ? response.data.results
      : [];
    if (response.data && response.data.ok === false) {
      const errorText = String(response.data.error || "答案填入失败");
      for (const answer of group.answers) {
        results.push({
          questionId: prefix + answer.questionId,
          ok: false,
          error: errorText
        });
      }
      continue;
    }
    const byId = new Map();
    for (const item of frameResults) {
      if (item && item.questionId) byId.set(String(item.questionId), item);
    }
    for (const answer of group.answers) {
      const item = byId.get(answer.questionId);
      results.push({
        questionId: prefix + answer.questionId,
        ok: Boolean(item && item.ok),
        error: item ? String(item.error || "") : "答案没有写入页面，请重新识别"
      });
    }
  }

  return {
    ok: true,
    filledCount: results.filter((result) => result.ok).length,
    total: message.answers.length,
    results
  };
}

async function advanceQuizNext(message) {
  const tabId = Number(message.tabId);
  if (!Number.isInteger(tabId) || tabId <= 0) {
    throw new Error("页面标签页信息无效，请重新识别题目");
  }

  const frames = await prepareQuizFrames(tabId, { inject: false });
  if (!frames.length) {
    throw new Error("当前页面不允许扩展读取。请刷新练习页面后重试。");
  }

  const questionFrames = new Set(
    parseQuizScanToken(message.scanToken).keys()
  );
  let findings = [];
  for (let attempt = 0; attempt < 2; attempt += 1) {
    findings = [];
    await Promise.all(
      frames.map(async (frame) => {
        try {
          const response = await sendFrameMessage(tabId, frame.frameId, {
            type: "deepseek:page-next",
            dryRun: true
          });
          if (
            response &&
            response.ok &&
            response.data &&
            response.data.found
          ) {
            findings.push({
              frame,
              label: String(response.data.label || ""),
              score: Number(response.data.score) || 0
            });
          }
        } catch (_error) {
          // A frame without a working agent cannot host the next button.
        }
      })
    );
    if (findings.length) break;
    // Some pages enable/reveal the next button only after the fill events have
    // propagated. Give them one short retry before reporting "not found".
    if (attempt === 0) await delay(350);
  }

  if (!findings.length) {
    return { ok: true, clicked: false, label: "", frameId: null };
  }

  findings.sort((left, right) => {
    if (right.score !== left.score) return right.score - left.score;
    const leftPreferred = questionFrames.has(left.frame.frameId) ? 1 : 0;
    const rightPreferred = questionFrames.has(right.frame.frameId) ? 1 : 0;
    if (rightPreferred !== leftPreferred) return rightPreferred - leftPreferred;
    return compareQuizFrames(left.frame, right.frame);
  });

  const chosen = findings[0];
  let response;
  try {
    response = await sendFrameMessage(tabId, chosen.frame.frameId, {
      type: "deepseek:page-next",
      dryRun: false
    });
  } catch (error) {
    throw new Error(getFriendlyQuizError(error));
  }

  if (!response || !response.ok || !response.data || !response.data.clicked) {
    return {
      ok: true,
      clicked: false,
      label: chosen.label,
      frameId: chosen.frame.frameId
    };
  }
  return {
    ok: true,
    clicked: true,
    label: String(response.data.label || chosen.label),
    frameId: chosen.frame.frameId
  };
}

function openPanel(windowId) {
  if (!chrome.sidePanel || !chrome.sidePanel.open) return Promise.resolve(false);
  try {
    return chrome.sidePanel.open({ windowId }).then(
      () => true,
      () => false
    );
  } catch (_error) {
    return Promise.resolve(false);
  }
}

async function publishContext(context, windowId, panelOpenPromise) {
  await chrome.storage.session.set({ pendingContext: context });

  try {
    await chrome.runtime.sendMessage({ type: "deepseek:context-ready", context });
  } catch (_error) {
    // No receiver means the side panel is still loading; it reads session storage.
  }

  const panelOpened = panelOpenPromise
    ? await panelOpenPromise
    : await openPanel(windowId);

  if (!panelOpened && !chrome.sidePanel) {
    await chrome.tabs.create({
      url: chrome.runtime.getURL("sidepanel.html") + "?standalone=1"
    });
  }
}

async function handleSelectionMenu(info, tab, panelOpenPromise) {
  const original = String(info.selectionText || "").trim();
  if (!original) return;
  const text = original.slice(0, MAX_SELECTION_CHARS);
  await publishContext(
    {
      id: createId(),
      kind: "selection",
      title: tab.title || "",
      url: info.pageUrl || tab.url || "",
      text,
      truncated: original.length > MAX_SELECTION_CHARS,
      prompt: "请解释这段内容，并说明它的关键点。"
    },
    tab.windowId,
    panelOpenPromise
  );
}

async function handlePageMenu(tab, panelOpenPromise) {
  if (!tab.id) return;

  let context;
  try {
    const page = await extractTabContent(tab.id);
    context = buildPageContext(page, tab.url);
  } catch (error) {
    context = {
      id: createId(),
      kind: "page",
      title: tab.title || "",
      url: tab.url || "",
      text: "",
      truncated: false,
      error: getFriendlyScriptError(error),
      prompt: "请总结这个页面，并提炼关键信息。"
    };
  }

  await publishContext(context, tab.windowId, panelOpenPromise);
}

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (!tab) return;

  // sidePanel.open() must run while the click still counts as a user gesture.
  // Start opening it before any async page extraction.
  const panelOpenPromise = openPanel(tab.windowId);

  if (info.menuItemId === MENU_ASK_SELECTION) {
    handleSelectionMenu(info, tab, panelOpenPromise).catch((error) =>
      console.error(error)
    );
  } else if (info.menuItemId === MENU_SUMMARIZE_PAGE) {
    handlePageMenu(tab, panelOpenPromise).catch((error) => console.error(error));
  }
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || typeof message.type !== "string") return false;

  if (message.type === "deepseek:capture-active-page") {
    captureActivePage()
      .then((context) => sendResponse({ ok: true, context }))
      .catch((error) => {
        sendResponse({ ok: false, error: getFriendlyScriptError(error) });
      });
    return true;
  }

  if (message.type === "deepseek:scan-active-quiz") {
    scanActiveQuiz(message.tabId, { light: Boolean(message.light) })
      .then((result) => sendResponse(result))
      .catch((error) => {
        sendResponse({ ok: false, error: getFriendlyQuizError(error) });
      });
    return true;
  }

  if (message.type === "deepseek:advance-quiz") {
    advanceQuizNext(message)
      .then((result) => sendResponse(result))
      .catch((error) => {
        sendResponse({ ok: false, error: getFriendlyQuizError(error) });
      });
    return true;
  }

  if (message.type === "deepseek:fill-quiz-answers") {
    fillQuizAnswers(message)
      .then((result) => sendResponse(result))
      .catch((error) => {
        sendResponse({ ok: false, error: getFriendlyQuizError(error) });
      });
    return true;
  }

  return false;
});

chrome.runtime.onInstalled.addListener(() => {
  configureSidePanel();
  createContextMenus();
});

chrome.runtime.onStartup.addListener(() => {
  configureSidePanel();
});

configureSidePanel();
