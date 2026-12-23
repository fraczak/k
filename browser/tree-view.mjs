import { isProduct, isUnit, isVariant } from "../Value.mjs";
import { propertyListToFilter, valueToK } from "../codecs/runtime/show-value.mjs";
import { element, escapeHtml, span } from "./dom.mjs";

const MAX_FIELDS = 100;
const MAX_PREVIEW_CHARS = 120;
const MAX_RAW_PRE_CHARS = 100000;

function previewFields(keys, maxItems) {
  const names = keys.slice(0, maxItems).map((key) => `.${key}`);
  if (keys.length > maxItems) names.push("...");
  return names.join(", ");
}

function previewValue(val, maxItems) {
  if (isProduct(val)) {
    const keys = Object.keys(val.product);
    return keys.length === 0 ? "{}" : `{ ${previewFields(keys, maxItems)} }`;
  }
  if (isVariant(val)) {
    const tags = [];
    let curr = val;
    while (isVariant(curr) && tags.length < maxItems) {
      tags.push(curr.tag);
      curr = curr.value;
    }
    if (isVariant(curr)) tags.push("...");
    return `| ${tags.join(" | ")}`;
  }
  return String(val);
}

function leaf(className, content) {
  return element("span", { className: `k-tree-leaf ${className}`, ...content });
}

function countBadge(count, noun, suffix = "") {
  return span("k-tree-badge", `${count} ${noun}${count === 1 ? "" : "s"}${suffix}`);
}

/** A collapsible node. `renderRows` makes the rows below it when the node is first open. */
function treeNode(className, isOpen, summary, renderRows) {
  const children = element("div", { className: "k-tree-children" });
  const details = element("details", { className: `k-tree-node ${className}`, open: isOpen }, [
    element("summary", { className: "k-tree-summary" }, [span("k-tree-arrow", "▶"), ...summary]),
    children
  ]);

  let populated = false;
  const populate = () => {
    if (populated) return;
    populated = true;
    for (const row of renderRows()) children.appendChild(row);
  };
  if (isOpen) {
    populate();
  } else {
    details.addEventListener("toggle", () => {
      if (details.open) populate();
    });
  }
  return details;
}

function treeRow(...children) {
  return element("div", { className: "k-tree-row" }, children);
}

export function renderValueNode(val, currentDepth = 1, depthLimit = 3) {
  const isOpen = currentDepth <= depthLimit;
  const renderChild = (child) => element("div", { className: "k-tree-child-val" }, [
    renderValueNode(child, isOpen ? currentDepth + 1 : 1, depthLimit)
  ]);

  if (val === null || val === undefined) return leaf("k-val-nil", { textContent: String(val) });

  if (isProduct(val)) {
    const keys = Object.keys(val.product);
    if (keys.length === 0) return leaf("k-val-empty", { textContent: "{}" });

    return treeNode("k-tree-product", isOpen, [
      span("k-val-brace", "{"),
      countBadge(keys.length, "field"),
      span("k-val-preview", previewFields(keys, 3)),
      span("k-val-brace", "}")
    ], () => {
      const rows = keys.slice(0, MAX_FIELDS).map((key) =>
        treeRow(span("k-tree-field-key", `.${key}:`), renderChild(val.product[key])));
      if (keys.length > MAX_FIELDS) {
        const more = element("div", {
          className: "k-tree-row k-tree-more",
          textContent: `... and ${keys.length - MAX_FIELDS} more fields`
        });
        more.style.color = "var(--color-muted)";
        more.style.paddingLeft = "1.2rem";
        rows.push(more);
      }
      return rows;
    });
  }

  if (isVariant(val)) {
    if (isUnit(val.value)) {
      return leaf("k-tree-variant-leaf", {
        innerHTML: `<span class="k-val-pipe">|</span> <span class="k-val-tag">${escapeHtml(val.tag)}</span>`
      });
    }

    const summary = [span("k-val-pipe", "|"), span("k-val-tag", val.tag)];
    if (isVariant(val.value)) {
      let chainCount = 0;
      let curr = val.value;
      while (isVariant(curr) && chainCount < 20) {
        chainCount++;
        curr = curr.value;
      }
      summary.push(span("k-tree-badge", isVariant(curr) ? "+20+ tags" : `+${chainCount} tags`));
    }
    summary.push(span("k-val-preview", previewValue(val.value, 3)));
    return treeNode("k-tree-variant", isOpen, summary, () => [treeRow(renderChild(val.value))]);
  }

  return leaf("k-val-primitive", { textContent: String(val) });
}

