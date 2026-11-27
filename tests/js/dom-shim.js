// Minimal browser DOM/document shim, just enough to execute the template
// inline scripts and web-tool-plugins.js under Node without a real browser.
'use strict';

function createElementStub(tagName, ownerDocument) {
  return {
    tagName,
    id: '',
    className: '',
    textContent: '',
    innerHTML: '',
    style: {},
    children: [],
    classList: {
      _classes: new Set(),
      add(...names) { names.forEach((n) => this._classes.add(n)); },
      remove(...names) { names.forEach((n) => this._classes.delete(n)); },
      contains(name) { return this._classes.has(name); },
    },
    appendChild(child) {
      this.children.push(child);
      if (child.id && ownerDocument) {
        ownerDocument.registerId(child.id, child);
      }
      return child;
    },
    querySelector(selector) {
      // Supports ':scope > #id' and '#id' lookups used by the plugins
      const idMatch = /#([\w-]+)/.exec(selector);
      if (!idMatch) return null;
      return this.children.find((child) => child.id === idMatch[1]) || null;
    },
    addEventListener() {},
  };
}

function createDocumentStub() {
  const elementsById = new Map();
  const document = {
    readyState: 'complete',
    hidden: false,
    body: null,
    createElement(tagName) {
      return createElementStub(tagName, document);
    },
    getElementById(id) {
      return elementsById.has(id) ? elementsById.get(id) : null;
    },
    registerId(id, element) {
      elementsById.set(id, element);
    },
    querySelector(selector) {
      const idMatch = /#([\w-]+)/.exec(selector);
      if (idMatch && elementsById.has(idMatch[1])) {
        return elementsById.get(idMatch[1]);
      }
      // Return a lightweight stub for elements the template queries during
      // startup (canvas, loading container, ...) which are irrelevant here.
      return createElementStub('div', document);
    },
    addEventListener() {},
    removeEventListener() {},
  };
  document.body = createElementStub('body', document);
  return document;
}

function createWindowStub(document) {
  const listeners = new Map();
  return {
    document,
    console,
    performance: { now: () => 0 },
    addEventListener(type, handler) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(handler);
    },
    removeEventListener(type, handler) {
      const handlers = listeners.get(type);
      if (handlers) {
        const index = handlers.indexOf(handler);
        if (index >= 0) handlers.splice(index, 1);
      }
    },
    listenerCount(type) {
      return listeners.has(type) ? listeners.get(type).length : 0;
    },
  };
}

// Extracts inline <script> blocks from an html template, skipping external
// src=... includes and the placeholder $GODOT_URL loader.
function extractInlineScripts(html) {
  const scripts = [];
  const regex = /<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/g;
  let match;
  while ((match = regex.exec(html)) !== null) {
    const block = match[1];
    if (block.trim().length > 0) {
      scripts.push(block);
    }
  }
  return scripts;
}

module.exports = {
  createDocumentStub,
  createWindowStub,
  createElementStub,
  extractInlineScripts,
};
