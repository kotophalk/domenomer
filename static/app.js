// ============================================
// Bulk DR Checker — App Logic
// ============================================

(function () {
  'use strict';

  // --- DOM Elements ---
  const domainsInput = document.getElementById('domains-input');
  const fileUpload = document.getElementById('file-upload');
  const domainCountEl = document.getElementById('domain-count');
  const checkBtn = document.getElementById('check-btn');

  const progressSection = document.getElementById('progress-section');
  const progressLabel = document.getElementById('progress-label');
  const progressCount = document.getElementById('progress-count');
  const progressBar = document.getElementById('progress-bar');
  const stopBtn = document.getElementById('stop-btn');

  const resultsSection = document.getElementById('results-section');
  const resultsBody = document.getElementById('results-body');
  const resultsSummary = document.getElementById('results-summary');
  const exportBtn = document.getElementById('export-btn');

  const filterMin = document.getElementById('filter-min');
  const filterMax = document.getElementById('filter-max');
  const filterLabel = document.getElementById('filter-label');
  const resultsTable = document.getElementById('results-table');
  const versionPicker = document.getElementById('version-picker');
  const versionCost = document.getElementById('version-cost');

  // --- Лимиты ---
  // Лимит Ahrefs (60 запросов/мин на ключ) держит сервер: он ставит запросы в общую
  // очередь и отдаёт 429 с Retry-After, если ждать слишком долго. Здесь — только
  // конкурентность и повторы; ответы из серверного кэша приходят мгновенно.
  const MAX_CONCURRENCY = 4;    // одновременных запросов в полёте (сервер допускает 6 на IP)
  const MAX_RETRIES = 5;        // повторов одного домена после 429
  const BACKOFF_BASE_MS = 2000; // если сервер не прислал Retry-After: 2с, 4с, 8с...
  const BACKOFF_MAX_MS = 60000;
  let maxDomains = 200;         // уточняется с сервера (/api/limits)

  // --- State ---
  const API_URL = '/api/dr';
  const maxDomainsEl = document.getElementById('max-domains');
  let results = [];
  let sortColumn = null;
  let sortDirection = 'asc';
  let isRunning = false;
  let pausedUntil = 0;   // глобальная пауза очереди после 429 (timestamp)
  let pauseTimer = null; // таймер обратного отсчёта паузы в UI
  let abortController = null; // «Стоп»: обрывает запросы в полёте и сон воркеров

  // --- Версии DR ---
  // Режим: 'compare' (DR3 и DR4 рядом + Δ), 'dr4' или 'dr3'. Каждая версия — отдельный
  // запрос к Ahrefs, поэтому сравнение вдвое дольше (если домена нет в серверном кэше).
  const MODES = {
    compare: { versions: ['dr3', 'dr4'], primary: 'dr4' },
    dr4: { versions: ['dr4'], primary: 'dr4' },
    dr3: { versions: ['dr3'], primary: 'dr3' },
  };
  const MODE_STORAGE_KEY = 'domenomer.drMode';
  let viewMode = 'compare';   // что показывает таблица
  let runVersions = [];       // какие версии запрашивал последний прогон

  // --- Helpers ---

  // Сон, который можно прервать через AbortSignal (для кнопки «Стоп»)
  function sleep(ms, signal) {
    return new Promise(resolve => {
      if (signal?.aborted) { resolve(); return; }
      const timer = setTimeout(done, ms);
      function done() {
        clearTimeout(timer);
        signal?.removeEventListener('abort', done);
        resolve();
      }
      signal?.addEventListener('abort', done, { once: true });
    });
  }

  function parseRetryAfter(value) {
    if (!value) return null;
    const seconds = Number(value);
    if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
    const date = Date.parse(value);
    return Number.isNaN(date) ? null : Math.max(0, date - Date.now());
  }

  function parseDomains(text) {
    return text
      .split(/[\n\r,;]+/)
      .map(d => d.trim().toLowerCase())
      .map(d => d.replace(/^https?:\/\//, '').replace(/\/.*$/, '').replace(/^www\./, ''))
      .filter(d => d.length > 0 && d.includes('.'));
  }

  function uniqueDomains(domains) {
    return [...new Set(domains)];
  }

  function selectedMode() {
    const checked = document.querySelector('input[name="dr-version"]:checked');
    return checked && MODES[checked.value] ? checked.value : 'compare';
  }

  function versionLabel(v) {
    return v.toUpperCase();
  }

  // Разница DR4 − DR3, без хвостов плавающей точки
  function calcDelta(r) {
    if (r.dr3 === null || r.dr4 === null) return null;
    return Math.round((r.dr4 - r.dr3) * 10) / 10;
  }

  function formatDelta(delta) {
    if (delta > 0) return `+${delta}`;
    if (delta < 0) return `\u2212${Math.abs(delta)}`;
    return '0';
  }

  function getDrClass(dr) {
    if (dr === null || dr === undefined) return '';
    if (dr >= 51) return 'dr-high';
    if (dr >= 21) return 'dr-mid';
    return 'dr-low';
  }



  function updateDomainCount() {
    const domains = uniqueDomains(parseDomains(domainsInput.value));
    const count = domains.length;
    if (count > maxDomains) {
      domainCountEl.textContent = `${count} ${pluralize(count, 'домен', 'домена', 'доменов')} — будут проверены первые ${maxDomains}`;
      domainCountEl.classList.add('over-limit');
    } else if (count > 0) {
      domainCountEl.textContent = `${count} ${pluralize(count, 'домен', 'домена', 'доменов')}`;
      domainCountEl.classList.remove('over-limit');
    } else {
      domainCountEl.textContent = '';
      domainCountEl.classList.remove('over-limit');
    }
  }

  async function loadLimits() {
    try {
      const resp = await fetch('/api/limits');
      if (!resp.ok) return;
      const data = await resp.json();
      if (Number.isInteger(data.max_domains) && data.max_domains > 0) {
        maxDomains = data.max_domains;
        if (maxDomainsEl) maxDomainsEl.textContent = String(maxDomains);
        updateDomainCount();
      }
    } catch (_) { /* останемся с значением по умолчанию */ }
  }

  function pluralize(n, one, few, many) {
    const mod10 = n % 10;
    const mod100 = n % 100;
    if (mod100 >= 11 && mod100 <= 19) return many;
    if (mod10 === 1) return one;
    if (mod10 >= 2 && mod10 <= 4) return few;
    return many;
  }

  // --- API ---

  async function fetchDR(domain, version, signal) {
    const url = `${API_URL}?target=${encodeURIComponent(domain)}&version=${version}`;
    const response = await fetch(url, { signal });

    if (!response.ok) {
      const text = await response.text().catch(() => '');
      let detail = text;
      try {
        const parsed = JSON.parse(text);
        if (typeof parsed.error === 'string') detail = parsed.error;
      } catch (_) { /* не JSON — оставляем как есть */ }
      const err = new Error(`HTTP ${response.status}${detail ? ': ' + detail.substring(0, 100) : ''}`);
      err.status = response.status;
      err.retryAfterMs = parseRetryAfter(response.headers.get('Retry-After'));
      throw err;
    }

    const data = await response.json();
    return data.domain_rating?.domain_rating ?? null;
  }

  // --- Check flow ---

  async function runCheck() {
    const domains = uniqueDomains(parseDomains(domainsInput.value));

    if (domains.length === 0) {
      domainsInput.focus();
      return;
    }
    if (domains.length > maxDomains) {
      domains.length = maxDomains; // остальные — следующим прогоном
    }

    const mode = selectedMode();
    const versions = MODES[mode].versions;
    viewMode = mode;
    runVersions = versions;
    applyViewMode();

    isRunning = true;
    checkBtn.disabled = true;
    versionPicker.disabled = true;
    stopBtn.disabled = false;
    stopBtn.classList.remove('hidden');
    results = [];
    pausedUntil = 0;
    clearInterval(pauseTimer);
    pauseTimer = null;
    abortController = new AbortController();
    const signal = abortController.signal;

    // Init results array
    domains.forEach((domain, i) => {
      results.push({
        index: i + 1,
        domain: domain,
        dr3: null,
        dr4: null,
        delta: null,
        status: 'pending',
        error: null,
        retries: 0,
      });
    });

    // Show progress
    progressSection.classList.remove('hidden');
    resultsSection.classList.remove('hidden');
    updateProgress(0, domains.length);
    renderTable();

    // Очередь: не более MAX_CONCURRENCY в полёте; при 429 — общая пауза для всех
    // воркеров (по Retry-After сервера) и повтор домена.
    let completed = 0;
    let nextIndex = 0;

    async function waitForSlot() {
      while (!signal.aborted) {
        const wait = pausedUntil - Date.now();
        if (wait <= 0) break;
        await sleep(wait, signal);
      }
    }

    // Одна версия DR для домена. true — значение получено; false — ошибка
    // (r.status = 'error') или остановка (r.status остаётся 'pending').
    async function checkVersion(r, version) {
      for (let attempt = 0; ; attempt++) {
        await waitForSlot();
        if (signal.aborted) return false;
        try {
          r[version] = await fetchDR(r.domain, version, signal);
          return true;
        } catch (err) {
          if (signal.aborted) return false;
          if (err.status === 429 && attempt < MAX_RETRIES) {
            const backoff = err.retryAfterMs != null
              ? Math.max(err.retryAfterMs, 1000)
              : Math.min(BACKOFF_BASE_MS * 2 ** attempt, BACKOFF_MAX_MS);
            pauseAll(backoff);
            r.retries++;
            renderTable();
            continue;
          }
          r.status = 'error';
          r.error = (versions.length > 1 ? `${versionLabel(version)}: ` : '')
            + (err.message || 'Неизвестная ошибка')
            + (attempt > 0 ? ` (повторов: ${attempt})` : '');
          return false;
        }
      }
    }

    // При остановке возвращается, оставив r.status === 'pending'
    async function checkOne(r) {
      for (const version of versions) {
        if (!(await checkVersion(r, version))) return;
      }
      r.delta = calcDelta(r);
      r.status = 'ok';
    }

    async function worker() {
      while (nextIndex < domains.length && !signal.aborted) {
        const r = results[nextIndex++];
        await checkOne(r);
        if (r.status === 'pending') break; // прервано кнопкой «Стоп»
        completed++;
        updateProgress(completed, domains.length);
        renderTable();
      }
    }

    const workerCount = Math.min(MAX_CONCURRENCY, domains.length);
    await Promise.all(Array.from({ length: workerCount }, worker));

    // Done (или остановлено)
    const stopped = signal.aborted;
    results.forEach(r => {
      if (r.status === 'pending') r.status = 'skipped';
    });
    clearInterval(pauseTimer);
    pauseTimer = null;
    pausedUntil = 0;
    abortController = null;
    progressLabel.textContent = stopped ? 'Остановлено' : 'Готово!';
    isRunning = false;
    checkBtn.disabled = false;
    versionPicker.disabled = false;
    stopBtn.classList.add('hidden');
    renderTable();
    renderSummary();
  }

  function stopCheck() {
    if (!isRunning || !abortController) return;
    stopBtn.disabled = true;
    progressLabel.textContent = 'Останавливаю...';
    abortController.abort();
  }

  function pauseAll(ms) {
    pausedUntil = Math.max(pausedUntil, Date.now() + ms);
    if (pauseTimer) return; // отсчёт уже идёт, он подхватит новый pausedUntil

    const tick = () => {
      const left = Math.ceil((pausedUntil - Date.now()) / 1000);
      if (left > 0 && isRunning) {
        progressLabel.textContent = `Ahrefs занят (лимит запросов) — повтор через ${left} с`;
      } else {
        clearInterval(pauseTimer);
        pauseTimer = null;
        if (isRunning) progressLabel.textContent = 'Проверка...';
      }
    };
    tick();
    pauseTimer = setInterval(tick, 250);
  }

  function updateProgress(done, total) {
    const pct = total > 0 ? (done / total) * 100 : 0;
    progressBar.style.width = `${pct}%`;
    progressCount.textContent = `${done} / ${total}`;
    if (done < total && Date.now() >= pausedUntil && !abortController?.signal.aborted) {
      progressLabel.textContent = 'Проверка...';
    }
  }

  // --- Rendering ---

  // Колонки, подпись фильтра и подсказка о цене сравнения — под текущий режим
  function applyViewMode() {
    resultsTable.dataset.mode = viewMode;
    filterLabel.textContent = `${versionLabel(MODES[viewMode].primary)} от`;
    if (sortColumn && !isColumnVisible(sortColumn)) sortColumn = null;
  }

  function isColumnVisible(column) {
    if (column === 'delta') return viewMode === 'compare';
    if (column === 'dr3' || column === 'dr4') return MODES[viewMode].versions.includes(column);
    return true;
  }

  function updateVersionCost() {
    versionCost.classList.toggle('hidden', selectedMode() !== 'compare');
  }

  // Фильтр «от/до» — по основной версии режима (в сравнении — по DR4)
  function getFilteredResults() {
    const key = MODES[viewMode].primary;
    const minDr = filterMin.value !== '' ? parseFloat(filterMin.value) : null;
    const maxDr = filterMax.value !== '' ? parseFloat(filterMax.value) : null;

    return results.filter(r => {
      const dr = r[key];
      if (dr === null) return true; // always show errors/pending
      if (minDr !== null && dr < minDr) return false;
      if (maxDr !== null && dr > maxDr) return false;
      return true;
    });
  }

  function getSortedResults(data) {
    if (!sortColumn) return data;

    const sorted = [...data];
    const dir = sortDirection === 'asc' ? 1 : -1;

    sorted.sort((a, b) => {
      let va, vb;

      switch (sortColumn) {
        case 'index':
          va = a.index; vb = b.index;
          break;
        case 'domain':
          va = a.domain; vb = b.domain;
          return dir * va.localeCompare(vb);
        case 'dr3':
        case 'dr4':
        case 'delta':
          // пустые значения — в конец при сортировке по возрастанию
          va = a[sortColumn] ?? -1000; vb = b[sortColumn] ?? -1000;
          break;
        case 'status':
          va = a.status; vb = b.status;
          return dir * va.localeCompare(vb);
        default:
          return 0;
      }

      return dir * (va - vb);
    });

    return sorted;
  }

  function renderTable() {
    const filtered = getFilteredResults();
    const sorted = getSortedResults(filtered);

    resultsBody.innerHTML = '';

    sorted.forEach((r, i) => {
      const tr = document.createElement('tr');
      tr.style.animationDelay = `${Math.min(i * 0.02, 0.5)}s`;

      // #
      const tdNum = document.createElement('td');
      tdNum.className = 'col-num';
      tdNum.textContent = r.index;

      // Domain
      const tdDomain = document.createElement('td');
      tdDomain.innerHTML = `<span class="domain-name">${escapeHtml(r.domain)}</span>`;

      // DR3, DR4 (лишняя колонка скрыта CSS по data-mode таблицы)
      const drCells = ['dr3', 'dr4'].map(version => {
        const td = document.createElement('td');
        td.className = `col-dr col-${version}`;
        const dr = r[version];
        if (dr !== null) {
          td.innerHTML = `<span class="dr-badge ${getDrClass(dr)}">${dr}</span>`;
        } else if (r.status === 'pending' && runVersions.includes(version)) {
          td.innerHTML = '<span class="spinner"></span>';
        } else {
          td.textContent = '—';
        }
        return td;
      });

      // Δ = DR4 − DR3
      const tdDelta = document.createElement('td');
      tdDelta.className = 'col-dr col-delta';
      if (r.delta !== null) {
        const cls = r.delta > 0 ? 'delta-up' : r.delta < 0 ? 'delta-down' : 'delta-zero';
        tdDelta.innerHTML = `<span class="delta ${cls}">${formatDelta(r.delta)}</span>`;
      } else {
        tdDelta.textContent = '—';
      }


      // Status
      const tdStatus = document.createElement('td');
      if (r.status === 'ok') {
        tdStatus.innerHTML = '<span class="status-ok">✓ OK</span>';
      } else if (r.status === 'error') {
        tdStatus.innerHTML = `<span class="status-error" title="${escapeHtml(r.error || '')}">✗ Ошибка</span>`;
      } else if (r.status === 'skipped') {
        tdStatus.innerHTML = '<span class="status-skipped" title="Проверка остановлена">— Не проверен</span>';
      } else if (r.retries > 0) {
        tdStatus.innerHTML = `<span class="status-pending" title="Повтор после 429">⏳ повтор ${r.retries}</span>`;
      } else {
        tdStatus.innerHTML = '<span class="status-pending">⏳</span>';
      }

      tr.append(tdNum, tdDomain, ...drCells, tdDelta, tdStatus);
      resultsBody.appendChild(tr);
    });

    // Update sort indicators
    document.querySelectorAll('#results-table thead th').forEach(th => {
      th.classList.remove('sorted-asc', 'sorted-desc');
      if (th.dataset.sort === sortColumn) {
        th.classList.add(sortDirection === 'asc' ? 'sorted-asc' : 'sorted-desc');
      }
    });
  }

  function average(values) {
    return values.length > 0 ? (values.reduce((a, b) => a + b, 0) / values.length).toFixed(1) : '—';
  }

  function renderSummary() {
    const total = results.length;
    const ok = results.filter(r => r.status === 'ok').length;
    const errors = results.filter(r => r.status === 'error').length;
    const skipped = results.filter(r => r.status === 'skipped').length;

    let drStats;
    if (viewMode === 'compare') {
      const dr3 = results.filter(r => r.dr3 !== null).map(r => r.dr3);
      const dr4 = results.filter(r => r.dr4 !== null).map(r => r.dr4);
      const deltas = results.filter(r => r.delta !== null).map(r => r.delta);
      const avgDelta = deltas.length > 0
        ? formatDelta(Math.round(deltas.reduce((a, b) => a + b, 0) / deltas.length * 10) / 10)
        : '—';
      drStats = `
      <span class="stat">Средний DR3 / DR4: <span class="stat-value">${average(dr3)} / ${average(dr4)}</span></span>
      <span class="stat">Средняя Δ: <span class="stat-value">${avgDelta}</span></span>
      <span class="stat">Вырос / упал: <span class="stat-value">${deltas.filter(d => d > 0).length} / ${deltas.filter(d => d < 0).length}</span></span>`;
    } else {
      const key = MODES[viewMode].primary;
      const label = versionLabel(key);
      const values = results.filter(r => r[key] !== null).map(r => r[key]);
      const maxDr = values.length > 0 ? Math.max(...values) : '—';
      const minDr = values.length > 0 ? Math.min(...values) : '—';
      drStats = `
      <span class="stat">Средний ${label}: <span class="stat-value">${average(values)}</span></span>
      <span class="stat">Мин / Макс: <span class="stat-value">${minDr} / ${maxDr}</span></span>`;
    }

    resultsSummary.innerHTML = `
      <span class="stat">Всего: <span class="stat-value">${total}</span></span>
      <span class="stat">Успешно: <span class="stat-value">${ok}</span></span>
      <span class="stat">Ошибок: <span class="stat-value">${errors}</span></span>
      ${skipped > 0 ? `<span class="stat">Не проверено: <span class="stat-value">${skipped}</span></span>` : ''}
      ${drStats}
    `;
  }

  function escapeHtml(str) {
    const div = document.createElement('div');
    div.textContent = str;
    return div.innerHTML;
  }

  // --- Sorting ---

  function handleSort(column) {
    if (sortColumn === column) {
      sortDirection = sortDirection === 'asc' ? 'desc' : 'asc';
    } else {
      sortColumn = column;
      sortDirection = 'asc';
    }
    renderTable();
  }

  // --- Export CSV ---

  function exportCsv() {
    const filtered = getFilteredResults();
    const sorted = getSortedResults(filtered);

    const versions = MODES[viewMode].versions;
    const compare = viewMode === 'compare';
    const headers = ['#', 'Domain', ...versions.map(versionLabel), ...(compare ? ['Delta'] : []), 'Status'];
    const rows = sorted.map(r => [
      r.index,
      r.domain,
      ...versions.map(v => (r[v] !== null ? r[v] : '')),
      ...(compare ? [r.delta !== null ? r.delta : ''] : []),
      r.status === 'ok' ? 'OK'
        : r.status === 'error' ? `Error: ${r.error || ''}`
        : r.status === 'skipped' ? 'Skipped'
        : 'Pending',
    ]);

    const csv = [headers, ...rows]
      .map(row => row.map(cell => `"${String(cell).replace(/"/g, '""')}"`).join(','))
      .join('\n');

    const bom = '\uFEFF'; // UTF-8 BOM for Excel
    const blob = new Blob([bom + csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);

    const a = document.createElement('a');
    a.href = url;
    const suffix = compare ? 'dr3-dr4' : viewMode;
    a.download = `dr-check-${suffix}-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();

    URL.revokeObjectURL(url);
  }

  // --- File Upload ---

  function handleFileUpload(e) {
    const file = e.target.files[0];
    if (!file) return;

    const reader = new FileReader();
    reader.onload = function (evt) {
      const text = evt.target.result;
      const existing = domainsInput.value.trim();
      domainsInput.value = existing ? existing + '\n' + text : text;
      updateDomainCount();
    };
    reader.readAsText(file);

    // Reset input so the same file can be selected again
    fileUpload.value = '';
  }

  // --- Event Listeners ---

  domainsInput.addEventListener('input', updateDomainCount);

  fileUpload.addEventListener('change', handleFileUpload);

  checkBtn.addEventListener('click', () => {
    if (!isRunning) runCheck();
  });

  stopBtn.addEventListener('click', stopCheck);

  // Esc — остановить проверку
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && isRunning) stopCheck();
  });

  // Sort headers
  document.querySelectorAll('#results-table thead th[data-sort]').forEach(th => {
    th.addEventListener('click', () => handleSort(th.dataset.sort));
  });

  // Filters
  filterMin.addEventListener('input', () => {
    renderTable();
    renderSummary();
  });

  filterMax.addEventListener('input', () => {
    renderTable();
    renderSummary();
  });

  exportBtn.addEventListener('click', exportCsv);

  // Версия DR: запоминаем выбор; если данные последнего прогона это позволяют
  // (например, из сравнения → только DR4), сразу перестраиваем таблицу без запросов.
  versionPicker.addEventListener('change', () => {
    const mode = selectedMode();
    try { localStorage.setItem(MODE_STORAGE_KEY, mode); } catch (_) { /* приватный режим */ }
    updateVersionCost();
    if (!isRunning && results.length > 0 && MODES[mode].versions.every(v => runVersions.includes(v))) {
      viewMode = mode;
      applyViewMode();
      renderTable();
      renderSummary();
    }
  });

  // Keyboard shortcut: Ctrl+Enter to check
  domainsInput.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
      e.preventDefault();
      if (!isRunning) runCheck();
    }
  });

  // --- Init ---
  try {
    const saved = localStorage.getItem(MODE_STORAGE_KEY);
    const input = saved && MODES[saved] && document.querySelector(`input[name="dr-version"][value="${saved}"]`);
    if (input) input.checked = true;
  } catch (_) { /* localStorage недоступен — остаётся режим по умолчанию */ }
  viewMode = selectedMode();
  applyViewMode();
  updateVersionCost();
  loadLimits();

})();
