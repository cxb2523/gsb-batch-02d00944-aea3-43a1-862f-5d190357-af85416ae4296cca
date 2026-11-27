const loadingScripts = Object.create(null);

const abortError = (url) => {
  const error = new Error(`Loading script was aborted: ${url}`);
  error.name = 'AbortError';
  return error;
};

const loadScript = (url, timeout = 15000) => {
  if (loadingScripts[url]) {
    const existing = loadingScripts[url];
    existing.consumers++;
    existing.promise.cancel = () => {
      if (!loadingScripts[url] || existing.settled) {
        return;
      }

      existing.consumers = Math.max(0, existing.consumers - 1);

      if (existing.consumers > 0) {
        return;
      }

      const entry = loadingScripts[url];
      delete loadingScripts[url];
      entry.settled = true;
      clearTimeout(entry.timer);
      entry.script.remove();
      entry.reject(abortError(url));
    };
    return existing.promise;
  }

  let resolve;
  let reject;
  const promise = new Promise((_resolve, _reject) => {
    resolve = _resolve;
    reject = _reject;
  });

  const entry = {
    promise,
    resolve,
    reject,
    timer: null,
    script: null,
    consumers: 1,
    settled: false,
  };

  const script = document.createElement('script');

  entry.timer = setTimeout(() => {
    if (!loadingScripts[url]) {
      return;
    }

    delete loadingScripts[url];
    entry.settled = true;
    script.remove();
    reject(new Error(`Timed out loading script: ${url}`));
  }, timeout);

  entry.script = script;
  script.src = url;
  script.async = true;

  script.onload = () => {
    if (!loadingScripts[url]) {
      return;
    }

    entry.settled = true;
    clearTimeout(entry.timer);
    resolve();
  };

  script.onerror = () => {
    if (!loadingScripts[url]) {
      return;
    }

    delete loadingScripts[url];
    entry.settled = true;
    clearTimeout(entry.timer);
    script.remove();
    reject(new Error(`Failed to load script: ${url}`));
  };

  loadingScripts[url] = entry;
  document.head.appendChild(script);

  // Per-consumer cancellation: only aborts the shared in-flight request once
  // every consumer for this URL has released it.
  promise.cancel = () => {
    if (!loadingScripts[url] || entry.settled) {
      return;
    }

    entry.consumers = Math.max(0, entry.consumers - 1);

    if (entry.consumers > 0) {
      return;
    }

    delete loadingScripts[url];
    entry.settled = true;
    clearTimeout(entry.timer);
    entry.script.remove();
    entry.reject(abortError(url));
  };

  return promise;
};

export default loadScript;
