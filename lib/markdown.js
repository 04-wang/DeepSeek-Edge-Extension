(function initMarkdown(root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) {
    module.exports = api;
  } else {
    root.DeepSeekMarkdown = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : this, function markdownFactory() {
  "use strict";

  function escapeHtml(value) {
    return String(value == null ? "" : value)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function renderInline(raw) {
    let text = escapeHtml(String(raw == null ? "" : raw).replace(/\u0000/g, ""));
    const tokens = [];
    const token = (html) => {
      const index = tokens.push(html) - 1;
      return "\u0000" + index + "\u0000";
    };

    text = text.replace(/`([^`\n]+)`/g, (_match, code) => {
      return token("<code>" + code + "</code>");
    });

    text = text.replace(
      /\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/gi,
      (_match, label, href) => {
        if (!/^https?:\/\//i.test(href)) return _match;
        return token(
          '<a href="' +
            href +
            '" target="_blank" rel="noopener noreferrer">' +
            label +
            "</a>"
        );
      }
    );

    text = text.replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>");
    text = text.replace(/__([^_\n]+)__/g, "<strong>$1</strong>");
    text = text.replace(/~~([^~\n]+)~~/g, "<del>$1</del>");
    text = text.replace(
      /(^|[\s（("'“‘])\*([^*\n]+)\*(?=$|[\s，。！？、；：.,!?;:）)"'”’])/g,
      "$1<em>$2</em>"
    );
    text = text.replace(
      /(^|[\s（("'“‘])_([^_\n]+)_(?=$|[\s，。！？、；：.,!?;:）)"'”’])/g,
      "$1<em>$2</em>"
    );

    return text.replace(/\u0000(\d+)\u0000/g, (_match, index) => {
      return tokens[Number(index)] || "";
    });
  }

  function renderCodeBlock(code, language) {
    const safeLanguage = String(language || "").replace(/[^\w#+.-]/g, "").slice(0, 24);
    const label = safeLanguage || "CODE";
    return (
      '<div class="code-block">' +
      '<div class="code-head"><span class="code-language">' +
      escapeHtml(label) +
      '</span><button type="button" class="copy-code" data-copy-code>复制</button></div>' +
      '<pre><code' +
      (safeLanguage ? ' class="language-' + safeLanguage + '"' : "") +
      ">" +
      escapeHtml(code) +
      "</code></pre></div>"
    );
  }

  function parseTableRow(line) {
    let value = String(line).trim();
    if (value.startsWith("|")) value = value.slice(1);
    if (value.endsWith("|")) value = value.slice(0, -1);
    return value.split("|").map((cell) => cell.trim());
  }

  function isTableSeparator(line) {
    return /^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?\s*$/.test(line);
  }

  function tableAlignments(line) {
    return parseTableRow(line).map((cell) => {
      const left = cell.startsWith(":");
      const right = cell.endsWith(":");
      if (left && right) return "center";
      if (right) return "right";
      if (left) return "left";
      return "";
    });
  }

  function isTableStart(lines, index) {
    if (index + 1 >= lines.length) return false;
    if (!lines[index].includes("|")) return false;
    if (!isTableSeparator(lines[index + 1])) return false;
    return parseTableRow(lines[index]).length > 1;
  }

  function startsBlock(lines, index) {
    const line = lines[index];
    if (/^\s*$/.test(line)) return true;
    if (/^\s*(`{3,}|~{3,})/.test(line)) return true;
    if (/^\s{0,3}#{1,6}\s+/.test(line)) return true;
    if (/^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/.test(line)) return true;
    if (/^\s{0,3}>/.test(line)) return true;
    if (/^\s*(?:[-+*]|\d+[.)])\s+/.test(line)) return true;
    if (isTableStart(lines, index)) return true;
    return false;
  }

  function renderList(lines, startIndex) {
    const first = lines[startIndex].match(/^\s*([-+*]|\d+[.)])\s+(.*)$/);
    const ordered = /^\d/.test(first[1]);
    const startNumber = ordered ? parseInt(first[1], 10) || 1 : 1;
    const items = [];
    let index = startIndex;

    while (index < lines.length) {
      const match = lines[index].match(/^\s*([-+*]|\d+[.)])\s+(.*)$/);
      if (!match) break;
      const itemOrdered = /^\d/.test(match[1]);
      if (itemOrdered !== ordered) break;

      let content = match[2];
      let checkbox = "";
      if (/^\[[ xX]\]\s+/.test(content)) {
        const checked = /^\[[xX]\]/.test(content);
        content = content.replace(/^\[[ xX]\]\s+/, "");
        checkbox =
          '<input type="checkbox" class="task-checkbox" disabled' +
          (checked ? " checked" : "") +
          "> ";
      }
      items.push('<li class="' + (checkbox ? "task-item" : "") + '">' + checkbox + renderInline(content) + "</li>");
      index += 1;
    }

    const tag = ordered ? "ol" : "ul";
    const open = ordered && startNumber !== 1 ? '<ol start="' + startNumber + '">' : "<" + tag + ">";
    return {
      html: open + items.join("") + "</" + tag + ">",
      nextIndex: index
    };
  }

  function renderTable(lines, startIndex) {
    const headers = parseTableRow(lines[startIndex]);
    const alignments = tableAlignments(lines[startIndex + 1]);
    let index = startIndex + 2;
    const rows = [];

    while (index < lines.length && lines[index].includes("|") && lines[index].trim()) {
      const cells = parseTableRow(lines[index]);
      const row = headers.map((_header, cellIndex) => {
        const align = alignments[cellIndex] ? ' style="text-align:' + alignments[cellIndex] + '"' : "";
        return "<td" + align + ">" + renderInline(cells[cellIndex] || "") + "</td>";
      });
      rows.push("<tr>" + row.join("") + "</tr>");
      index += 1;
    }

    const headerHtml = headers
      .map((header, cellIndex) => {
        const align = alignments[cellIndex] ? ' style="text-align:' + alignments[cellIndex] + '"' : "";
        return "<th" + align + ">" + renderInline(header) + "</th>";
      })
      .join("");

    return {
      html:
        '<div class="table-wrap"><table><thead><tr>' +
        headerHtml +
        "</tr></thead><tbody>" +
        rows.join("") +
        "</tbody></table></div>",
      nextIndex: index
    };
  }

  function render(source) {
    let text = String(source == null ? "" : source).replace(/\r\n?/g, "\n");
    if (!text) return "";
    const lines = text.split("\n");
    const output = [];
    let index = 0;

    while (index < lines.length) {
      const line = lines[index];

      if (/^\s*$/.test(line)) {
        index += 1;
        continue;
      }

      const fence = line.match(/^\s*(`{3,}|~{3,})\s*([A-Za-z0-9_+#.-]*)\s*$/);
      if (fence) {
        const marker = fence[1][0];
        const minLength = fence[1].length;
        const language = fence[2] || "";
        const codeLines = [];
        index += 1;
        while (index < lines.length) {
          const closing = lines[index].match(/^\s*(`{3,}|~{3,})\s*$/);
          if (closing && closing[1][0] === marker && closing[1].length >= minLength) {
            index += 1;
            break;
          }
          codeLines.push(lines[index]);
          index += 1;
        }
        output.push(renderCodeBlock(codeLines.join("\n"), language));
        continue;
      }

      const heading = line.match(/^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/);
      if (heading) {
        const level = heading[1].length;
        output.push("<h" + level + ">" + renderInline(heading[2]) + "</h" + level + ">");
        index += 1;
        continue;
      }

      if (/^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/.test(line)) {
        output.push("<hr>");
        index += 1;
        continue;
      }

      if (/^\s{0,3}>/.test(line)) {
        const quoteLines = [];
        while (index < lines.length && /^\s{0,3}>/.test(lines[index])) {
          quoteLines.push(lines[index].replace(/^\s{0,3}>\s?/, ""));
          index += 1;
        }
        output.push("<blockquote>" + render(quoteLines.join("\n")) + "</blockquote>");
        continue;
      }

      if (isTableStart(lines, index)) {
        const table = renderTable(lines, index);
        output.push(table.html);
        index = table.nextIndex;
        continue;
      }

      if (/^\s*(?:[-+*]|\d+[.)])\s+/.test(line)) {
        const list = renderList(lines, index);
        output.push(list.html);
        index = list.nextIndex;
        continue;
      }

      const paragraphLines = [line.trim()];
      index += 1;
      while (index < lines.length && !startsBlock(lines, index)) {
        paragraphLines.push(lines[index].trim());
        index += 1;
      }
      output.push("<p>" + paragraphLines.map(renderInline).join("<br>") + "</p>");
    }

    return output.join("");
  }

  return {
    escapeHtml,
    render,
    renderInline
  };
});
