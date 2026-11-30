(function initDeepSeekApi(root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) {
    module.exports = api;
  } else {
    root.DeepSeekAPI = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : this, function deepSeekFactory() {
  "use strict";

  const DEFAULT_BASE_URL = "https://api.deepseek.com";
  const DEFAULT_MODEL = "deepseek-flash";
  const KNOWN_MODELS = [
    { id: "deepseek-flash", name: "DeepSeek Flash", shortName: "Flash", note: "快速 · 高性价比" },
    { id: "deepseek-v4-pro", name: "DeepSeek V4 Pro", shortName: "V4 Pro", note: "旗舰 · 复杂任务" }
  ];

  function normalizeBaseUrl(input) {
    let base = String(input == null ? "" : input).trim();
    if (!base) return DEFAULT_BASE_URL;
    if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(base)) base = "https://" + base;
    return base.replace(/\/+$/, "");
  }

  function chatEndpoint(input) {
    const base = normalizeBaseUrl(input).replace(/\/models$/i, "").replace(/\/+$/, "");
    if (/\/chat\/completions$/i.test(base)) return base;
    return base + "/chat/completions";
  }

  function modelsEndpoint(input) {
    const base = normalizeBaseUrl(input)
      .replace(/\/chat\/completions$/i, "")
      .replace(/\/models$/i, "")
      .replace(/\/+$/, "");
    return base + "/models";
  }

  function getOrigin(input) {
    try {
      return new URL(normalizeBaseUrl(input)).origin;
    } catch (_error) {
      return "";
    }
  }

  async function responseError(response) {
    let detail = "";
    try {
      const raw = await response.text();
      if (raw) {
        try {
          const parsed = JSON.parse(raw);
          detail =
            (parsed && parsed.error && (parsed.error.message || parsed.error)) ||
            (parsed && parsed.message) ||
            raw;
        } catch (_error) {
          detail = raw;
        }
      }
    } catch (_error) {
      detail = "";
    }

    detail = String(detail || "").trim().slice(0, 600);
    const hints = {
      400: "请求格式有误",
      401: "API Key 无效或已失效",
      402: "DeepSeek 账户余额不足",
      403: "当前 API Key 无权访问该模型",
      404: "接口地址或模型名称不存在",
      422: "请求参数不被 API 接受",
      429: "请求过于频繁，请稍后再试",
      500: "DeepSeek 服务暂时异常",
      503: "DeepSeek 服务繁忙，请稍后再试"
    };
    let hint = hints[response.status] || "请求失败（HTTP " + response.status + "）";
    if (
      (response.status === 400 || response.status === 422) &&
      /image|vision|multimodal|图片|图像|视觉/i.test(detail)
    ) {
      hint = "当前模型或接口不支持图片输入";
    }
    const error = new Error(detail ? hint + "：" + detail : hint);
    error.status = response.status;
    error.detail = detail;
    return error;
  }

  async function listModels(options) {
    const apiKey = String(options.apiKey || "").trim();
    if (!apiKey) throw new Error("请先配置 DeepSeek API Key");
    const fetchImpl = options.fetchImpl || fetch;
    const response = await fetchImpl(modelsEndpoint(options.baseUrl), {
      method: "GET",
      headers: {
        Authorization: "Bearer " + apiKey,
        Accept: "application/json"
      },
      signal: options.signal
    });
    if (!response.ok) throw await responseError(response);

    let data;
    try {
      data = await response.json();
    } catch (_error) {
      throw new Error("API 返回的模型列表不是有效 JSON");
    }
    if (!data || !Array.isArray(data.data)) return [];
    return data.data.map((item) => item && item.id).filter(Boolean);
  }

  async function consumeSse(body, onPayload) {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let dataLines = [];
    let finished = false;

    const dispatch = () => {
      if (!dataLines.length) return false;
      const raw = dataLines.join("\n");
      dataLines = [];
      if (raw.trim() === "[DONE]") {
        finished = true;
        return true;
      }
      let payload;
      try {
        payload = JSON.parse(raw);
      } catch (_error) {
        return false;
      }
      onPayload(payload);
      return false;
    };

    const processLine = (line) => {
      if (line.endsWith("\r")) line = line.slice(0, -1);
      if (line === "") return dispatch();
      if (line.startsWith(":")) return false;
      const colon = line.indexOf(":");
      const field = colon === -1 ? line : line.slice(0, colon);
      let value = colon === -1 ? "" : line.slice(colon + 1);
      if (value.startsWith(" ")) value = value.slice(1);
      if (field === "data") dataLines.push(value);
      return false;
    };

    try {
      while (!finished) {
        const chunk = await reader.read();
        if (chunk.done) break;
        buffer += decoder.decode(chunk.value, { stream: true });
        let newlineIndex;
        while (!finished && (newlineIndex = buffer.indexOf("\n")) !== -1) {
          const line = buffer.slice(0, newlineIndex);
          buffer = buffer.slice(newlineIndex + 1);
          if (processLine(line)) break;
        }
      }

      if (!finished) {
        buffer += decoder.decode();
        if (buffer) processLine(buffer);
        dispatch();
      }
    } finally {
      try {
        await reader.cancel();
      } catch (_error) {
        // The stream may already be closed or aborted.
      }
      reader.releaseLock();
    }
  }

  async function streamChat(options) {
    const apiKey = String(options.apiKey || "").trim();
    if (!apiKey) throw new Error("请先配置 DeepSeek API Key");
    if (!Array.isArray(options.messages) || !options.messages.length) {
      throw new Error("没有可发送的对话内容");
    }

    const fetchImpl = options.fetchImpl || fetch;
    const requestBody = {
      model: options.model || DEFAULT_MODEL,
      messages: options.messages,
      stream: true,
      thinking: {
        type: options.thinking === false ? "disabled" : "enabled"
      }
    };
    if (options.maxTokens) requestBody.max_tokens = options.maxTokens;
    if (typeof options.temperature === "number") {
      requestBody.temperature = options.temperature;
    }

    const response = await fetchImpl(chatEndpoint(options.baseUrl), {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "text/event-stream",
        Authorization: "Bearer " + apiKey
      },
      body: JSON.stringify(requestBody),
      signal: options.signal
    });

    if (!response.ok) throw await responseError(response);

    let content = "";
    let reasoning = "";
    let usage = null;
    let finishReason = null;

    const contentType = String(response.headers.get("content-type") || "").toLowerCase();
    if (contentType.includes("application/json")) {
      let data;
      try {
        data = await response.json();
      } catch (_error) {
        throw new Error("API 返回了无法解析的响应");
      }
      if (!data) throw new Error("API 返回了空响应");
      if (data.error) {
        throw new Error(data.error.message || String(data.error));
      }
      const choice = Array.isArray(data.choices) ? data.choices[0] : null;
      const message = (choice && choice.message) || {};
      content = typeof message.content === "string" ? message.content : "";
      reasoning =
        typeof message.reasoning_content === "string" ? message.reasoning_content : "";
      finishReason = (choice && choice.finish_reason) || null;
      usage = data.usage || null;
      if (content && typeof options.onContent === "function") options.onContent(content, content);
      if (reasoning && typeof options.onReasoning === "function") {
        options.onReasoning(reasoning, reasoning);
      }
      if (finishReason && typeof options.onFinish === "function") {
        options.onFinish(finishReason);
      }
    } else {
      if (!response.body) throw new Error("API 响应中不包含可读取的流");

      await consumeSse(response.body, (payload) => {
        if (payload && payload.error) {
          throw new Error(payload.error.message || String(payload.error));
        }
        if (payload && payload.usage) {
          usage = payload.usage;
          if (typeof options.onUsage === "function") options.onUsage(usage);
        }

        const choice = payload && Array.isArray(payload.choices) ? payload.choices[0] : null;
        if (!choice) return;
        const delta = choice.delta || {};
        const reasoningDelta =
          typeof delta.reasoning_content === "string"
            ? delta.reasoning_content
            : typeof delta.reasoning === "string"
              ? delta.reasoning
              : "";
        if (reasoningDelta) {
          reasoning += reasoningDelta;
          if (typeof options.onReasoning === "function") {
            options.onReasoning(reasoningDelta, reasoning);
          }
        }
        if (typeof delta.content === "string" && delta.content) {
          content += delta.content;
          if (typeof options.onContent === "function") options.onContent(delta.content, content);
        }
        if (choice.finish_reason) {
          finishReason = choice.finish_reason;
          if (typeof options.onFinish === "function") options.onFinish(finishReason);
        }
      });
    }

    if (usage && typeof options.onUsage === "function" && contentType.includes("application/json")) {
      options.onUsage(usage);
    }

    return {
      content,
      reasoning,
      usage,
      finishReason
    };
  }

  return {
    DEFAULT_BASE_URL,
    DEFAULT_MODEL,
    KNOWN_MODELS,
    normalizeBaseUrl,
    chatEndpoint,
    modelsEndpoint,
    getOrigin,
    listModels,
    streamChat,
    consumeSse
  };
});
