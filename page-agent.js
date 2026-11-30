(function initDeepSeekPageAgent() {
  "use strict";

  if (globalThis.__deepSeekPageAgentLoaded) return;
  globalThis.__deepSeekPageAgentLoaded = true;

  const QUESTION_ATTR = "data-deepseek-question";
  const OPTION_ATTR = "data-deepseek-option";
  const MAX_QUESTIONS = 30;
  const MAX_OPTIONS = 20;
  const MAX_PAGE_TEXT = 12000;
  const QUESTION_HINT_RE =
    /question|quiz|problem|exercise|practice|homework|exam|subject|stem|timu|choice-group|answer-item/i;
  const QUESTION_WORD_RE =
    /[?？]|请(选择|填写|回答|判断|简述|说明|计算)|下列|以下|哪个|哪些|哪项|什么|为什么|如何|是否|正确|错误|单选|多选|填空|简答|问答|答案|第\s*[0-9一二三四五六七八九十]+\s*题|which|what|choose|select|correct answer|true or false/i;
  const EXCLUDED_FIELD_RE =
    /(姓名|名字|邮箱|邮件|手机|电话|地址|密码|验证码|用户名|账号|账户|身份证|出生|公司|学校|班级|年级|学号|搜索|search|email|phone|address|password|username|captcha|newsletter)/i;
  const EXCLUDED_CONTEXTS = "nav, header, footer, [role='search'], [role='banner'], [role='contentinfo']";
  const QUESTION_TITLE_SELECTORS = [
    "[data-question-title]",
    "legend",
    "[class*='question-title' i]",
    "[class*='questionTitle' i]",
    "[class*='question-stem' i]",
    "[class*='questionText' i]",
    "[class*='question-text' i]",
    "[class*='questionContent' i]",
    "[class*='question-content' i]",
    "[class*='stem' i]",
    "[class*='subject-title' i]",
    "[class*='subject' i]",
    "[class*='title' i]",
    "h1",
    "h2",
    "h3",
    "h4",
    "h5",
    "h6",
    "p"
  ];
  const CHOICE_ROLE_SELECTOR =
    "[role='radio'], [role='checkbox'], [role='option'], [role='menuitemradio'], [role='menuitemcheckbox']";
  const CUSTOM_OPTION_SELECTOR = [
    CHOICE_ROLE_SELECTOR,
    "[class*='option' i]",
    "[class*='choice' i]",
    "[class*='answer' i]"
  ].join(",");
  const CUSTOM_OPTION_CLASS_RE =
    /(?:^|[-_\s])(option|choice|answer|radio|checkbox)(?:[-_\s]|$)/i;
  const CUSTOM_OPTION_CONTAINER_RE =
    /(?:^|[-_\s])(options?|choices?|answers?|list|group|wrapper|wrap|container|box|area|sheet|card|title|text|label|content|body|menu|nav|tab|tabs|pager|pagination|toolbar)(?:[-_\s]|$)/i;
  const MAX_CUSTOM_CANDIDATES = 300;
  const MAX_CUSTOM_GROUPS = 30;
  const MAX_SHADOW_ROOTS = 30;
  const NEXT_BUTTON_SUBMIT_RE =
    /交卷|提交|确认提交|完成考试|结束考试|保存并提交|submit|finish exam/i;

  const quizState = {
    questions: [],
    byId: new Map(),
    scanToken: ""
  };

  // A scan reads visibility and text from the same nodes many times. Cache both
  // for the duration of one scan; the page is static while scanPage() runs.
  let scanCache = null;
  let scanRoots = null;

  function beginScanCaches() {
    scanCache = {
      visible: new WeakMap(),
      text: new WeakMap(),
      innerText: new WeakMap(),
      surface: new WeakMap()
    };
    scanRoots = null;
  }

  function endScanCaches() {
    scanCache = null;
    scanRoots = null;
  }

  function getScanRoots() {
    if (scanRoots) return scanRoots;
    const roots = [document];
    const walk = (root) => {
      if (roots.length >= MAX_SHADOW_ROOTS) return;
      let elements;
      try {
        elements = root.querySelectorAll("*");
      } catch (_error) {
        return;
      }
      for (const element of elements) {
        if (roots.length >= MAX_SHADOW_ROOTS) break;
        if (element.shadowRoot) {
          roots.push(element.shadowRoot);
          walk(element.shadowRoot);
        }
      }
    };
    walk(document);
    scanRoots = roots;
    return roots;
  }

  function queryAllDeep(selector) {
    const results = [];
    for (const root of getScanRoots()) {
      try {
        results.push(...root.querySelectorAll(selector));
      } catch (_error) {
        // Ignore roots that reject the selector.
      }
    }
    return results;
  }

  function getElementByIdDeep(id) {
    for (const root of getScanRoots()) {
      if (typeof root.getElementById !== "function") continue;
      const element = root.getElementById(id);
      if (element) return element;
    }
    return document.getElementById(id);
  }

  function getRawInnerText(element) {
    if (!element) return "";
    if (scanCache) {
      const cached = scanCache.innerText.get(element);
      if (cached !== undefined) return cached;
      const text = String(element.innerText || "");
      scanCache.innerText.set(element, text);
      return text;
    }
    return String(element.innerText || "");
  }

  function cleanText(value, maxLength = 600) {
    const text = String(value == null ? "" : value)
      .replace(/\u00a0/g, " ")
      .replace(/[ \t]+/g, " ")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
    return text.slice(0, maxLength).trim();
  }

  function cleanOneLine(value, maxLength = 300) {
    return cleanText(value, maxLength).replace(/\s+/g, " ").trim();
  }

  function elementClassAndId(element) {
    const className =
      typeof element.className === "string" ? element.className : "";
    return ((element.id || "") + " " + className).trim();
  }

  function hasQuestionHint(element) {
    if (!element) return false;
    if (QUESTION_HINT_RE.test(elementClassAndId(element))) return true;
    return element.matches(
      "fieldset, [role='radiogroup'], [role='group'], [data-question], [data-question-id]"
    );
  }

  // A bare ARIA group can also be a theme/segmented-control widget. For custom
  // option groups require a real quiz hint or question-like text, unless the
  // relaxed pass is running.
  function hasCustomQuestionHint(element) {
    if (!element || !(element instanceof Element)) return false;
    if (QUESTION_HINT_RE.test(elementClassAndId(element))) return true;
    return element.matches("fieldset, [data-question], [data-question-id]");
  }

  function computeVisibility(element) {
    const style = getComputedStyle(element);
    if (style.display === "none" || style.visibility === "hidden") return false;
    if (Number(style.opacity) === 0) return false;
    const rect = element.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function isVisible(element) {
    if (!element || !(element instanceof Element)) return false;
    if (scanCache) {
      const cached = scanCache.visible.get(element);
      if (cached !== undefined) return cached;
    }
    const visible = computeVisibility(element);
    if (scanCache) scanCache.visible.set(element, visible);
    return visible;
  }

  function isInsideExcludedContext(element) {
    return Boolean(element.closest(EXCLUDED_CONTEXTS));
  }

  function getText(element, maxLength = 300) {
    if (!element) return "";
    if (scanCache) {
      const cached = scanCache.text.get(element);
      if (cached !== undefined) return cached.slice(0, maxLength).trim();
      const cleaned = cleanOneLine(
        element.innerText || element.textContent || "",
        100000
      );
      scanCache.text.set(element, cleaned);
      return cleaned.slice(0, maxLength).trim();
    }
    return cleanOneLine(element.innerText || element.textContent || "", maxLength);
  }

  function getLabelFor(control) {
    const pieces = [];

    if (control.labels && control.labels.length) {
      for (const label of control.labels) {
        const text = getText(label, 300);
        if (text) pieces.push(text);
      }
    }

    const labelledBy = control.getAttribute("aria-labelledby");
    if (labelledBy) {
      for (const id of labelledBy.split(/\s+/)) {
        const node = getElementByIdDeep(id);
        const text = getText(node, 300);
        if (text) pieces.push(text);
      }
    }

    const ariaLabel = control.getAttribute("aria-label");
    if (ariaLabel) pieces.push(cleanOneLine(ariaLabel, 300));

    if (!pieces.length) {
      const parentLabel = control.closest("label");
      if (parentLabel) pieces.push(getText(parentLabel, 300));
    }

    if (!pieces.length) {
      let sibling = control.nextElementSibling;
      for (let index = 0; sibling && index < 2; index += 1) {
        const text = getText(sibling, 300);
        if (text) {
          pieces.push(text);
          break;
        }
        sibling = sibling.nextElementSibling;
      }
    }

    return Array.from(new Set(pieces.filter(Boolean))).join(" ").trim();
  }

  function getFieldLabel(control) {
    const label = getLabelFor(control);
    if (label) return label;
    const placeholder =
      control.getAttribute("placeholder") ||
      control.getAttribute("data-placeholder") ||
      control.getAttribute("aria-placeholder");
    if (placeholder) return cleanOneLine(placeholder, 200);
    return "";
  }

  function isClickableOptionSurface(element) {
    if (!(element instanceof HTMLElement)) return false;
    if (
      element.matches("label, li, button, a, [role='radio'], [role='checkbox']")
    ) {
      return true;
    }
    const className =
      typeof element.className === "string" ? element.className : "";
    if (
      CUSTOM_OPTION_CLASS_RE.test(className) &&
      !CUSTOM_OPTION_CONTAINER_RE.test(className)
    ) {
      return true;
    }
    try {
      return getComputedStyle(element).cursor === "pointer";
    } catch (_error) {
      return false;
    }
  }

  // Some pages hide the native radio/checkbox and draw a custom option instead.
  // In that case the visible wrapper is the element the user actually clicks.
  // The lookup walks ancestors and is requested repeatedly per control, so cache
  // it for the duration of one scan.
  function findOptionSurface(control) {
    if (!control) return null;
    if (scanCache && scanCache.surface.has(control)) {
      return scanCache.surface.get(control);
    }
    const surface = computeOptionSurface(control);
    if (scanCache) scanCache.surface.set(control, surface);
    return surface;
  }

  function computeOptionSurface(control) {
    if (isVisible(control)) return null;

    if (control.labels && control.labels.length) {
      for (const label of control.labels) {
        if (isVisible(label)) return label;
      }
    }

    let node = control.parentElement;
    for (let depth = 0; node && depth < 4; depth += 1) {
      if (node === document.body || node === document.documentElement) break;
      if (isVisible(node) && isClickableOptionSurface(node)) {
        const text = getText(node, 200);
        if (text && text.length <= 200) {
          const nestedControls = node.querySelectorAll(
            "input[type='radio'], input[type='checkbox']"
          ).length;
          if (nestedControls <= 1) return node;
        }
      }
      node = node.parentElement;
    }
    return null;
  }

  function getOptionLabel(control, fallbackIndex) {
    let label = getLabelFor(control);
    if (!label) {
      const surface = findOptionSurface(control);
      if (surface) label = getText(surface, 160);
    }
    if (!label) {
      const aria = control.getAttribute("aria-label");
      if (aria) label = cleanOneLine(aria, 160);
    }
    if (!label) {
      const value = control.getAttribute("value");
      if (value && value.length <= 100) label = value;
    }
    if (!label) label = "选项 " + (fallbackIndex + 1);
    return label.slice(0, 160);
  }

  function isUsableOptionControl(control) {
    if (!(control instanceof HTMLInputElement)) return false;
    if (control.type !== "radio" && control.type !== "checkbox") return false;
    if (control.disabled || control.readOnly) return false;
    if (control.getAttribute("aria-disabled") === "true") return false;
    if (!isVisible(control) && !findOptionSurface(control)) return false;
    return true;
  }

  function isExcludedField(control) {
    const descriptor = [
      control.getAttribute("name"),
      control.id,
      control.getAttribute("placeholder"),
      control.getAttribute("autocomplete"),
      getFieldLabel(control)
    ]
      .filter(Boolean)
      .join(" ");
    return EXCLUDED_FIELD_RE.test(descriptor);
  }

  function isUsableTextField(control) {
    if (!(control instanceof HTMLInputElement || control instanceof HTMLTextAreaElement)) {
      return false;
    }
    if (control.disabled || control.readOnly) return false;
    if (control.getAttribute("aria-disabled") === "true") return false;

    if (control instanceof HTMLInputElement) {
      const type = (control.getAttribute("type") || "text").toLowerCase();
      if (type !== "text" && type !== "number") return false;
    }

    if (!isVisible(control)) return false;
    if (isInsideExcludedContext(control)) return false;
    if (isExcludedField(control)) return false;
    return true;
  }

  function isUsableSelect(control) {
    if (!(control instanceof HTMLSelectElement)) return false;
    if (control.disabled) return false;
    if (control.getAttribute("aria-disabled") === "true") return false;
    if (!isVisible(control)) return false;
    if (isInsideExcludedContext(control)) return false;
    if (isExcludedField(control)) return false;
    return control.options.length >= 2;
  }

  function isClickableCustomOption(element) {
    if (element.matches(CHOICE_ROLE_SELECTOR)) {
      return true;
    }
    if (
      element.hasAttribute("onclick") ||
      element.hasAttribute("tabindex") ||
      element.tagName === "BUTTON" ||
      element.tagName === "A" ||
      element.tagName === "LI" ||
      element.tagName === "LABEL"
    ) {
      return true;
    }
    if (element.closest("button, a, label")) return true;
    try {
      return getComputedStyle(element).cursor === "pointer";
    } catch (_error) {
      return false;
    }
  }

  function collectCustomOptionCandidates() {
    let nodes;
    try {
      nodes = Array.from(queryAllDeep(CUSTOM_OPTION_SELECTOR));
    } catch (_error) {
      return [];
    }
    if (nodes.length > MAX_CUSTOM_CANDIDATES * 4) {
      nodes = nodes.slice(0, MAX_CUSTOM_CANDIDATES * 4);
    }

    const candidates = [];
    const seen = new Set();
    for (const element of nodes) {
      if (!(element instanceof HTMLElement) || seen.has(element)) continue;
      seen.add(element);
      if (!isVisible(element)) continue;
      if (isInsideExcludedContext(element)) continue;
      if (
        element.closest(
          "input, textarea, select, [role='search'], [role='menu'], [role='menubar'], [role='tablist'], [role='toolbar']"
        )
      ) {
        continue;
      }

      const roleMatches = element.matches(CHOICE_ROLE_SELECTOR);
      const nativeLabel = element.closest("label");
      if (
        nativeLabel &&
        nativeLabel.querySelector(
          "input[type='radio'], input[type='checkbox']"
        )
      ) {
        continue;
      }
      const className =
        typeof element.className === "string" ? element.className : "";
      const classMatches =
        CUSTOM_OPTION_CLASS_RE.test(className) &&
        !CUSTOM_OPTION_CONTAINER_RE.test(className);
      if (!roleMatches && !classMatches) continue;

      if (
        element.querySelector(
          "input[type='radio'], input[type='checkbox'], select, textarea"
        )
      ) {
        continue;
      }
      if (!getText(element, 240)) continue;
      if (!roleMatches && !isClickableCustomOption(element)) continue;
      candidates.push(element);
      if (candidates.length >= MAX_CUSTOM_CANDIDATES) break;
    }

    // Drop candidates that wrap another candidate and keep the innermost nodes.
    // Marking ancestors of each candidate is O(n · depth) instead of the
    // previous pairwise O(n²) contains() checks on large pages.
    const candidateSet = new Set(candidates);
    if (candidateSet.size < 2) return candidates;
    const wrappers = new Set();
    for (const candidate of candidateSet) {
      for (let node = candidate.parentElement; node; node = node.parentElement) {
        if (candidateSet.has(node)) wrappers.add(node);
      }
    }
    return candidates.filter((element) => !wrappers.has(element));
  }

  function findCustomQuestionContainer(nodes, fallback) {
    const base =
      fallback ||
      commonAncestor(nodes) ||
      (nodes[0] && nodes[0].parentElement) ||
      null;
    if (!base) return null;

    let best = base;
    let bestScore = scoreQuestionContainer(base);
    let node = base.parentElement;
    for (let depth = 0; node && depth < 5; depth += 1) {
      if (node === document.body || node === document.documentElement) break;
      if (node.matches("form")) break;
      const related = nodes.filter((item) => node.contains(item)).length;
      if (related > nodes.length + 2) break;
      const score = scoreQuestionContainer(node);
      if (score > bestScore) {
        best = node;
        bestScore = score;
      }
      node = node.parentElement;
    }

    if (bestScore === 0 && base.parentElement) {
      const parent = base.parentElement;
      if (parent !== document.body && !parent.matches("form")) {
        const related = nodes.filter((item) => parent.contains(item)).length;
        if (related <= nodes.length + 2) return parent;
      }
    }
    return best;
  }

  function splitCustomOptionGroups(group) {
    if (group.length < 4) return [group];
    const byContainer = new Map();
    for (const element of group) {
      const container =
        findCustomQuestionContainer([element], element.parentElement) ||
        element.parentElement;
      if (!container) continue;
      if (!byContainer.has(container)) byContainer.set(container, []);
      byContainer.get(container).push(element);
    }
    if (byContainer.size < 2) return [group];
    const multi = Array.from(byContainer.values()).filter(
      (items) => items.length >= 2
    );
    if (multi.length < 2) return [group];
    return multi;
  }

  function getAriaQuestionText(container) {
    let node = container;
    for (let depth = 0; node && node instanceof Element && depth < 3; depth += 1) {
      const label = cleanOneLine(node.getAttribute("aria-label"), 700);
      if (label) return label;
      const labelledBy = node.getAttribute("aria-labelledby");
      if (labelledBy) {
        const texts = [];
        for (const id of labelledBy.split(/\s+/)) {
          if (!id) continue;
          const root = node.getRootNode && node.getRootNode();
          const target =
            (root &&
              typeof root.getElementById === "function" &&
              root.getElementById(id)) ||
            getElementByIdDeep(id);
          const text = getText(target, 300);
          if (text) texts.push(text);
        }
        if (texts.length) return cleanOneLine(texts.join(" "), 700);
      }
      node = node.parentElement;
    }
    return "";
  }

  function inferCustomChoiceType(group, prompt) {
    if (
      group.some((element) =>
        element.matches("[role='checkbox'], [role='menuitemcheckbox']")
      )
    ) {
      return "multiple";
    }
    if (
      group.some((element) => element.closest("[aria-multiselectable='true']"))
    ) {
      return "multiple";
    }
    if (
      group.some((element) =>
        element.matches("[role='radio'], [role='menuitemradio']")
      )
    ) {
      return "single";
    }
    const descriptor = group.map(elementClassAndId).join(" ");
    if (/checkbox|multi|multiple/i.test(descriptor)) return "multiple";
    if (/radio|single/i.test(descriptor)) return "single";
    if (/多选|可多选|选出所有|选择所有|哪些|select all|choose all|multiple/i.test(prompt)) {
      return "multiple";
    }
    return "single";
  }

  function buildCustomOptionQuestion(controls, groupingContainer, relaxed) {
    if (controls.length < 2) return null;
    const limited = controls.slice(0, MAX_OPTIONS);
    const container =
      findCustomQuestionContainer(limited, groupingContainer) ||
      groupingContainer;
    if (!container) return null;

    const options = limited.map((element, index) => ({
      control: element,
      text: getText(element, 200) || "选项 " + (index + 1),
      kind: "custom"
    }));
    const optionLabels = options.map((option) => option.text);
    const hasHint = hasCustomQuestionHint(container);
    const ariaPrompt = getAriaQuestionText(container);
    let prompt = extractQuestionText(container, limited, optionLabels);
    prompt = cleanOneLine(prompt, 700);
    if (
      ariaPrompt &&
      (!prompt ||
        optionLabels.includes(prompt) ||
        (!hasHint && !textLooksLikeQuestion(prompt)))
    ) {
      prompt = ariaPrompt;
    }
    if (!prompt || optionLabels.includes(prompt)) return null;

    const looksLikeQuestion = textLooksLikeQuestion(prompt);
    if (!relaxed && !hasHint && !looksLikeQuestion) return null;

    return {
      type: inferCustomChoiceType(limited, prompt),
      text: prompt,
      controls: limited,
      options,
      container,
      firstControl: limited[0],
      custom: true
    };
  }

  function collectCustomOptionQuestions(relaxed) {
    const candidates = collectCustomOptionCandidates();
    if (candidates.length < 2) return [];

    const byContainer = new Map();
    for (const candidate of candidates) {
      let container = candidate.parentElement;
      for (let depth = 0; container && depth < 6; depth += 1) {
        if (
          container === document.body ||
          container === document.documentElement
        ) {
          container = null;
          break;
        }
        const count = candidates.filter((item) =>
          container.contains(item)
        ).length;
        if (count >= 2) break;
        container = container.parentElement;
      }
      if (!container) continue;
      if (!byContainer.has(container)) byContainer.set(container, []);
      byContainer.get(container).push(candidate);
    }

    const questions = [];
    const used = new Set();
    for (const [container, group] of byContainer) {
      if (questions.length >= MAX_CUSTOM_GROUPS) break;
      if (group.length < 2) continue;
      for (const split of splitCustomOptionGroups(group)) {
        const valid = split.filter((element) => !used.has(element));
        if (valid.length < 2) continue;
        const question = buildCustomOptionQuestion(valid, container, relaxed);
        if (!question) continue;
        questions.push(question);
        valid.forEach((element) => used.add(element));
      }
    }
    return questions;
  }

  function hasChoiceStateClass(element) {
    const className =
      typeof element.className === "string" ? element.className : "";
    if (/is(?:Checked|Selected|Active)/.test(className)) return true;
    return /(?:^|[-_\s])(?:is[-_])?(?:checked|selected|chosen|active|on)(?:[-_\s]|$)/i.test(
      className
    );
  }

  function readChoiceState(element) {
    if (element instanceof HTMLInputElement) {
      if (element.type === "radio" || element.type === "checkbox") {
        return element.checked;
      }
      return null;
    }
    const ariaChecked = element.getAttribute("aria-checked");
    if (ariaChecked === "true") return true;
    if (ariaChecked === "false") return false;
    const ariaSelected = element.getAttribute("aria-selected");
    if (ariaSelected === "true") return true;
    if (ariaSelected === "false") return false;
    for (const attribute of ["data-checked", "data-selected", "data-active"]) {
      const value = element.getAttribute(attribute);
      if (value === "true" || value === "1") return true;
      if (value === "false" || value === "0") return false;
    }
    const nested = element.querySelector(
      "input[type='radio'], input[type='checkbox']"
    );
    if (nested) return nested.checked;
    if (hasChoiceStateClass(element)) return true;
    return null;
  }

  function activateCustomChoice(element, desired) {
    const current = readChoiceState(element);
    if (current === desired) return true;
    // With no reliable selected state we must not click an option that should
    // stay unselected, otherwise every custom checkbox would be toggled on.
    if (!desired && current !== true) return true;

    const clickTarget =
      element.closest(
        "[role='radio'], [role='checkbox'], [role='option'], [role='menuitemradio'], [role='menuitemcheckbox']"
      ) || element;
    try {
      clickTarget.click();
    } catch (_error) {
      try {
        clickTarget.dispatchEvent(
          new MouseEvent("click", {
            bubbles: true,
            cancelable: true,
            view: window
          })
        );
      } catch (_clickError) {
        return false;
      }
    }

    const state = readChoiceState(element);
    if (state === desired) return true;
    // Some custom components do not expose their state at all. The click was
    // dispatched, so treat it as a best-effort success instead of failing.
    return state === null;
  }

  function activateChoiceElement(element, desired) {
    if (
      element instanceof HTMLInputElement &&
      (element.type === "radio" || element.type === "checkbox")
    ) {
      return activateChoice(element, desired);
    }
    return activateCustomChoice(element, desired);
  }

  function isUsableContentEditable(element) {
    if (!(element instanceof HTMLElement)) return false;
    if (element.matches("input, textarea, select")) return false;
    const editable = element.getAttribute("contenteditable");
    if (
      element.isContentEditable !== true &&
      editable !== "true" &&
      editable !== "" &&
      editable !== "plaintext-only"
    ) {
      return false;
    }
    if (element.getAttribute("aria-disabled") === "true") return false;
    if (element.getAttribute("role") === "searchbox") return false;
    if (!isVisible(element)) return false;
    if (isInsideExcludedContext(element)) return false;
    if (isExcludedField(element)) return false;
    return true;
  }

  function fillEditable(control, value) {
    if (!control || value == null) return false;
    const text = String(value);
    try {
      control.focus({ preventScroll: true });
    } catch (_error) {
      // Ignore focus failures.
    }

    try {
      const selection = window.getSelection();
      if (selection) {
        const range = document.createRange();
        range.selectNodeContents(control);
        selection.removeAllRanges();
        selection.addRange(range);
        document.execCommand("insertText", false, text);
      }
    } catch (_error) {
      // Fall back to replacing the content below.
    }

    let current = String(control.textContent || "").trim();
    if (!current.includes(text)) {
      try {
        control.textContent = text;
      } catch (_error) {
        return false;
      }
      control.dispatchEvent(
        new InputEvent("input", {
          bubbles: true,
          inputType: "insertText",
          data: text
        })
      );
      control.dispatchEvent(new Event("change", { bubbles: true }));
      current = String(control.textContent || "").trim();
    }
    return current.includes(text);
  }

  function getButtonText(element) {
    if (element instanceof HTMLInputElement) {
      return cleanOneLine(
        element.value ||
          element.getAttribute("aria-label") ||
          element.getAttribute("title") ||
          "",
        120
      );
    }
    return cleanOneLine(
      element.getAttribute("aria-label") ||
        element.getAttribute("title") ||
        element.innerText ||
        element.textContent ||
        "",
      120
    );
  }

  function scoreNextButton(label) {
    const compact = cleanOneLine(label, 120).replace(/\s+/g, "");
    if (!compact) return 0;
    // Never click a submit/交卷 control automatically.
    if (NEXT_BUTTON_SUBMIT_RE.test(compact)) return 0;
    if (
      /^(下一题|下一題|下一道题|下一道題|下一道|next|nextquestion)$/i.test(
        compact
      )
    ) {
      return 10;
    }
    if (/下一题|下一題|下一道题|下一道題|nextquestion/i.test(compact)) {
      return 9;
    }
    if (/^(下一頁|下一页)$/.test(compact)) return 7;
    if (/^(继续|继续答题|继续做题|continue)$/i.test(compact)) return 6;
    if (/^(下一步)$/.test(compact)) return 5;
    return 0;
  }

  function findNextQuestionButton() {
    const nodes = queryAllDeep(
      "button, a, [role='button'], input[type='button'], input[type='submit'], [onclick], [class*='next' i], [id*='next' i]"
    );
    let best = null;
    for (const element of nodes) {
      if (!(element instanceof HTMLElement)) continue;
      if (!isVisible(element)) continue;
      if (element.matches("[disabled], [aria-disabled='true']")) continue;
      if (
        element.closest(
          "nav, [role='navigation'], [role='menu'], [role='menubar']"
        )
      ) {
        continue;
      }
      const label = getButtonText(element);
      const score = scoreNextButton(label);
      if (!score) continue;
      if (!best || score > best.score) best = { element, label, score };
    }
    return best;
  }

  function handleNextQuestion(dryRun) {
    const found = findNextQuestionButton();
    if (!found) {
      return { found: false, clicked: false, label: "", score: 0 };
    }
    if (dryRun) {
      return {
        found: true,
        clicked: false,
        label: found.label,
        score: found.score
      };
    }
    try {
      found.element.scrollIntoView({ block: "center", inline: "center" });
    } catch (_error) {
      // Scrolling is a convenience only.
    }
    try {
      found.element.click();
    } catch (_error) {
      try {
        found.element.dispatchEvent(
          new MouseEvent("click", {
            bubbles: true,
            cancelable: true,
            view: window
          })
        );
      } catch (_clickError) {
        return {
          found: true,
          clicked: false,
          label: found.label,
          score: found.score
        };
      }
    }
    return {
      found: true,
      clicked: true,
      label: found.label,
      score: found.score
    };
  }

  function dedupeRawQuestions(questions) {
    const seen = new Set();
    return questions.filter((question) => {
      const optionKey = Array.isArray(question.options)
        ? question.options
            .map((option) => cleanOneLine(option.text, 120))
            .join("|")
        : "";
      const key = [
        question.type,
        cleanOneLine(question.text, 400),
        optionKey
      ].join("::");
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }

  function commonAncestor(nodes) {
    if (!nodes.length) return null;
    let ancestor = nodes[0].parentElement;
    while (ancestor) {
      if (nodes.every((node) => ancestor.contains(node))) return ancestor;
      ancestor = ancestor.parentElement;
    }
    return null;
  }

  function findQuestionContainer(controls, groupingContainer) {
    const base =
      groupingContainer ||
      commonAncestor(controls) ||
      (controls[0] && controls[0].parentElement) ||
      null;
    if (!base) return null;

    let best = base;
    let bestScore = scoreQuestionContainer(base);
    let node = base.parentElement;
    for (let depth = 0; node && depth < 5; depth += 1) {
      if (node === document.body || node === document.documentElement) break;
      if (node.matches("form")) break;
      const controlsInNode = node.querySelectorAll(
        "input, textarea, select"
      ).length;
      if (controlsInNode > Math.max(controls.length + 2, 4)) break;
      const score = scoreQuestionContainer(node);
      if (score > bestScore) {
        best = node;
        bestScore = score;
      }
      node = node.parentElement;
    }

    if (bestScore === 0 && base.parentElement) {
      const parent = base.parentElement;
      if (!parent.matches("form") && parent !== document.body) {
        const controlsInParent = parent.querySelectorAll(
          "input[type='radio'], input[type='checkbox'], input[type='text'], textarea, select"
        ).length;
        if (controlsInParent <= Math.max(controls.length + 2, 4)) return parent;
      }
    }

    return best;
  }

  function scoreQuestionContainer(element) {
    if (!element || element === document.body || element === document.documentElement) {
      return 0;
    }
    let score = 0;
    if (hasQuestionHint(element)) score += 4;
    if (element.matches("fieldset")) score += 3;
    if (element.querySelector("legend")) score += 2;
    if (
      element.querySelector(
        "[data-question-title], [class*='question-title' i], [class*='stem' i], [class*='subject-title' i]"
      )
    ) {
      score += 2;
    }
    return score;
  }

  function findStructuralGroupContainer(control) {
    const type = control.type;
    let node = control.parentElement;
    for (let depth = 0; node && depth < 8; depth += 1) {
      if (node === document.body || node === document.documentElement) break;
      if (node.matches("form")) break;
      const sameType = node.querySelectorAll("input[type='" + type + "']");
      if (sameType.length >= 2) return node;
      node = node.parentElement;
    }
    return null;
  }

  function textLooksLikeQuestion(text) {
    return QUESTION_WORD_RE.test(String(text || ""));
  }

  function isCandidateQuestionText(candidate, optionLabels, controls) {
    if (!candidate || !isVisible(candidate)) return false;
    if (candidate.querySelector("input, textarea, select")) return false;
    if (candidate.closest("label")) {
      const label = candidate.closest("label");
      if (controls.some((control) => label.contains(control))) return false;
    }
    const text = getText(candidate, 600);
    if (text.length < 3) return false;
    if (optionLabels.includes(text)) return false;
    return true;
  }

  function extractQuestionText(container, controls, optionLabels) {
    if (!container) return "";
    const labels = optionLabels.map((label) => cleanOneLine(label, 300)).filter(Boolean);

    for (const selector of QUESTION_TITLE_SELECTORS) {
      const candidates = container.querySelectorAll(selector);
      for (const candidate of candidates) {
        if (!isCandidateQuestionText(candidate, labels, controls)) continue;
        const text = getText(candidate, 700);
        if (!text) continue;
        if (labels.some((label) => label && text.includes(label) && text.length > label.length * 3)) {
          continue;
        }
        return text;
      }
    }

    let fallback = "";
    if (container !== document.body && container !== document.documentElement) {
      const lines = getRawInnerText(container)
        .split(/\n+/)
        .map((line) => cleanOneLine(line, 300))
        .filter(Boolean);
      const filtered = [];
      for (const line of lines) {
        if (labels.some((label) => label === line)) continue;
        if (line.length > 500) continue;
        filtered.push(line);
      }
      fallback = cleanOneLine(filtered.slice(0, 4).join(" "), 700);
    }

    if (!fallback) {
      for (const control of controls) {
        const label = getFieldLabel(control);
        if (label) return label;
      }
    }
    return fallback;
  }

  function splitGroupsByName(controls) {
    const groups = new Map();
    const formIds = new WeakMap();
    let formCounter = 0;

    for (const control of controls) {
      const name = control.getAttribute("name");
      if (!name) continue;
      const form = control.form || control.getRootNode() || document.body;
      if (!formIds.has(form)) formIds.set(form, ++formCounter);
      const key = formIds.get(form) + "::" + control.type + "::" + name;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(control);
    }
    return Array.from(groups.values());
  }

  function splitGroupByQuestionContainers(controls) {
    if (controls.length < 4) return [controls];
    const byContainer = new Map();
    for (const control of controls) {
      const container =
        findQuestionContainer([control], control.parentElement) ||
        control.parentElement;
      if (!container) continue;
      if (!byContainer.has(container)) byContainer.set(container, []);
      byContainer.get(container).push(control);
    }

    if (byContainer.size < 2) return [controls];
    const multiControlGroups = Array.from(byContainer.values()).filter(
      (group) => group.length >= 2
    );
    if (multiControlGroups.length < 2) return [controls];
    return multiControlGroups;
  }

  function buildOptionRawQuestion(controls, type, groupingContainer, relaxed) {
    if (controls.length < 2) return null;
    if (controls.length > MAX_OPTIONS) {
      controls = controls.slice(0, MAX_OPTIONS);
    }

    const container = findQuestionContainer(controls, groupingContainer);
    if (!container) return null;

    const options = controls.map((control, index) => ({
      control,
      text: getOptionLabel(control, index),
      kind: "native"
    }));
    const optionLabels = options.map((option) => option.text);
    let prompt = extractQuestionText(container, controls, optionLabels);
    if (!prompt) return null;

    const firstLabel = options[0] && options[0].text;
    if (prompt === firstLabel) return null;
    if (
      !relaxed &&
      !textLooksLikeQuestion(prompt) &&
      !hasQuestionHint(container)
    ) {
      return null;
    }

    return {
      type,
      text: prompt,
      controls,
      options,
      container,
      firstControl: controls[0]
    };
  }

  function collectOptionQuestions(relaxed) {
    const raw = [];
    const radioControls = Array.from(
      queryAllDeep("input[type='radio'], input[type='checkbox']")
    ).filter(isUsableOptionControl);

    const used = new Set();

    for (const nameGroup of splitGroupsByName(radioControls)) {
      for (const group of splitGroupByQuestionContainers(nameGroup)) {
        if (group.length < 2) continue;
        const valid = group.filter((control) => !used.has(control));
        if (valid.length < 2) continue;
        const type =
          valid[0].type === "radio" ? "single" : "multiple";
        const question = buildOptionRawQuestion(
          valid,
          type,
          commonAncestor(valid),
          relaxed
        );
        if (question) {
          raw.push(question);
          valid.forEach((control) => used.add(control));
        }
      }
    }

    const remaining = radioControls.filter((control) => !used.has(control));
    const byContainer = new Map();
    for (const control of remaining) {
      const container = findStructuralGroupContainer(control);
      if (!container) continue;
      if (!byContainer.has(container)) byContainer.set(container, []);
      byContainer.get(container).push(control);
    }

    for (const [container, group] of byContainer) {
      if (group.length < 2) continue;
      const valid = group.filter((control) => !used.has(control));
      if (valid.length < 2) continue;
      const type =
        valid[0].type === "radio" ? "single" : "multiple";
      const question = buildOptionRawQuestion(
        valid,
        type,
        container,
        relaxed
      );
      if (question) {
        raw.push(question);
        valid.forEach((control) => used.add(control));
      }
    }

    return [...raw, ...collectCustomOptionQuestions(relaxed)];
  }

  function collectTextQuestions(relaxed) {
    const raw = [];
    const fields = Array.from(queryAllDeep("input, textarea, select"));

    for (const control of fields) {
      if (control instanceof HTMLInputElement) {
        const type = (control.getAttribute("type") || "text").toLowerCase();
        if (type !== "text" && type !== "number") continue;
        if (!isUsableTextField(control)) continue;
      } else if (control instanceof HTMLTextAreaElement) {
        if (!isUsableTextField(control)) continue;
      } else if (control instanceof HTMLSelectElement) {
        if (!isUsableSelect(control)) continue;
      } else {
        continue;
      }

      const container = findQuestionContainer([control], control.parentElement);
      const fieldLabel = getFieldLabel(control);
      const optionLabels = [];
      let prompt = extractQuestionText(container, [control], optionLabels);

      if (fieldLabel && fieldLabel !== prompt) {
        prompt = prompt ? prompt + " " + fieldLabel : fieldLabel;
      }
      prompt = cleanOneLine(prompt, 700);

      const containerHasHint = container ? hasQuestionHint(container) : false;
      if (!prompt && !fieldLabel) continue;
      if (
        !relaxed &&
        !containerHasHint &&
        !textLooksLikeQuestion(prompt) &&
        !textLooksLikeQuestion(fieldLabel)
      ) {
        continue;
      }
      if (EXCLUDED_FIELD_RE.test(prompt)) continue;
      if (isInsideExcludedContext(control)) continue;

      if (control instanceof HTMLSelectElement) {
        const options = Array.from(control.options)
          .filter(
            (option) =>
              !option.disabled && cleanOneLine(option.textContent, 200)
          )
          .slice(0, MAX_OPTIONS)
          .map((option, index) => ({
            control: option,
            text:
              cleanOneLine(option.textContent, 200) ||
              "选项 " + (index + 1),
            kind: "native"
          }));
        if (options.length < 2) continue;
        raw.push({
          type: "select",
          text: prompt || "请选择答案",
          controls: [control],
          options,
          container,
          firstControl: control
        });
      } else {
        raw.push({
          type: "text",
          text: prompt || fieldLabel || "请填写答案",
          controls: [control],
          options: [],
          container,
          firstControl: control
        });
      }
    }

    const editableFields = Array.from(
      queryAllDeep(
        "[contenteditable='true'], [contenteditable=''], [contenteditable='plaintext-only'], [role='textbox']"
      )
    ).filter(isUsableContentEditable);

    for (const control of editableFields) {
      const container = findQuestionContainer([control], control.parentElement);
      const fieldLabel = getFieldLabel(control);
      let prompt = extractQuestionText(container, [control], []);
      if (fieldLabel && fieldLabel !== prompt) {
        prompt = prompt ? prompt + " " + fieldLabel : fieldLabel;
      }
      prompt = cleanOneLine(prompt, 700);
      if (!prompt && !fieldLabel) continue;

      const containerHasHint = container ? hasQuestionHint(container) : false;
      if (
        !relaxed &&
        !containerHasHint &&
        !textLooksLikeQuestion(prompt) &&
        !textLooksLikeQuestion(fieldLabel)
      ) {
        continue;
      }
      if (EXCLUDED_FIELD_RE.test(prompt)) continue;

      raw.push({
        type: "text",
        text: prompt || fieldLabel || "请填写答案",
        controls: [control],
        options: [],
        container,
        firstControl: control,
        editable: true
      });
    }

    return raw;
  }

  function clearMarkers() {
    for (const element of queryAllDeep(
      "[" + QUESTION_ATTR + "], [" + OPTION_ATTR + "]"
    )) {
      element.removeAttribute(QUESTION_ATTR);
      element.removeAttribute(OPTION_ATTR);
    }
  }

  function getPageText() {
    const root =
      document.querySelector("main, [role='main']") ||
      document.querySelector("article") ||
      document.body;
    if (!root) return "";
    const text = getRawInnerText(root)
      .replace(/\u00a0/g, " ")
      .replace(/[ \t]+\n/g, "\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
    return {
      text: text.slice(0, MAX_PAGE_TEXT),
      truncated: text.length > MAX_PAGE_TEXT
    };
  }

  function createScanToken() {
    if (globalThis.crypto && globalThis.crypto.randomUUID) {
      return globalThis.crypto.randomUUID();
    }
    return "scan-" + Date.now() + "-" + Math.random().toString(36).slice(2, 10);
  }

  // `light` scans are used while polling for the next question. They skip DOM
  // markers, page-text extraction and the relaxed retry, so repeated polls only
  // read the page, do not invalidate the current fill session, and stay cheap.
  function scanPage(options) {
    const light = Boolean(options && options.light);
    beginScanCaches();
    try {
      const strict = scanPageInner(false, {
        commit: !light,
        withPageText: !light
      });
      if (strict.questions.length) return strict;
      // Some platforms use custom option components or weak question labels
      // that the strict pass intentionally ignores. Retry once with relaxed
      // thresholds before reporting that no question was found. Light scans
      // still run this pass: the next question may only be recognizable here.
      const relaxed = scanPageInner(true, {
        commit: !light,
        withPageText: !light
      });
      relaxed.relaxed = true;
      return relaxed;
    } finally {
      endScanCaches();
    }
  }

  function scanPageInner(relaxed, scanOptions) {
    const commit = !scanOptions || scanOptions.commit !== false;
    const withPageText = !scanOptions || scanOptions.withPageText !== false;

    if (commit) {
      clearMarkers();
      quizState.questions = [];
      quizState.byId = new Map();
      quizState.scanToken = createScanToken();
    }

    const allRawQuestions = dedupeRawQuestions([
      ...collectOptionQuestions(relaxed),
      ...collectTextQuestions(relaxed)
    ])
      .filter((question) => question.text)
      .sort((left, right) => {
        const leftControl = left.firstControl;
        const rightControl = right.firstControl;
        if (leftControl === rightControl) return 0;
        if (!leftControl) return 1;
        if (!rightControl) return -1;
        return leftControl.compareDocumentPosition(rightControl) &
          Node.DOCUMENT_POSITION_FOLLOWING
          ? -1
          : 1;
      });

    const rawQuestions = allRawQuestions.slice(0, MAX_QUESTIONS);

    const questions = [];

    rawQuestions.forEach((raw, index) => {
      const questionId = "dq" + (index + 1);
      const options = raw.options.map((option, optionIndex) => {
        const optionId = questionId + "_o" + (optionIndex + 1);
        if (commit) {
          option.control.setAttribute(QUESTION_ATTR, questionId);
          option.control.setAttribute(OPTION_ATTR, optionId);
        }
        return {
          id: optionId,
          text: option.text
        };
      });

      if (commit && raw.type !== "single" && raw.type !== "multiple") {
        raw.controls[0].setAttribute(QUESTION_ATTR, questionId);
      }

      const question = {
        id: questionId,
        index: index + 1,
        type: raw.type,
        text: cleanOneLine(raw.text, 900),
        options,
        fieldLabel: raw.type === "text" ? cleanOneLine(getFieldLabel(raw.controls[0]), 200) : "",
        source: raw.custom ? "custom" : raw.editable ? "editable" : "native"
      };

      questions.push(question);
      if (commit) {
        quizState.byId.set(question.id, {
          question,
          controls: raw.controls,
          options: raw.options
        });
      }
    });

    if (commit) quizState.questions = questions;
    const pageText = withPageText
      ? getPageText()
      : { text: "", truncated: false };

    return {
      title: cleanOneLine(document.title, 300),
      url: location.href,
      questions,
      pageText: pageText.text,
      truncated: pageText.truncated,
      questionLimitReached: allRawQuestions.length > MAX_QUESTIONS,
      relaxed: Boolean(relaxed),
      scanToken: commit ? quizState.scanToken : ""
    };
  }

  function optionIdsFromAnswer(answer) {
    const raw =
      answer.optionIds ??
      answer.option_ids ??
      answer.options ??
      answer.optionId ??
      answer.option_id ??
      [];
    if (Array.isArray(raw)) return raw.map(String);
    if (raw == null || raw === "") return [];
    return String(raw)
      .split(/[,，、\s]+/)
      .map((token) => token.trim())
      .filter(Boolean);
  }

  function activateChoice(input, desired) {
    if (!input || input.disabled) return false;
    if (input.checked === desired) return true;

    const surface = findOptionSurface(input);
    const target = surface || input;
    try {
      target.click();
    } catch (_error) {
      // Fall back to setting the native value below.
    }

    if (input.checked !== desired) {
      try {
        const descriptor = Object.getOwnPropertyDescriptor(
          HTMLInputElement.prototype,
          "checked"
        );
        if (descriptor && descriptor.set) descriptor.set.call(input, desired);
        else input.checked = desired;
        input.dispatchEvent(new Event("input", { bubbles: true }));
        input.dispatchEvent(new Event("change", { bubbles: true }));
      } catch (_error) {
        return false;
      }
    }
    return input.checked === desired;
  }

  function fillTextField(control, value) {
    if (!control || value == null) return false;
    const text = String(value);
    try {
      control.focus({ preventScroll: true });
    } catch (_error) {
      // Ignore focus failures.
    }

    try {
      let prototype = null;
      if (control instanceof HTMLTextAreaElement) prototype = HTMLTextAreaElement.prototype;
      else if (control instanceof HTMLInputElement) prototype = HTMLInputElement.prototype;
      const descriptor = prototype
        ? Object.getOwnPropertyDescriptor(prototype, "value")
        : null;
      if (descriptor && descriptor.set) descriptor.set.call(control, text);
      else control.value = text;
    } catch (_error) {
      return false;
    }

    control.dispatchEvent(
      new InputEvent("input", {
        bubbles: true,
        inputType: "insertText",
        data: text
      })
    );
    control.dispatchEvent(new Event("change", { bubbles: true }));
    return String(control.value) === text;
  }

  function fillSelect(control, optionId, fallbackText) {
    if (!control || !(control instanceof HTMLSelectElement)) return false;
    let option = null;
    if (optionId) {
      option = Array.from(control.options).find(
        (item) => item.getAttribute(OPTION_ATTR) === optionId
      );
    }
    if (!option && fallbackText) {
      const wanted = cleanOneLine(fallbackText, 200);
      option = Array.from(control.options).find(
        (item) => cleanOneLine(item.textContent, 200) === wanted
      );
    }
    if (!option) return false;

    const index = Array.prototype.indexOf.call(control.options, option);
    if (index < 0) return false;

    try {
      control.focus({ preventScroll: true });
      // Select by index rather than value: several options may share the same
      // value (or have no value attribute), and setting value would then pick
      // the wrong option.
      const descriptor = Object.getOwnPropertyDescriptor(
        HTMLSelectElement.prototype,
        "selectedIndex"
      );
      if (descriptor && descriptor.set) descriptor.set.call(control, index);
      else control.selectedIndex = index;
      control.dispatchEvent(new Event("input", { bubbles: true }));
      control.dispatchEvent(new Event("change", { bubbles: true }));
    } catch (_error) {
      return false;
    }
    return control.selectedIndex === index;
  }

  function fillAnswers(answers, expectedScanToken) {
    if (!Array.isArray(answers)) {
      return { ok: false, error: "答案数据格式不正确" };
    }
    if (
      expectedScanToken &&
      quizState.scanToken &&
      expectedScanToken !== quizState.scanToken
    ) {
      return {
        ok: false,
        error: "页面内容已经变化，请重新识别题目后再填入"
      };
    }

    const results = [];
    for (const answer of answers) {
      const questionId = String(
        (answer && (answer.questionId ?? answer.question_id ?? answer.id)) || ""
      );
      if (!questionId) {
        results.push({
          questionId: "",
          ok: false,
          error: "缺少题目编号"
        });
        continue;
      }

      const cached = quizState.byId.get(questionId) || null;
      const controls = Array.from(
        queryAllDeep(
          "[" + QUESTION_ATTR + "='" + cssEscape(questionId) + "']"
        )
      ).filter((control) => control.isConnected);

      if (!controls.length) {
        results.push({
          questionId,
          ok: false,
          error: "页面上找不到这道题的控件，请重新识别"
        });
        continue;
      }

      const type = cached
        ? cached.question.type
        : controls.some((control) => control instanceof HTMLSelectElement)
          ? "select"
          : controls.some(
                (control) =>
                  control instanceof HTMLInputElement &&
                  control.type === "radio"
              )
            ? "single"
            : controls.some(
                  (control) =>
                    control instanceof HTMLInputElement &&
                    control.type === "checkbox"
                )
              ? "multiple"
              : controls.some((control) => control.getAttribute(OPTION_ATTR))
                ? "single"
                : "text";

      if (type === "text") {
        const value = String(
          (answer.text ?? answer.answer ?? answer.value ?? "")
        ).trim();
        if (!value) {
          results.push({
            questionId,
            ok: false,
            error: "没有生成填空答案"
          });
          continue;
        }
        const control =
          controls.find(
            (item) =>
              item instanceof HTMLTextAreaElement ||
              (item instanceof HTMLInputElement &&
                (item.type === "text" || item.type === "number"))
          ) ||
          controls.find(
            (item) => item instanceof HTMLElement && item.isContentEditable
          ) ||
          controls[0];
        const ok =
          control instanceof HTMLElement && control.isContentEditable
            ? fillEditable(control, value)
            : fillTextField(control, value);
        results.push({
          questionId,
          ok,
          error: ok ? "" : "无法写入填空框"
        });
        continue;
      }

      if (type === "select") {
        const selectedIds = optionIdsFromAnswer(answer);
        const select = controls.find((control) => control instanceof HTMLSelectElement);
        if (!select) {
          results.push({
            questionId,
            ok: false,
            error: "页面上找不到下拉框"
          });
          continue;
        }
        const ok = fillSelect(
          select,
          selectedIds[0] || "",
          answer.text || answer.answer || ""
        );
        results.push({
          questionId,
          ok,
          error: ok ? "" : "没有找到匹配的下拉选项"
        });
        continue;
      }

      const selectedIds = optionIdsFromAnswer(answer);
      if (!selectedIds.length) {
        results.push({
          questionId,
          ok: false,
          error: "没有生成选项答案"
        });
        continue;
      }

      const optionControls = controls.filter(
        (control) => control.getAttribute(OPTION_ATTR)
      );

      if (!optionControls.length) {
        results.push({
          questionId,
          ok: false,
          error: "页面上找不到选项控件"
        });
        continue;
      }

      if (type === "single") {
        const chosen = optionControls.find((control) =>
          selectedIds.includes(control.getAttribute(OPTION_ATTR))
        );
        if (!chosen) {
          results.push({
            questionId,
            ok: false,
            error: "答案没有匹配到页面选项"
          });
          continue;
        }
        const ok = activateChoiceElement(chosen, true);
        results.push({
          questionId,
          ok,
          error: ok ? "" : "选项未能选中"
        });
        continue;
      }

      let desiredFound = false;
      let ok = true;
      for (const control of optionControls) {
        const optionId = control.getAttribute(OPTION_ATTR);
        const desired = selectedIds.includes(optionId);
        if (desired) {
          desiredFound = true;
        } else if (readChoiceState(control) !== true) {
          // Custom components often expose no "unselected" state. Clicking
          // them blindly would toggle every option on, so leave them alone.
          continue;
        }
        if (!activateChoiceElement(control, desired)) ok = false;
      }
      if (!desiredFound) ok = false;
      results.push({
        questionId,
        ok,
        error: ok
          ? ""
          : desiredFound
            ? "有选项未能写入"
            : "答案没有匹配到页面选项"
      });
    }

    return {
      ok: true,
      filledCount: results.filter((result) => result.ok).length,
      total: results.length,
      results
    };
  }

  function cssEscape(value) {
    if (globalThis.CSS && typeof globalThis.CSS.escape === "function") {
      return globalThis.CSS.escape(String(value));
    }
    return String(value).replace(/["\\]/g, "\\$&");
  }

  globalThis.__DeepSeekPageAgent = {
    scan: scanPage,
    fill: fillAnswers,
    next: handleNextQuestion
  };

  if (
    typeof chrome !== "undefined" &&
    chrome.runtime &&
    chrome.runtime.onMessage
  ) {
    chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
      if (!message || typeof message.type !== "string") return false;

      if (message.type === "deepseek:page-scan") {
        try {
          sendResponse({
            ok: true,
            data: scanPage({ light: Boolean(message.light) })
          });
        } catch (error) {
          sendResponse({
            ok: false,
            error: error && error.message ? error.message : "页面识别失败"
          });
        }
        return false;
      }

      if (message.type === "deepseek:page-fill") {
        try {
          sendResponse({
            ok: true,
            data: fillAnswers(message.answers, message.scanToken)
          });
        } catch (error) {
          sendResponse({
            ok: false,
            error: error && error.message ? error.message : "答案填入失败"
          });
        }
        return false;
      }

      if (message.type === "deepseek:page-next") {
        try {
          sendResponse({
            ok: true,
            data: handleNextQuestion(Boolean(message.dryRun))
          });
        } catch (error) {
          sendResponse({
            ok: false,
            error: error && error.message ? error.message : "查找下一题失败"
          });
        }
        return false;
      }

      return false;
    });
  }
})();