export function renderPatternTree(propertyList, depthLimit = 3) {
  const emptyPattern = () => leaf("k-pat-empty", { textContent: "(...)" });
  if (!propertyList || propertyList.length === 0) return emptyPattern();

  const refCount = new Array(propertyList.length).fill(0);
  for (const [, edges] of propertyList) {
    for (const [, target] of edges) {
      if (target >= 0 && target < propertyList.length) {
        refCount[target]++;
      }
    }
  }
  refCount[0]++;

  const varNames = new Map();
  for (let i = 0; i < propertyList.length; i++) {
    if (refCount[i] > 1) {
      varNames.set(i, `X${varNames.size}`);
    }
  }

  const definedNodes = new Set();

  function renderNode(nodeId, currentDepth, ancestors) {
    if (nodeId == null || nodeId < 0 || nodeId >= propertyList.length) return emptyPattern();

    // A node that is reached more than once has a name.
    const varName = varNames.get(nodeId);
    if (ancestors.has(nodeId)) {
      return leaf("k-pat-cycle", {
        innerHTML: `<span class="k-pat-var">${varName}</span> <span class="k-tree-badge k-badge-cycle">recursive</span>`
      });
    }

    // Already defined on an earlier branch
    if (definedNodes.has(nodeId)) {
      return leaf("k-pat-ref", { innerHTML: `<span class="k-pat-var">${varName}</span>` });
    }
    if (varName) definedNodes.add(nodeId);

    const [kind, edges] = propertyList[nodeId];
    if (kind === "any") return leaf("k-pat-any", { textContent: varName ?? "(...)" });

    const isProductPat = kind.endsWith("product");
    const isOpenPat = kind.startsWith("open-");
    const [openChar, closeChar] = isProductPat ? "{}" : "<>";

    if (edges.length === 0 && !isOpenPat) {
      const varDef = varName ? `<span class="k-pat-vardef">=${varName}</span>` : "";
      return leaf("k-pat-empty", {
        innerHTML: `<span class="k-pat-brace">${openChar}${closeChar}</span>${varDef}`
      });
    }

    const isOpen = currentDepth <= depthLimit;
    const bracketClass = isProductPat ? "k-pat-brace" : "k-pat-union";
    const childAncestors = new Set([...ancestors, nodeId]);
    return treeNode(isProductPat ? "k-pat-product" : "k-pat-union", isOpen, [
      span(bracketClass, openChar),
      countBadge(edges.length, isProductPat ? "field" : "variant", isOpenPat ? ", ..." : ""),
      ...(varName ? [span("k-pat-vardef", `=${varName}`)] : []),
      span(bracketClass, closeChar)
    ], () => {
      const rows = edges.map(([label, target]) => treeRow(
        isProductPat
          ? span("k-pat-field-key", `.${label}:`)
          : element("span", {
            className: "k-pat-tag",
            innerHTML: `<span class="k-val-pipe">|</span> ${escapeHtml(label)}`
          }),
        element("div", { className: "k-tree-child-pat" }, [
          renderNode(target, isOpen ? currentDepth + 1 : 1, childAncestors)
        ])
      ));
      if (isOpenPat) rows.push(treeRow(span("k-pat-ellipsis", "...")));
      return rows;
    });
  }

  return renderNode(0, 1, new Set());
}

function button(className, innerHTML, title) {
  return element("button", { type: "button", className, innerHTML, title });
}

function copyButton(name, textToCopy) {
  const label = "📋 Copy";
  const copyBtn = button(`k-btn-action k-btn-copy k-btn-copy-${name}`, label, `Copy ${name} definition to clipboard`);
  copyBtn.onclick = (e) => {
    e.preventDefault();
    e.stopPropagation();
    navigator.clipboard.writeText(textToCopy());
    copyBtn.innerHTML = "✓ Copied";
    setTimeout(() => {
      copyBtn.innerHTML = label;
    }, 1500);
  };
  return copyBtn;
}

