// 謙進客戶上傳頁面
// 流程：
// 1. POST /api/batches 取得每個檔案的 Google 一次性續傳網址
// 2. 瀏覽器分段 PUT 到 Google（每檔各自的進度條）
// 3. POST /api/batches/complete {token} 通知後端（後端再向 Google 確認、寄信）
// 介面規格見 /mnt/project-files/backend/CLAUDE.md
(function () {
  'use strict';

  // 白名單（與 Trello「決定白名單檔案類型」卡片一致，不分大小寫）
  const ALLOWED_EXT = [
    'ai', 'cdr', 'eps', 'psd', 'indd',
    'pdf', 'docx', 'doc', 'xlsx', 'xls', 'pptx', 'ppt', 'txt', 'csv', 'rtf', 'odt', 'ods', 'odp',
    'htm',
    'jpg', 'jpeg', 'jfif', 'png', 'tif', 'tiff', 'gif', 'bmp', 'webp', 'heic', 'heif', 'svg',
    'rar', 'zip', '7z', 'tar', 'gz', 'tgz',
    'dwg', 'dxf',
    'mp4', 'mov', 'avi', 'mkv', 'wmv',
    'mp3', 'wav', 'm4a',
  ];
  const ALLOWED = new Set(ALLOWED_EXT);

  const CHUNK_SIZE = 8 * 1024 * 1024; // 8 MB，必須是 256 KB 的倍數（Google 規定）
  const PARALLEL = 2;                  // 同時上傳的檔案數
  const MAX_RETRY = 5;                 // 每一段失敗時最多重試次數
  const MAX_FILES = 50;                // 與後端 MAX_FILES_PER_BATCH 一致

  const MSG = {
    badType: '以下檔案格式不支援，已略過：',
    noName: '請填寫客戶名稱。',
    noFiles: '請選擇至少一個檔案。',
    tooFrequent: '上傳太頻繁，請稍後再試',
    noSpace: '目前無法上傳，請聯絡我們',
    generic: '上傳失敗，請稍後再試。若持續發生，請聯絡我們。',
    partial: '部分檔案上傳失敗，請按「開始上傳」重試，已傳的部分會接著傳。',
    leave: '檔案還在上傳中，確定要離開嗎？',
    dupName: '以下檔案與列表中的檔名相同（不分大小寫），已略過：',
    tooMany: `一次最多上傳 ${MAX_FILES} 個檔案，其餘已略過。`,
  };

  const $ = (id) => document.getElementById(id);
  const form = $('upload-form');
  const customer = $('customer');
  const dropzone = $('dropzone');
  const fileInput = $('file-input');
  const list = $('file-list');
  const message = $('message');
  const submitBtn = $('submit-btn');
  const clearBtn = $('clear-btn');
  const done = $('done');

  /** @type {{file: File, li: HTMLElement, state: 'ready'|'uploading'|'ok'|'err'}[]} */
  let items = [];
  let busy = false;

  $('types-list').textContent = '支援：' + ALLOWED_EXT.join('、');
  $('show-types').addEventListener('click', (e) => {
    e.stopPropagation();
    $('types-list').hidden = !$('types-list').hidden;
  });

  // ---------- 選檔 ----------
  function extOf(name) {
    const i = name.lastIndexOf('.');
    if (i <= 0 || i === name.length - 1) return '';
    return name.slice(i + 1).toLowerCase();
  }

  function formatSize(n) {
    if (n < 1024) return n + ' B';
    const u = ['KB', 'MB', 'GB', 'TB'];
    let i = -1;
    do { n /= 1024; i++; } while (n >= 1024 && i < u.length - 1);
    return n.toFixed(n < 10 ? 1 : 0) + ' ' + u[i];
  }

  function addFiles(fileList) {
    if (busy) return;
    const rejected = [];
    const dups = [];
    let over = false;
    for (const f of fileList) {
      if (!ALLOWED.has(extOf(f.name))) { rejected.push(f.name); continue; }
      if (f.size === 0) { rejected.push(f.name + '（空檔案）'); continue; }
      const same = items.find((it) => it.file.name.toLowerCase() === f.name.toLowerCase());
      if (same) {
        // 同一個檔案重選就靜靜略過；不同檔案但同名要提醒（後端規定同批檔名不可重複）
        if (!(same.file.size === f.size && same.file.lastModified === f.lastModified)) dups.push(f.name);
        continue;
      }
      if (items.length >= MAX_FILES) { over = true; continue; }
      items.push({ file: f, li: renderItem(f), state: 'ready' });
    }
    const msgs = [];
    if (rejected.length) msgs.push(MSG.badType + '\n' + rejected.join('\n'));
    if (dups.length) msgs.push(MSG.dupName + '\n' + dups.join('\n'));
    if (over) msgs.push(MSG.tooMany);
    if (msgs.length) showMessage(msgs.join('\n\n'));
    else hideMessage();
    refresh();
  }

  function renderItem(f) {
    const li = document.createElement('li');
    li.innerHTML =
      '<div class="row"><span class="name"></span><span class="size"></span>' +
      '<span class="status">等待上傳</span><button type="button" class="remove" aria-label="移除">×</button></div>' +
      '<div class="bar"><span></span></div>';
    li.querySelector('.name').textContent = f.name;
    li.querySelector('.name').title = f.name;
    li.querySelector('.size').textContent = formatSize(f.size);
    li.querySelector('.remove').addEventListener('click', () => {
      if (busy) return;
      items = items.filter((it) => it.li !== li);
      li.remove();
      refresh();
    });
    list.appendChild(li);
    return li;
  }

  function setProgress(item, loaded) {
    const pct = item.file.size ? Math.min(100, Math.floor((loaded / item.file.size) * 100)) : 100;
    item.li.querySelector('.bar > span').style.width = pct + '%';
    item.li.querySelector('.status').textContent = pct + '%';
  }

  function setState(item, state, text) {
    item.state = state;
    item.li.classList.toggle('ok', state === 'ok');
    item.li.classList.toggle('err', state === 'err');
    if (state === 'ok') item.li.querySelector('.bar > span').style.width = '100%';
    if (text) item.li.querySelector('.status').textContent = text;
  }

  function refresh() {
    const pending = items.filter((it) => it.state !== 'ok').length;
    submitBtn.disabled = busy || pending === 0;
    clearBtn.hidden = busy || items.length === 0;
    // 已開好批次但還沒傳完時鎖住客戶名稱，重試才會進同一個資料夾
    customer.disabled = busy || items.some((it) => it.upload && it.state !== 'ok');
    dropzone.classList.toggle('disabled', busy);
    list.querySelectorAll('.remove').forEach((b) => { b.hidden = busy; });
  }

  function showMessage(text) { message.textContent = text; message.hidden = false; }
  function hideMessage() { message.hidden = true; message.textContent = ''; }

  dropzone.addEventListener('click', () => { if (!busy) fileInput.click(); });
  dropzone.addEventListener('keydown', (e) => {
    if ((e.key === 'Enter' || e.key === ' ') && !busy) { e.preventDefault(); fileInput.click(); }
  });
  fileInput.addEventListener('change', () => { addFiles(fileInput.files); fileInput.value = ''; });
  ['dragenter', 'dragover'].forEach((t) => dropzone.addEventListener(t, (e) => {
    e.preventDefault(); if (!busy) dropzone.classList.add('drag');
  }));
  ['dragleave', 'drop'].forEach((t) => dropzone.addEventListener(t, (e) => {
    e.preventDefault(); dropzone.classList.remove('drag');
  }));
  dropzone.addEventListener('drop', (e) => { if (e.dataTransfer) addFiles(e.dataTransfer.files); });

  clearBtn.addEventListener('click', () => {
    items = []; list.innerHTML = ''; hideMessage(); refresh();
  });

  window.addEventListener('beforeunload', (e) => {
    if (busy) { e.preventDefault(); e.returnValue = MSG.leave; return MSG.leave; }
  });

  // ---------- 上傳 ----------
  class ApiError extends Error {
    constructor(status, msg) { super(msg); this.status = status; }
  }

  async function api(path, body) {
    let res;
    try {
      res = await fetch(path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
    } catch (e) {
      throw new ApiError(0, MSG.generic);
    }
    let data = null;
    try { data = await res.json(); } catch (e) { /* 無內容 */ }
    // 後端錯誤格式：{ error, message, ...附加資料 }
    if (res.status === 429) throw new ApiError(429, MSG.tooFrequent);
    if (res.status === 507) throw new ApiError(507, MSG.noSpace);
    if (data && data.error === 'file_type_not_allowed' && Array.isArray(data.rejected)) {
      const names = data.rejected.map((r) => (typeof r === 'string' ? r : r.name));
      throw new ApiError(res.status, '以下檔案格式不支援，請移除後再上傳：\n' + names.join('\n'));
    }
    if (!res.ok) {
      const backendMsg = res.status === 400 && data && typeof data.message === 'string' ? data.message : '';
      throw new ApiError(res.status, backendMsg || MSG.generic);
    }
    return data;
  }

  // 用 XHR 才能拿到上傳進度
  function putChunk(url, blob, start, total, onProgress) {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open('PUT', url);
      const end = start + blob.size - 1;
      if (blob.size > 0) xhr.setRequestHeader('Content-Range', `bytes ${start}-${end}/${total}`);
      xhr.upload.onprogress = (e) => onProgress(start + e.loaded);
      xhr.onload = () => resolve(xhr);
      xhr.onerror = () => reject(new Error('network'));
      xhr.ontimeout = () => reject(new Error('timeout'));
      xhr.send(blob);
    });
  }

  // 問 Google 目前收到多少（中斷後續傳用）
  function queryOffset(url, total) {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open('PUT', url);
      xhr.setRequestHeader('Content-Range', `bytes */${total}`);
      xhr.onload = () => resolve(xhr);
      xhr.onerror = () => reject(new Error('network'));
      xhr.send();
    });
  }

  function nextOffset(xhr) {
    const range = xhr.getResponseHeader('Range'); // 例如 "bytes=0-8388607"
    if (!range) return 0;
    const m = /bytes=0-(\d+)/.exec(range);
    return m ? Number(m[1]) + 1 : 0;
  }

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  const isGone = (status) => status === 404 || status === 410; // 上傳網址失效，只能重開一批

  // resume=true 時先問 Google 已收到多少（重試同一個網址用）
  async function uploadFile(item, uploadUrl, resume) {
    const file = item.file;
    const total = file.size;
    let offset = 0;
    let retry = 0;
    let needQuery = resume;
    setState(item, 'uploading', resume ? '接續上傳…' : '0%');

    while (true) {
      if (needQuery) {
        needQuery = false;
        try {
          const q = await queryOffset(uploadUrl, total);
          if (q.status === 200 || q.status === 201) return;
          if (isGone(q.status)) throw new Error('expired');
          if (q.status === 308) { offset = nextOffset(q); setProgress(item, offset); }
          else if (q.status >= 400 && q.status < 500 && q.status !== 408 && q.status !== 429) {
            throw new Error('http ' + q.status);
          } else throw new Error('retry-query');
        } catch (e) {
          if (e.message !== 'retry-query' && e.message !== 'network') throw e;
          if (++retry > MAX_RETRY) throw new Error('retry');
          item.li.querySelector('.status').textContent = '連線中斷，重試中…';
          await sleep(Math.min(30000, 1000 * 2 ** retry));
          needQuery = true;
          continue;
        }
      }

      const blob = file.slice(offset, Math.min(offset + CHUNK_SIZE, total));
      let xhr;
      try {
        xhr = await putChunk(uploadUrl, blob, offset, total, (n) => setProgress(item, n));
      } catch (e) {
        xhr = null;
      }

      if (xhr && (xhr.status === 200 || xhr.status === 201)) return;
      if (xhr && xhr.status === 308) {
        offset = nextOffset(xhr);
        retry = 0;
        setProgress(item, offset);
        continue;
      }
      if (xhr && isGone(xhr.status)) throw new Error('expired');
      if (xhr && xhr.status >= 400 && xhr.status < 500 && xhr.status !== 408 && xhr.status !== 429) {
        throw new Error('http ' + xhr.status);
      }

      // 網路中斷或 5xx：等一下再問 Google 收到多少，從那裡續傳
      if (++retry > MAX_RETRY) throw new Error('retry');
      item.li.querySelector('.status').textContent = '連線中斷，重試中…';
      await sleep(Math.min(30000, 1000 * 2 ** retry));
      needQuery = true;
    }
  }

  async function runPool(tasks, n) {
    let i = 0;
    async function worker() {
      while (i < tasks.length) { const t = tasks[i++]; await t(); }
    }
    await Promise.all(Array.from({ length: Math.min(n, tasks.length) }, worker));
  }

  // 後端 token 有效 24 小時、Google 上傳網址約一週；保守用 23 小時
  const UPLOAD_TTL = 23 * 60 * 60 * 1000;
  const usable = (it) => it.upload && Date.now() - it.upload.at < UPLOAD_TTL;

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    hideMessage();
    const name = customer.value.trim();
    if (!name) { showMessage(MSG.noName); customer.focus(); return; }
    const todo = items.filter((it) => it.state !== 'ok');
    if (!todo.length) { showMessage(MSG.noFiles); return; }

    busy = true; refresh();
    todo.forEach((it) => setState(it, 'ready', '準備中…'));

    try {
      // 失敗重試時沿用同一批（同一個資料夾、同一個上傳網址）；只有沒有網址或已失效的檔案才開新的一批
      const fresh = todo.filter((it) => !usable(it));
      if (fresh.length) {
        const batch = await api('/api/batches', {
          customerName: name,
          files: fresh.map((it) => ({
            name: it.file.name,
            size: it.file.size,
            mimeType: it.file.type || 'application/octet-stream',
          })),
        });
        // 後端回傳的 uploads 順序與送出的 files 相同；保險起見用檔名對應
        const urlByName = new Map(batch.uploads.map((u) => [u.name, u.uploadUrl]));
        const at = Date.now();
        fresh.forEach((it, idx) => {
          it.upload = { url: urlByName.get(it.file.name) || batch.uploads[idx].uploadUrl, token: batch.token, at, isNew: true };
        });
      }

      const okTokens = new Set();
      let okCount = 0;
      await runPool(todo.map((it) => async () => {
        const resume = !it.upload.isNew;
        it.upload.isNew = false;
        try {
          await uploadFile(it, it.upload.url, resume);
          setState(it, 'ok', '完成');
          okTokens.add(it.upload.token);
          okCount++;
        } catch (err) {
          if (err.message === 'expired') it.upload = null; // 下次重試會開新的一批
          setState(it, 'err', '失敗');
        }
      }), PARALLEL);

      // 通知後端（可重複呼叫，後端會去重複，不會多寄信）
      for (const token of okTokens) {
        try {
          await api('/api/batches/complete', { token });
        } catch (err) {
          // 檔案已在 Google，通知失敗不影響客戶
          console.warn('complete failed', err);
        }
      }

      if (okCount === todo.length) {
        form.hidden = true;
        done.hidden = false;
      } else {
        showMessage(MSG.partial);
      }
    } catch (err) {
      todo.forEach((it) => setState(it, 'ready', '等待上傳'));
      showMessage(err instanceof ApiError ? err.message : MSG.generic);
    } finally {
      busy = false; refresh();
    }
  });

  $('again-btn').addEventListener('click', () => {
    items = []; list.innerHTML = ''; hideMessage();
    done.hidden = true; form.hidden = false; refresh();
  });

  refresh();
})();
