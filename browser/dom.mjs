/** Creates an element with DOM properties such as `className`, `textContent` or `onclick`, and child elements. */
export function element(tag, properties = {}, children = []) {
  const node = Object.assign(document.createElement(tag), properties);
  for (const child of children) node.appendChild(child);
  return node;
}

export function span(className, textContent) {
  return element("span", { className, textContent });
}

export function escapeHtml(str) {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}