/** A closed section around `body`. `textOf(limit)` gives the K text, `prefix` precedes it. */
function treeSection({ className, title, name, prefix = "", textOf, body }) {
  const text = textOf(MAX_PREVIEW_CHARS);
  const preview = text.length > MAX_PREVIEW_CHARS ? `${text.slice(0, MAX_PREVIEW_CHARS)}...` : text;
  const summary = element("summary", {
    className: "k-tree-section-summary",
    innerHTML:
      `<span class="k-tree-arrow">▶</span> ` +
      `<span class="k-section-title">${title}</span> ` +
      `<span class="k-section-preview">${prefix}${escapeHtml(preview)}</span>`
  }, [copyButton(name, () => prefix + textOf())]);
  return element("details", { className: `k-tree-section ${className}`, open: false }, [summary, body]);
}

export function createOutputEntryElement({
  value,
  rawText,
  codecOutputs = [],
  timingText = null
}) {
  // Toolbar
  const treeBtn = button(
    "k-btn-mode active",
    `<span class="k-mode-icon">🌲</span> Tree`,
    "View structured Value & Pattern trees"
  );
  const rawBtn = button(
    "k-btn-mode",
    `<span class="k-mode-icon">📄</span> Raw`,
    "View raw K expression & pattern text"
  );
  const expandAllBtn = button("k-btn-action", "⊞ Expand", "Expand tree nodes");
  const collapseAllBtn = button("k-btn-action", "⊟ Collapse", "Reset trees to top 3 levels");
  const toolbar = element("div", { className: "k-output-toolbar" }, [
    element("div", { className: "k-mode-group" }, [treeBtn, rawBtn]),
    element("div", { className: "k-action-group" }, [expandAllBtn, collapseAllBtn])
  ]);

  // Tree view: the value, its pattern, codec outputs and timing, where present
  const sections = [{
    className: "k-tree-value-section",
    title: "🌲 Value",
    name: "value",
    textOf: (limit) => valueToK(value, limit),
    render: () => renderValueNode(value, 1, 3)
  }];
  if (value?.pattern) {
    sections.push({
      className: "k-tree-pat-section",
      title: "🌿 Pattern",
      name: "pattern",
      prefix: "?",
      textOf: (limit) => propertyListToFilter(value.pattern, "X", limit),
      render: () => renderPatternTree(value.pattern, 3)
    });
  }
  for (const section of sections) {
    section.body = element("div", { className: "k-tree-section-body" }, [section.render()]);
    section.details = treeSection(section);
  }

  const treeWrapper = element("div", { className: "k-tree-view" }, sections.map(({ details }) => details));
  if (codecOutputs.length > 0) {
    treeWrapper.appendChild(element("div", { className: "k-codecs-box" }, codecOutputs.map((textContent) =>
      element("div", { className: "k-codec-row", textContent }))));
  }
  if (timingText) {
    treeWrapper.appendChild(element("div", { className: "k-timing-row", textContent: timingText }));
  }

  // Raw text view
  const rawWrapper = element("div", { className: "k-raw-view" }, [
    element("pre", {
      className: "k-raw-pre",
      textContent: rawText.length > MAX_RAW_PRE_CHARS
        ? rawText.slice(0, MAX_RAW_PRE_CHARS) +
          `\n\n... [truncated, ${rawText.length - MAX_RAW_PRE_CHARS} more characters]`
        : rawText
    })
  ]);
  rawWrapper.style.display = "none";

  // Mode switching logic
  const showTree = (isTree) => {
    treeBtn.classList.toggle("active", isTree);
    rawBtn.classList.toggle("active", !isTree);
    rawWrapper.style.display = isTree ? "none" : "";
    for (const treeOnly of [treeWrapper, expandAllBtn, collapseAllBtn]) {
      treeOnly.style.display = isTree ? "" : "none";
    }
  };
  treeBtn.onclick = () => showTree(true);
  rawBtn.onclick = () => showTree(false);

  // Expand All / Collapse All logic
  const openAll = (selector) => treeWrapper.querySelectorAll(selector).forEach((details) => {
    details.open = true;
    details.dispatchEvent(new Event("toggle"));
  });
  expandAllBtn.onclick = () => {
    openAll("details");
    // Repeat once to expand lazily populated children
    setTimeout(() => openAll("details:not([open])"), 10);
  };

  collapseAllBtn.onclick = () => {
    for (const { details, body, render } of sections) {
      details.open = false;
      body.innerHTML = "";
      body.appendChild(render());
    }
  };

  return element("div", { className: "entry-line line-output k-entry-container" }, [toolbar, treeWrapper, rawWrapper]);
}
