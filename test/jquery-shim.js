/* globals global */
/**
 * Minimal jQuery/dom shim used by the Node tests. It implements only the
 * surface that js/MineSweeper.js touches (selector queries, class/attribute
 * mutation, delegated event handling and form values); it is NOT a general
 * purpose jQuery replacement and is never loaded by the browser page.
 */
'use strict';

// Split a selector on top-level commas only; commas inside attribute
// selectors such as [data-coord="4,4"] must not break the group apart.
function splitGroups(selector) {
  let groups = [];
  let depth = 0;
  let quote = null;
  let current = '';
  for (let ch of selector) {
    if (quote) {
      current += ch;
      if (ch === quote) {
        quote = null;
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
    } else if (ch === '[') {
      depth += 1;
      current += ch;
    } else if (ch === ']') {
      depth -= 1;
      current += ch;
    } else if (ch === ',' && depth === 0) {
      groups.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  if (current.trim()) {
    groups.push(current);
  }
  return groups;
}

function tokenizeSelector(selector) {
  let parts = [];
  let re = /([.#]?[a-zA-Z0-9_-]+|\[[^\]]+\]|:[a-zA-Z-]+(?:\([^)]*\))?)/g;
  let m;
  while ((m = re.exec(selector)) !== null) {
    parts.push(m[1]);
  }
  return parts;
}

function parseAttrs(attrString) {
  let attrs = {};
  let re = /([a-zA-Z_:-]+)(?:\s*=\s*("([^"]*)"|'([^']*)'|[^\s]+))?/g;
  let m;
  while ((m = re.exec(attrString)) !== null) {
    attrs[m[1]] =
      m[3] !== undefined ? m[3] : m[4] !== undefined ? m[4] : m[2] || '';
  }
  return attrs;
}

class El {
  constructor(tag) {
    this.tagName = (tag || 'div').toUpperCase();
    this.attrs = {};
    this.classes = new Set();
    this.children = [];
    this.parent = null;
    this.text = '';
    this.handlers = [];
    this.value = '';
    this.disabled = false;
    this.selected = false;
  }

  get className() {
    return Array.from(this.classes).join(' ');
  }

  attr(name, value) {
    if (value === undefined) {
      return name in this.attrs ? this.attrs[name] : undefined;
    }
    this.attrs[name] = String(value);
    if (name === 'class') {
      this.classes = new Set(value.split(/\s+/).filter(Boolean));
    }
    return this;
  }

  removeAttr(name) {
    delete this.attrs[name];
  }

  hasClass(name) {
    return this.classes.has(name);
  }

  addClass(names) {
    names
      .split(/\s+/)
      .filter(Boolean)
      .forEach((n) => this.classes.add(n));
    return this;
  }

  removeClass(names) {
    if (names === undefined) {
      this.classes.clear();
      return this;
    }
    names
      .split(/\s+/)
      .filter(Boolean)
      .forEach((n) => this.classes.delete(n));
    return this;
  }

  prop(name, value) {
    if (value === undefined) {
      return this[name];
    }
    this[name] = value;
    return this;
  }

  removeProp(name) {
    delete this[name];
  }

  val(value) {
    if (value === undefined) {
      if (this.tagName === 'SELECT') {
        let chosen = this.children.find((o) => o.selected);
        return chosen ? chosen.attrs.value : '';
      }
      if (this.tagName === 'OPTION') {
        return this.attrs.value;
      }
      return this.value;
    }
    if (this.tagName === 'SELECT') {
      this.children.forEach((o) => {
        o.selected = o.attrs.value === String(value);
      });
    }
    this.value = String(value);
    return this;
  }

  html(content) {
    if (content === undefined) {
      return this.children
        .map((c) => '<' + c.tagName.toLowerCase() + '>')
        .join('');
    }
    // The fixture root stands in for <body>; the ajax-loading node is a
    // sibling of #minesweeper and must survive the board's html('') reset,
    // exactly as it would in a real browser DOM.
    this.children = this.children.filter((c) => c.hasClass('ajax-loading'));
    this.children.forEach((c) => {
      c.parent = this;
    });
    this.text = '';
    if (typeof content === 'string' && content.length) {
      let parsed = parseHtml(content);
      parsed.forEach((c) => this.appendChild(c));
    }
    return this;
  }

  appendChild(child) {
    child.parent = this;
    this.children.push(child);
    return child;
  }

  append(content) {
    if (typeof content === 'string') {
      parseHtml(content).forEach((c) => this.appendChild(c));
    } else if (isEl(content)) {
      this.appendChild(content);
    } else if (isJQ(content)) {
      content.elements.forEach((c) => this.appendChild(c));
    }
    return this;
  }

  before(content) {
    let nodes = typeof content === 'string' ? parseHtml(content) : [content];
    if (!this.parent) {
      // Root fixture node has no parent; prepend instead so the element
      // remains queryable from the global root.
      nodes.forEach((node, i) => {
        node.parent = this;
        this.children.splice(i, 0, node);
      });
      return this;
    }
    let idx = this.parent.children.indexOf(this);
    nodes.forEach((node, i) => {
      node.parent = this.parent;
      this.parent.children.splice(idx + i, 0, node);
    });
    return this;
  }

  detach() {
    if (this.parent) {
      let idx = this.parent.children.indexOf(this);
      if (idx >= 0) {
        this.parent.children.splice(idx, 1);
      }
      this.parent = null;
    }
  }

  matches(selector) {
    if (!selector) {
      return true;
    }
    // Only the final compound segment constrains the candidate element;
    // ancestor segments (e.g. "li.cell" or ".row .unknown") are handled
    // by walking the whole tree, which is enough for this code base.
    let compound = selector.trim().split(/\s+/).pop();
    let tokens = tokenizeSelector(compound);
    for (let t of tokens) {
      if (t === '.') {
        // tolerate the source's malformed ".unknown.[data-x=n]" selectors
        continue;
      }
      if (t.charAt(0) === '.') {
        if (!this.hasClass(t.slice(1))) {
          return false;
        }
      } else if (t.charAt(0) === '#') {
        if (this.attrs.id !== t.slice(1)) {
          return false;
        }
      } else if (t.charAt(0) === '[') {
        let inner = t.slice(1, -1);
        let eq = inner.indexOf('=');
        if (eq >= 0) {
          let key = inner.slice(0, eq).trim();
          let expected = inner
            .slice(eq + 1)
            .trim()
            .replace(/^['"]|['"]$/g, '');
          if (this.attrs[key] !== expected) {
            return false;
          }
        } else if (!(inner.trim() in this.attrs)) {
          return false;
        }
      } else if (t.charAt(0) === ':') {
        if (t === ':selected') {
          if (!this.selected) {
            return false;
          }
        } else if (t === ':last') {
          // handled at the collection level; treat as match here
          continue;
        } else {
          return false;
        }
      } else if (this.tagName !== t.toUpperCase()) {
        return false;
      }
    }
    return true;
  }

  walk(fn) {
    fn(this);
    this.children.slice().forEach((c) => c.walk(fn));
  }
}

function parseHtml(html) {
  let roots = [];
  let stack = [];
  let voidTags = new Set(['img', 'input', 'br', 'hr', 'meta', 'link']);
  let re = /<(\/?)([a-zA-Z][a-zA-Z0-9-]*)((?:\s+[^\s=><]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+))?)*)\s*(\/?)>|([^<]+)/g;
  let m;
  while ((m = re.exec(html)) !== null) {
    if (m[5] !== undefined) {
      let text = m[5].trim();
      if (text && stack.length) {
        stack[stack.length - 1].text += text;
      }
      continue;
    }
    let isClose = m[1] === '/';
    let tag = m[2].toLowerCase();
    if (isClose) {
      for (let i = stack.length - 1; i >= 0; i--) {
        if (stack[i].tagName === tag.toUpperCase()) {
          stack.splice(i);
          break;
        }
      }
      continue;
    }
    let el = new El(tag);
    let attrs = parseAttrs(m[3] || '');
    Object.keys(attrs).forEach((k) => el.attr(k, attrs[k]));
    if (tag === 'option' && el.attrs.selected !== undefined) {
      el.selected = true;
    }
    let target = stack.length ? stack[stack.length - 1] : null;
    if (target) {
      target.appendChild(el);
    } else {
      roots.push(el);
    }
    if (tag === 'option' && stack.length) {
      let select = stack[stack.length - 1];
      if (
        select.tagName === 'SELECT' &&
        !select.children.some((o) => o.selected)
      ) {
        el.selected = true;
      }
    }
    if (!voidTags.has(tag) && m[4] !== '/') {
      stack.push(el);
    }
  }
  return roots;
}

function isJQ(v) {
  return v && typeof v === 'object' && Array.isArray(v.elements);
}

function isEl(v) {
  return (
    v && typeof v === 'object' && Array.isArray(v.children) && 'tagName' in v
  );
}

class JQ {
  constructor(elements) {
    this.elements = elements || [];
    this.length = this.elements.length;
  }

  each(fn) {
    this.elements.forEach((el, i) => fn.call(el, i, el));
    return this;
  }

  _first() {
    return this.elements[0];
  }

  find(selector) {
    let groups = splitGroups(selector);
    let out = [];
    let seen = new Set();
    groups.forEach((group) => {
      group = group.trim();
      this.elements.forEach((root) => {
        root.walk((el) => {
          if (el !== root && el.matches(group) && !seen.has(el)) {
            seen.add(el);
            out.push(el);
          }
        });
      });
    });
    if (/:last\b/.test(selector)) {
      out = out.length ? [out[out.length - 1]] : [];
    }
    return new JQ(out);
  }

  parent() {
    return new JQ(this.elements.map((e) => e.parent).filter(Boolean));
  }

  prev() {
    return new JQ(
      this.elements
        .map((e) => {
          if (!e.parent) {
            return null;
          }
          let i = e.parent.children.indexOf(e);
          return i > 0 ? e.parent.children[i - 1] : null;
        })
        .filter(Boolean)
    );
  }

  next() {
    return new JQ(
      this.elements
        .map((e) => {
          if (!e.parent) {
            return null;
          }
          let i = e.parent.children.indexOf(e);
          return i >= 0 && i < e.parent.children.length - 1
            ? e.parent.children[i + 1]
            : null;
        })
        .filter(Boolean)
    );
  }

  children(selector) {
    let out = [];
    this.elements.forEach((e) => {
      e.children.forEach((c) => {
        if (!selector || c.matches(selector)) {
          out.push(c);
        }
      });
    });
    return new JQ(out);
  }

  attr(name, value) {
    if (value === undefined) {
      let el = this._first();
      return el ? el.attr(name) : undefined;
    }
    this.elements.forEach((e) => e.attr(name, value));
    return this;
  }

  val(value) {
    if (value === undefined) {
      let el = this._first();
      return el ? el.val() : undefined;
    }
    this.elements.forEach((e) => e.val(value));
    return this;
  }

  prop(name, value) {
    if (value === undefined) {
      let el = this._first();
      return el ? el.prop(name) : undefined;
    }
    this.elements.forEach((e) => e.prop(name, value));
    return this;
  }

  removeProp(name) {
    this.elements.forEach((e) => e.removeProp(name));
    return this;
  }

  html(content) {
    if (content === undefined) {
      let el = this._first();
      return el ? el.html() : '';
    }
    this.elements.forEach((e) => e.html(content));
    return this;
  }

  append(content) {
    this.elements.forEach((e) => e.append(content));
    return this;
  }

  before(content) {
    this.elements.forEach((e) => e.before(content));
    return this;
  }

  addClass(names) {
    this.elements.forEach((e) => e.addClass(names));
    return this;
  }

  removeClass(names) {
    this.elements.forEach((e) => e.removeClass(names));
    return this;
  }

  hasClass(name) {
    return this.elements.some((e) => e.hasClass(name));
  }

  remove() {
    this.elements.forEach((e) => e.detach());
    return this;
  }

  show() {
    return this;
  }

  hide() {
    return this;
  }

  css() {
    return this;
  }

  on(eventName, selector, handler) {
    if (typeof selector === 'function') {
      handler = selector;
      selector = null;
    }
    this.elements.forEach((el) => {
      el.handlers.push({ eventName, selector, handler });
    });
    return this;
  }

  trigger(eventName, evOverride) {
    let ev = Object.assign(
      {
        type: eventName,
        target: this._first(),
        currentTarget: this._first(),
        which: 1,
        button: 0,
        buttons: 1,
        shiftKey: false,
        ctrlKey: false,
        preventDefault() {},
      },
      evOverride || {}
    );
    this.elements.forEach((start) => {
      // bubble from the target up to the bound element
      let chain = [];
      let node = isEl(ev.target) ? ev.target : start;
      while (node) {
        chain.push(node);
        if (node === start) {
          break;
        }
        node = node.parent;
      }
      chain.forEach((cur) => {
        start.handlers
          .filter((h) => h.eventName === eventName)
          .forEach((h) => {
            let localEv = Object.assign({}, ev, {
              target: isEl(ev.target) ? ev.target : cur,
              currentTarget: cur,
            });
            if (!h.selector) {
              h.handler(localEv);
            } else if (cur.matches(h.selector)) {
              h.handler(localEv);
            }
          });
      });
    });
    return this;
  }
}

let rootEl = new El('div');
rootEl.attr('id', 'minesweeper');
let readyQueue = [];

function jQuery(arg) {
  if (isJQ(arg)) {
    return arg;
  }
  if (isEl(arg)) {
    return new JQ([arg]);
  }
  if (typeof arg === 'function') {
    // $(fn) DOM-ready registration
    readyQueue.push(arg);
    return new JQ([]);
  }
  if (typeof arg === 'string') {
    if (arg.charAt(0) === '<') {
      return new JQ(parseHtml(arg));
    }
    let found = [];
    let seen = new Set();
    splitGroups(arg).forEach((group) => {
      group = group.trim();
      jQuery._root.walk((el) => {
        if (el.matches(group) && !seen.has(el)) {
          seen.add(el);
          found.push(el);
        }
      });
    });
    if (/:last\b/.test(arg)) {
      found = found.length ? [found[found.length - 1]] : [];
    }
    return new JQ(found);
  }
  return new JQ([]);
}

jQuery.extend = function (target) {
  for (let i = 1; i < arguments.length; i++) {
    let src = arguments[i];
    if (src) {
      Object.keys(src).forEach((k) => {
        target[k] = src[k];
      });
    }
  }
  return target;
};

jQuery._root = rootEl;
jQuery._reset = function () {
  rootEl = new El('div');
  rootEl.attr('id', 'minesweeper');
  jQuery._root = rootEl;
  readyQueue = [];
};
jQuery._runReady = function () {
  let queue = readyQueue.slice();
  readyQueue = [];
  queue.forEach((fn) => fn(jQuery));
};
jQuery.El = El;
jQuery.parseHtml = parseHtml;

module.exports = jQuery;
