/**
 * store.js - طبقة الحفظ والمزامنة للمنصة (الإصدار 4: سجل لكل وثيقة)
 *
 * لماذا: سابقاً كانت كل مجموعة محفوظة في وثيقة واحدة (totin_state/{name})، وحد الوثيقة
 * في Firestore 1 ميجا، فكانت تمتلئ ونضطر للأرشفة. وفي الجهاز كانت تُحفظ عدة نسخ في
 * localStorage (حده ~5 ميجا) فيمتلئ خاصة في الآيفون.
 *
 * البنية الجديدة:
 *  - كل سجل وثيقة مستقلة: totin_records/{مجموعة}__{معرّف}، فيها حقول السجل نفسه مع:
 *      _c   اسم المجموعة
 *      _mt  وقت آخر تعديل (ساعة الجهاز) — عند التعارض يفوز الأحدث
 *      _fm  وقت تعديل كل حقل؛ فجهازان يعدّلان حقلين مختلفين في نفس السجل لا يمسح أحدهما الآخر
 *      _srv وقت الخادم عند الحفظ — عليه تُبنى المزامنة الجزئية
 *      _deleted علامة حذف (لا حذف نهائي، حتى تعرفه بقية الأجهزة)
 *  - الكتابة للسجل المتغيّر فقط (وللحقول المتغيّرة منه فقط) داخل معاملة.
 *  - المزامنة الجزئية: كل جهاز يستمع فقط لما تغيّر بعد آخر مزامنة (where _srv > آخر وقت).
 *  - الجهاز الجديد لا يقرأ آلاف الوثائق: يقرأ "لقطة" مضغوطة (totin_snap) من بضع وثائق،
 *    ثم ما تغيّر بعدها فقط. اللقطة تُجدَّد تلقائياً من جهاز مدير/مشرف كل يومين.
 *  - النسخة المحلية في IndexedDB (سعة كبيرة)، وlocalStorage احتياط إن لم يتوفر.
 *
 * الانتقال الآمن من البنية القديمة (تلقائي، بلا تدخل من أحد):
 *  - إلى أن يكتمل النقل يعمل البرنامج بالطريقة القديمة كما هو (store-legacy.js).
 *  - أول جهاز بالإصدار الجديد ينسخ البيانات من totin_state إلى البنية الجديدة، بقفل يمنع
 *    جهازين من النقل معاً، وكل كتابة "إنشاء إن لم يوجد" فلا يُكتب فوق شيء أبداً.
 *  - بعد النسخ يُطابَق عدد ومحتوى كل سجل في كل مجموعة؛ ولا يتحول البرنامج للبنية الجديدة
 *    إلا إذا تطابق كل شيء. وإلا تبقى الطريقة القديمة وتُعاد المحاولة لاحقاً.
 *  - totin_state و totin_archive لا تُعدَّلان ولا تُحذفان أبداً (تبقيان نسخة احتياطية).
 *  - "جسر": أي جهاز ما زال بالإصدار القديم ويحفظ في totin_state بعد النقل، تُنقل تعديلاته
 *    تلقائياً وفوراً إلى البنية الجديدة، فلا يضيع شيء.
 */

window.store = (function () {
  const DYNAMIC = [
    "users",
    "groups",
    "schedules",
    "tasks",
    "attendanceRecords",
    "announcements",
    "notifications",
    "registrationRequests",
    "pendingProfileEdits",
    "studentPrograms",
    "studentPaths",
    "excuseRequests",
    "auditLog",
    "taskEvaluations",
    "appSettings",
    "gradeTotals",
    "gradeLog",
    "messages",
    "warnings",
    "contentItems",
    "parents",
    "programs",
    "levels",
    "books",
    "reminders",
  ];

  // مجموعات متجددة: يُبقى على الجهاز أحدث (max) فقط، والحذف منها تقليم لا يُرسل للسحابة
  const LOG_MAX = {
    notifications: 500,
    auditLog: 600,
    gradeLog: 1500,
    messages: 1000,
  };

  const REC = "totin_records"; // البنية الجديدة: سجل لكل وثيقة
  const META = "totin_meta"; // schema (حالة البنية) + migration (قفل النقل)
  const SNAP = "totin_snap"; // لقطات مضغوطة لتجهيز الأجهزة الجديدة بقراءات قليلة
  const OLD = "totin_state"; // البنية القديمة (للقراءة فقط بعد النقل)

  const META_KEYS = { _c: 1, _bm: 1, _fm: 1, _srv: 1 };
  // وقت الخادم مرتّب ومتّسق: كل ما حُفظ قبل آخر وقت رأيناه قد وصلنا فعلاً، فلا حاجة لهامش.
  // (الوقت يُقرّب للأسفل إلى الملّي ثانية، فما حُفظ في نفس الملّي ثانية يُقرأ مرة أخرى فقط)
  const DELTA_OVERLAP_MS = 0;
  const BRIDGE_OVERLAP_MS = 10 * 60 * 1000; // ساعات الأجهزة القديمة قد تختلف قليلاً
  // يتوقف الجسر بعد 7 أيام بلا أي حفظ من إصدار قديم. (الجهاز القديم حين يتحدّث ينقل
  // تعديلاته بنفسه عند التحويل، فلا يضيع شيء حتى بعد توقف الجسر)
  const BRIDGE_IDLE_STOP_MS = 7 * 24 * 60 * 60 * 1000;
  const COMMIT_CHUNK = 40;
  const MIGRATE_CHUNK = 100;
  const LEASE_MS = 4 * 60 * 1000;
  const SNAP_MAX_BYTES = 850 * 1000;
  const SNAP_EVERY_MS = 2 * 24 * 60 * 60 * 1000;
  const REBASE_AFTER_MS = 3 * 24 * 60 * 60 * 1000;
  const MAX_BAKS = 6;

  const IDB_NAME = "totin_local";
  const IDB_STORE = "kv";
  const STATE_KEY = "state_v4";
  const BAKS_KEY = "baks_v4";
  const LS_STATE = "totin_state_v4"; // احتياط إن لم يتوفر IndexedDB
  const LEGACY_LS = ["totin_db_v2", "totin_bak_v2", "totin_synced_v3"];

  let fs = null;
  let mode = null; // "legacy" | "v4"
  let legacy = null;
  let onChangeCb = null;
  let readyResolve;
  const readyPromise = new Promise((r) => (readyResolve = r));

  // ---------------------------------------------------------------
  // أدوات عامة
  // ---------------------------------------------------------------
  function arr(c) {
    if (!Array.isArray(window.db[c])) window.db[c] = [];
    return window.db[c];
  }
  function clone(x) {
    return x === undefined ? undefined : JSON.parse(JSON.stringify(x));
  }
  function itemKey(x) {
    const k = x && (x.id || x.studentId || x._k);
    return k === undefined || k === null || k === "" ? null : String(k);
  }
  function docId(c, k) {
    return c + "__" + encodeURIComponent(k);
  }
  function keyFromDocId(id, c) {
    try {
      return decodeURIComponent(id.slice(c.length + 2));
    } catch (e) {
      return id.slice(c.length + 2);
    }
  }
  function recRef(c, k) {
    return fs.collection(REC).doc(docId(c, k));
  }
  function serverTs() {
    return firebase.firestore.FieldValue.serverTimestamp();
  }
  function tsFromMs(ms) {
    return firebase.firestore.Timestamp.fromMillis(Math.max(0, Math.floor(ms)));
  }
  function msOf(v) {
    if (!v) return 0;
    if (typeof v === "number") return v;
    if (typeof v.toMillis === "function") return v.toMillis();
    if (typeof v.seconds === "number") return v.seconds * 1000 + Math.floor((v.nanoseconds || 0) / 1e6);
    return 0;
  }
  function deviceId() {
    let id = null;
    try {
      id = localStorage.getItem("totin_device_id");
      if (!id) {
        id = "dev_" + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
        localStorage.setItem("totin_device_id", id);
      }
    } catch (e) {
      id = id || "dev_" + Math.random().toString(36).slice(2, 10);
    }
    return id;
  }
  const DEVICE = deviceId();
  function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
  }

  // تسلسل ثابت الترتيب يتجاهل _mt وحقول المزامنة
  function stableStr(v, top) {
    if (v === null || typeof v !== "object") return JSON.stringify(v === undefined ? null : v);
    if (Array.isArray(v)) return "[" + v.map((x) => stableStr(x)).join(",") + "]";
    return (
      "{" +
      Object.keys(v)
        .filter((k) => v[k] !== undefined && !(top && (k === "_mt" || META_KEYS[k])))
        .sort()
        .map((k) => JSON.stringify(k) + ":" + stableStr(v[k]))
        .join(",") +
      "}"
    );
  }
  function sameContent(a, b) {
    return stableStr(a, true) === stableStr(b, true);
  }
  function hashStr(s) {
    let h = 0x811c9dc5;
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 0x01000193);
    }
    return (h >>> 0).toString(36) + s.length.toString(36);
  }
  // حقول السجل الفعلية (بدون _mt وحقول المزامنة)
  function fieldNames(o) {
    return Object.keys(o || {}).filter((k) => k !== "_mt" && k !== "_deleted" && !META_KEYS[k] && o[k] !== undefined);
  }
  // وثيقة سحابية ← سجل محلي
  function stripDoc(d) {
    const o = {};
    Object.keys(d || {}).forEach((k) => {
      if (!META_KEYS[k]) o[k] = d[k];
    });
    return o;
  }
  function tomb(mt) {
    return { _deleted: true, _mt: mt || 0 };
  }

  // ---------------------------------------------------------------
  // التخزين المحلي: IndexedDB (والاحتياط localStorage)
  // ---------------------------------------------------------------
  const idb = {
    db: null,
    open() {
      return new Promise((resolve) => {
        let done = false;
        const fin = (v) => {
          if (!done) {
            done = true;
            resolve(v);
          }
        };
        setTimeout(() => fin(false), 3000); // بعض المتصفحات تعلّق الفتح
        try {
          if (!window.indexedDB) return fin(false);
          const r = indexedDB.open(IDB_NAME, 1);
          r.onupgradeneeded = () => {
            try {
              r.result.createObjectStore(IDB_STORE);
            } catch (e) {}
          };
          r.onsuccess = () => {
            idb.db = r.result;
            fin(true);
          };
          r.onerror = () => fin(false);
          r.onblocked = () => fin(false);
        } catch (e) {
          fin(false);
        }
      });
    },
    get(k) {
      return new Promise((resolve) => {
        if (!idb.db) return resolve(undefined);
        try {
          const q = idb.db.transaction(IDB_STORE, "readonly").objectStore(IDB_STORE).get(k);
          q.onsuccess = () => resolve(q.result);
          q.onerror = () => resolve(undefined);
        } catch (e) {
          resolve(undefined);
        }
      });
    },
    set(k, v) {
      return new Promise((resolve) => {
        if (!idb.db) return resolve(false);
        try {
          const t = idb.db.transaction(IDB_STORE, "readwrite");
          t.objectStore(IDB_STORE).put(v, k);
          t.oncomplete = () => resolve(true);
          t.onerror = () => resolve(false);
          t.onabort = () => resolve(false);
        } catch (e) {
          resolve(false);
        }
      });
    },
    del(k) {
      return new Promise((resolve) => {
        if (!idb.db) return resolve(false);
        try {
          const t = idb.db.transaction(IDB_STORE, "readwrite");
          t.objectStore(IDB_STORE).delete(k);
          t.oncomplete = () => resolve(true);
          t.onerror = () => resolve(false);
        } catch (e) {
          resolve(false);
        }
      });
    },
  };

  // ---------------------------------------------------------------
  // حالة البنية الجديدة في الذاكرة
  // ---------------------------------------------------------------
  let base = {}; // c -> { key -> آخر نسخة مؤكدة من السحابة (أو علامة حذف) }
  let dirty = {}; // c -> { key -> تغيير معلّق }
  let cursor = 0; // أحدث _srv وصل (ms)
  let bridgeCursor = 0; // أحدث updatedAt من الوثائق القديمة عولج (ms)
  let migrationStartedAt = 0;
  let lastSyncAt = 0;
  let initialDone = false;
  let seq = 0;
  let m0Cache = null; // نسخة البيانات وقت النقل (للجسر)
  let schemaCache = null;
  let unsubDelta = null;
  let unsubBridge = null;
  let pendingLegacyBridge = null; // ما كان عند الطريقة القديمة وقت التحويل (يُطابَق بعد أول مزامنة)
  let initialWaiters = [];
  function whenInitialDone() {
    return initialDone ? Promise.resolve() : new Promise((r) => initialWaiters.push(r));
  }
  let unsubSchema = null;

  function dirtyOf(c) {
    if (!dirty[c]) dirty[c] = {};
    return dirty[c];
  }
  function baseOf(c) {
    if (!base[c]) base[c] = {};
    return base[c];
  }
  function pendingCount() {
    if (mode === "legacy" && legacy) return legacy.getSyncStatus().pending || 0;
    return Object.keys(dirty).reduce((n, c) => n + Object.keys(dirty[c]).length, 0);
  }

  // ---- الحفظ المحلي ----
  let persistTimer = null;
  let persistBusy = false;
  let persistAgain = false;
  let useLsFallback = false;

  function stateObj() {
    const live = {};
    DYNAMIC.forEach((c) => (live[c] = arr(c)));
    return {
      v: 4,
      live,
      base,
      dirty,
      cursor,
      bridgeCursor,
      migrationStartedAt,
      lastSyncAt,
      savedAt: Date.now(),
    };
  }

  async function persistNow() {
    if (mode !== "v4") return;
    if (persistBusy) {
      persistAgain = true;
      return;
    }
    persistBusy = true;
    try {
      const st = stateObj();
      let ok = false;
      if (idb.db && !useLsFallback) ok = await idb.set(STATE_KEY, st);
      if (!ok) {
        try {
          localStorage.setItem(LS_STATE, JSON.stringify(st));
          ok = true;
        } catch (e) {
          // لا مساحة: السحابة هي الأصل، ونعيد المحاولة مع الحفظ التالي
          console.warn("تعذّر الحفظ المحلي:", e && e.name);
        }
      }
    } finally {
      persistBusy = false;
      if (persistAgain) {
        persistAgain = false;
        persistSoon();
      }
    }
  }
  function persistSoon() {
    clearTimeout(persistTimer);
    persistTimer = setTimeout(persistNow, 150);
  }
  function flushPersistOnHide() {
    if (mode === "v4") {
      clearTimeout(persistTimer);
      persistNow();
    }
  }
  window.addEventListener("pagehide", flushPersistOnHide);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") flushPersistOnHide();
  });

  // ---- النسخ الاحتياطية على الجهاز (IndexedDB) ----
  let bakList = []; // [{ ts, users, key }]
  async function loadBakList() {
    const l = await idb.get(BAKS_KEY);
    bakList = Array.isArray(l) ? l : [];
  }
  async function rotateBackup() {
    if (!idb.db || mode !== "v4") return;
    const users = arr("users").length;
    const last = bakList[bakList.length - 1];
    if (last && last.users === users && Date.now() - (last.ts || 0) < 3600000) return;
    const ts = Date.now();
    const key = "bak_" + ts;
    const live = {};
    DYNAMIC.forEach((c) => (live[c] = arr(c)));
    if (!(await idb.set(key, { ts, users, data: live }))) return;
    bakList.push({ ts, users, key });
    while (bakList.length > MAX_BAKS) {
      const old = bakList.shift();
      await idb.del(old.key);
    }
    await idb.set(BAKS_KEY, bakList);
  }

  // ---------------------------------------------------------------
  // مؤشر الحفظ
  // ---------------------------------------------------------------
  let syncState = "saved";
  function setStatus(st) {
    syncState = st;
    try {
      window.dispatchEvent(new CustomEvent("totin:sync-status", { detail: { state: st, pending: pendingCount() } }));
    } catch (e) {}
  }
  let isReady = false;
  let notifyWhenReady = false;
  function notify() {
    if (!isReady) {
      notifyWhenReady = true; // لا نرسم قبل أن يكمل التطبيق تهيئته
      return;
    }
    if (typeof onChangeCb === "function") {
      try {
        onChangeCb();
      } catch (e) {
        console.warn(e);
      }
    }
  }
  let notifyTimer = null;
  function notifySoon() {
    clearTimeout(notifyTimer);
    notifyTimer = setTimeout(notify, 120);
  }

  // ---------------------------------------------------------------
  // السجل الظاهر = النسخة المؤكدة + التغيير المعلّق فوقها
  // ---------------------------------------------------------------
  function overlay(b, ch) {
    const o = b && !b._deleted ? clone(b) : {};
    if (!ch) return o;
    Object.keys(ch.set || {}).forEach((f) => (o[f] = clone(ch.set[f])));
    (ch.unset || []).forEach((f) => delete o[f]);
    o._mt = Math.max(o._mt || 0, ch.mt || 0);
    return o;
  }
  function replaceInPlace(target, src) {
    Object.keys(target).forEach((k) => {
      if (!(k in src)) delete target[k];
    });
    Object.assign(target, src);
    return target;
  }
  function liveIndex(c, k) {
    const a = arr(c);
    for (let i = 0; i < a.length; i++) if (itemKey(a[i]) === k) return i;
    return -1;
  }
  // يحدّث سجلاً واحداً في القائمة الظاهرة حسب النسخة المؤكدة والتغيير المعلّق
  function refreshLive(c, k) {
    const b = baseOf(c)[k];
    const ch = dirtyOf(c)[k];
    const idx = liveIndex(c, k);
    let want = null;
    if (ch && ch.kind === "delete") want = null;
    else if (ch && (ch.kind === "upsert" || ch.kind === "replace")) want = ch.kind === "replace" ? clone(ch.item) : overlay(b, ch);
    else if (b && !b._deleted) want = clone(b);
    if (!want) {
      if (idx > -1) arr(c).splice(idx, 1);
      return;
    }
    if (idx > -1) replaceInPlace(arr(c)[idx], want);
    else if (LOG_MAX[c]) arr(c).unshift(want);
    else arr(c).push(want);
  }
  function trimLog(c) {
    const max = LOG_MAX[c];
    if (!max) return;
    const a = arr(c);
    a.sort((x, y) => ((y && (y._mt || y.ts)) || 0) - ((x && (x._mt || x.ts)) || 0));
    if (a.length > max) a.length = max;
    const keep = new Set(a.map(itemKey));
    const b = baseOf(c);
    const d = dirtyOf(c);
    const keys = Object.keys(b);
    if (keys.length > max * 1.2) {
      keys.forEach((k) => {
        if (!keep.has(k) && !d[k]) delete b[k];
      });
    }
  }
  // بناء القائمة الظاهرة كاملة من النسخة المؤكدة (مع الحفاظ على الترتيب الحالي قدر الإمكان)
  function rebuildLive(c, orderKeys) {
    const b = baseOf(c);
    const d = dirtyOf(c);
    const order = [];
    const seen = new Set();
    const pushK = (k) => {
      if (k && !seen.has(k)) {
        seen.add(k);
        order.push(k);
      }
    };
    (orderKeys || arr(c).map(itemKey)).forEach(pushK);
    Object.keys(b).forEach(pushK);
    Object.keys(d).forEach(pushK);
    const out = [];
    order.forEach((k) => {
      const ch = d[k];
      const bi = b[k];
      if (ch && ch.kind === "delete") return;
      if (ch && ch.kind === "replace") return out.push(clone(ch.item));
      if (ch) return out.push(overlay(bi, ch));
      if (bi && !bi._deleted) out.push(clone(bi));
    });
    window.db[c] = out;
    if (LOG_MAX[c]) trimLog(c);
  }

  // ---------------------------------------------------------------
  // اكتشاف التغييرات المحلية (مقارنة بالنسخة المؤكدة)
  // ---------------------------------------------------------------
  function diffFields(b, item) {
    const set = {};
    const unset = [];
    const names = new Set(fieldNames(b).concat(fieldNames(item)));
    names.forEach((f) => {
      const inItem = item[f] !== undefined;
      const inBase = b[f] !== undefined;
      if (inItem && (!inBase || stableStr(b[f]) !== stableStr(item[f]))) set[f] = clone(item[f]);
      else if (!inItem && inBase) unset.push(f);
    });
    return Object.keys(set).length || unset.length ? { set, unset } : null;
  }

  function collectChanges(c) {
    const live = arr(c);
    const b = baseOf(c);
    const d = dirtyOf(c);
    const now = Date.now();
    const seen = new Set();
    live.forEach((item) => {
      if (!item || typeof item !== "object") return;
      let k = itemKey(item);
      if (!k) {
        item._k = "nk_" + now.toString(36) + Math.random().toString(36).slice(2, 7);
        k = item._k;
      }
      if (seen.has(k)) return; // تكرار نفس المعرّف: الأول هو المعتمد
      seen.add(k);
      const bi = b[k];
      let pend = d[k];
      // سجل عاد للقائمة بعد حذف لم يُرسل بعد: يُلغى الحذف
      if (pend && pend.kind === "delete") {
        delete d[k];
        pend = undefined;
      }
      if (bi && bi._deleted && !(pend && pend.kind === "replace")) return; // محذوف في السحابة
      if (pend && pend.kind === "replace") {
        if (!sameContent(pend.item, item)) {
          pend.item = clone(item);
          pend.mt = item._mt = Math.max(now, pend.mt);
          pend.seq = ++seq;
        }
        return;
      }
      if (!bi) {
        // سجل جديد
        if (pend && sameContent(overlay(null, pend), item)) return;
        const mt = pend ? Math.max(now, pend.mt) : item._mt && item._mt > 0 ? item._mt : now;
        item._mt = mt;
        const set = {};
        fieldNames(item).forEach((f) => (set[f] = clone(item[f])));
        d[k] = { kind: "upsert", create: true, set, unset: [], mt, seq: ++seq };
        return;
      }
      if (sameContent(bi, item)) {
        if (pend && pend.kind === "upsert") delete d[k];
        return;
      }
      if (pend && pend.kind === "upsert" && sameContent(overlay(bi, pend), item)) return; // لم يتغير شيء جديد
      const df = diffFields(bi, item);
      if (!df) return;
      let mt;
      if (pend) mt = Math.max(now, pend.mt || 0);
      else {
        const bmt = bi._mt || 0;
        // نسخة محلية أقدم من المؤكدة = نسخة قديمة لا تعديل: لا تُرسل
        if (item._mt && item._mt < bmt) return;
        mt = item._mt && item._mt > bmt ? item._mt : now;
      }
      item._mt = mt;
      d[k] = { kind: "upsert", set: df.set, unset: df.unset, mt, seq: ++seq };
    });
    // ما اختفى من القائمة = حذف (عدا السجلات المتجددة)
    Object.keys(d).forEach((k) => {
      if (!seen.has(k) && d[k].kind !== "delete" && !b[k]) delete d[k]; // أُنشئ ثم حُذف قبل الإرسال
    });
    if (LOG_MAX[c]) return;
    let allowDeletes = true;
    if (c === "users" && !window.__ALLOW_BULK_USER_DELETE) {
      const localStudents = live.filter((u) => u && u.role === "student").length;
      const baseStudents = Object.keys(b).filter((k) => b[k] && !b[k]._deleted && b[k].role === "student").length;
      if (baseStudents >= 4 && localStudents === 0) {
        console.warn("🛑 حماية: تجاهل حذف جماعي لحسابات الطلاب من نسخة قديمة.");
        allowDeletes = false;
      }
    }
    if (!allowDeletes) return;
    Object.keys(b).forEach((k) => {
      if (seen.has(k) || b[k]._deleted) return;
      if (d[k] && d[k].kind === "delete") return;
      d[k] = { kind: "delete", mt: now, seq: ++seq };
    });
  }

  function collectAll(names) {
    (names && names.length ? names : DYNAMIC).forEach((c) => {
      if (DYNAMIC.includes(c)) collectChanges(c);
    });
  }

  // ---------------------------------------------------------------
  // الإرسال: معاملة تقرأ السجلات ثم تدمج حقلاً حقلاً (الأحدث يفوز)
  // ---------------------------------------------------------------
  function fieldMt(ch, f) {
    return (ch.fmt && ch.fmt[f]) || ch.mt || 0;
  }

  // يحسب الوثيقة الناتجة؛ write = ما يُكتب (أو null إن لم يتغير شيء)، local = النسخة المؤكدة بعدها
  function mergeChange(c, cur, ch) {
    if (ch.kind === "replace") {
      const w = Object.assign(clone(ch.item), { _c: c, _mt: ch.mt, _bm: ch.mt, _fm: {}, _srv: serverTs() });
      delete w._deleted;
      return { write: w, local: stripDoc(w) };
    }
    if (ch.kind === "delete") {
      if (!cur || cur._deleted) return { write: null, local: cur ? stripDoc(cur) : tomb(ch.mt) };
      if ((cur._mt || 0) > ch.mt) return { write: null, local: stripDoc(cur) }; // عُدّل بعد الحذف في جهاز آخر
      const w = Object.assign({}, cur, { _deleted: true, _mt: ch.mt, _srv: serverTs(), _c: c });
      return { write: w, local: stripDoc(w) };
    }
    // upsert
    if (cur && cur._deleted) return { write: null, local: stripDoc(cur) }; // الحذف نهائي للتعديلات
    if (!cur) {
      const w = Object.assign(clone(ch.set), { _c: c, _mt: ch.mt, _bm: ch.mt, _fm: {}, _srv: serverTs() });
      delete w._deleted;
      return { write: w, local: stripDoc(w) };
    }
    const fm = Object.assign({}, cur._fm || {});
    const bm = cur._bm || cur._mt || 0;
    const out = Object.assign({}, cur);
    let changed = false;
    let maxMt = cur._mt || 0;
    Object.keys(ch.set || {}).forEach((f) => {
      const fmt = fieldMt(ch, f);
      const curMt = fm[f] !== undefined ? fm[f] : bm;
      if (curMt > fmt) return; // تعديل أحدث لهذا الحقل من جهاز آخر
      if (stableStr(out[f]) === stableStr(ch.set[f])) return;
      out[f] = clone(ch.set[f]);
      fm[f] = fmt;
      if (fmt > maxMt) maxMt = fmt;
      changed = true;
    });
    (ch.unset || []).forEach((f) => {
      const fmt = fieldMt(ch, f);
      const curMt = fm[f] !== undefined ? fm[f] : bm;
      if (curMt > fmt || out[f] === undefined) return;
      delete out[f];
      fm[f] = fmt;
      if (fmt > maxMt) maxMt = fmt;
      changed = true;
    });
    if (!changed) return { write: null, local: stripDoc(cur) };
    out._fm = fm;
    out._mt = maxMt;
    out._c = c;
    out._srv = serverTs();
    return { write: out, local: stripDoc(out) };
  }

  async function commitEntries(entries) {
    return fs.runTransaction(async (tx) => {
      const snaps = await Promise.all(entries.map((e) => tx.get(recRef(e.c, e.k))));
      return entries.map((e, i) => {
        const s = snaps[i];
        const cur = s.exists ? s.data() : null;
        const r = mergeChange(e.c, cur, e.ch);
        if (r.write) tx.set(recRef(e.c, e.k), r.write);
        return r.local;
      });
    });
  }

  function applyConfirmed(c, k, local, ch) {
    const b = baseOf(c);
    b[k] = local && local._deleted ? tomb(local._mt) : local;
    const d = dirtyOf(c);
    if (d[k] && d[k].seq === ch.seq) delete d[k];
    refreshLive(c, k);
  }

  let flushing = false;
  let flushAgain = false;
  let retryTimer = null;
  let retryDelay = 3000;

  function scheduleFlush() {
    if (mode !== "v4") return;
    if (!fs) {
      if (pendingCount()) setStatus("pending");
      return;
    }
    if (flushing) {
      flushAgain = true;
      return;
    }
    clearTimeout(retryTimer);
    flush();
  }

  async function flush() {
    flushing = true;
    flushAgain = false;
    const entries = [];
    Object.keys(dirty).forEach((c) =>
      Object.keys(dirty[c]).forEach((k) => {
        const ch = dirty[c][k];
        if (!ch.bad) entries.push({ c, k, ch });
      }),
    );
    if (!entries.length) {
      flushing = false;
      setStatus(pendingCount() ? "error" : "saved");
      return;
    }
    setStatus("saving");
    let failed = false;
    const touched = new Set();
    for (let i = 0; i < entries.length; i += COMMIT_CHUNK) {
      const part = entries.slice(i, i + COMMIT_CHUNK);
      try {
        const outs = await commitEntries(part);
        part.forEach((e, j) => {
          applyConfirmed(e.c, e.k, outs[j], e.ch);
          touched.add(e.c);
        });
      } catch (err) {
        const code = err && err.code;
        if (code === "invalid-argument" && part.length > 1) {
          // سجل واحد فيه بيانات غير صالحة: نرسل واحداً واحداً حتى لا يوقف البقية
          for (const e of part) {
            try {
              const outs = await commitEntries([e]);
              applyConfirmed(e.c, e.k, outs[0], e.ch);
              touched.add(e.c);
            } catch (e2) {
              if (e2 && e2.code === "invalid-argument") e.ch.bad = true;
              else failed = true;
              console.warn("تعذّر حفظ سجل (" + e.c + "/" + e.k + "):", e2 && (e2.code || e2.message));
            }
          }
          continue;
        }
        if (code === "invalid-argument") e0Bad(part);
        failed = true;
        console.warn("تعذر الحفظ السحابي:", code || (err && err.message));
        break;
      }
    }
    persistSoon();
    flushing = false;
    if (touched.has("notifications")) {
      try {
        window.dispatchEvent(new CustomEvent("totin:cloud-saved", { detail: { name: "notifications" } }));
      } catch (e) {}
    }
    if (failed) {
      setStatus("error");
      clearTimeout(retryTimer);
      retryTimer = setTimeout(scheduleFlush, retryDelay);
      retryDelay = Math.min(retryDelay * 2, 60000);
      return;
    }
    retryDelay = 3000;
    if (flushAgain || countSendable() > 0) {
      flush();
      return;
    }
    if (touched.size) notifySoon();
    setStatus(pendingCount() ? "error" : "saved");
  }
  function e0Bad(part) {
    part.forEach((e) => (e.ch.bad = true));
  }
  function countSendable() {
    let n = 0;
    Object.keys(dirty).forEach((c) => Object.keys(dirty[c]).forEach((k) => !dirty[c][k].bad && n++));
    return n;
  }

  window.addEventListener("online", () => {
    retryDelay = 3000;
    if (mode === "v4") scheduleFlush();
  });

  // ---------------------------------------------------------------
  // الاستماع: ما تغيّر فقط منذ آخر مزامنة
  // ---------------------------------------------------------------
  function applyRemote(c, k, data) {
    const local = stripDoc(data);
    const b = baseOf(c);
    const prev = b[k];
    if (local._deleted) {
      if (prev && prev._deleted && (prev._mt || 0) >= (local._mt || 0)) return false;
      b[k] = tomb(local._mt);
      const d = dirtyOf(c);
      if (d[k] && d[k].kind !== "replace") delete d[k]; // الحذف يفوز على التعديل المعلّق
      refreshLive(c, k);
      return true;
    }
    if (prev && !prev._deleted && (prev._mt || 0) === (local._mt || 0) && sameContent(prev, local)) return false;
    b[k] = local;
    refreshLive(c, k);
    return true;
  }

  function onDelta(qs) {
    if (mode !== "v4") return;
    let changed = false;
    let maxSrv = cursor;
    const colls = new Set();
    qs.docChanges().forEach((chg) => {
      if (chg.type === "removed") return;
      const doc = chg.doc;
      if (doc.metadata && doc.metadata.hasPendingWrites) return;
      const data = doc.data() || {};
      const s = msOf(data._srv);
      if (s > maxSrv) maxSrv = s;
      const c = data._c;
      if (!DYNAMIC.includes(c)) return;
      const k = keyFromDocId(doc.id, c);
      if (applyRemote(c, k, data)) {
        changed = true;
        colls.add(c);
      }
    });
    colls.forEach((c) => LOG_MAX[c] && trimLog(c));
    if (maxSrv > cursor) cursor = maxSrv;
    if (!qs.metadata || !qs.metadata.fromCache) lastSyncAt = Date.now();
    if (!initialDone && !(qs.metadata && qs.metadata.fromCache)) {
      initialDone = true;
      // ما حفظته الطريقة القديمة ولم يصل للبنية الجديدة: يُطابق الآن بعد وصول أحدث نسخة
      if (pendingLegacyBridge) {
        const lb = pendingLegacyBridge;
        pendingLegacyBridge = null;
        bridgeQueue = bridgeQueue.then(async () => {
          if (!(await ensureM0())) return;
          let n = 0;
          DYNAMIC.forEach((c) => (n += bridgeItems(c, lb[c])));
          if (n) {
            console.info("نُقل " + n + " تعديل من الطريقة القديمة");
            scheduleFlush();
            notifySoon();
          }
        });
      }
      firstSyncTasks();
      changed = true;
      initialWaiters.splice(0).forEach((r) => r());
    }
    persistSoon();
    if (changed) notifySoon();
  }

  function firstSyncTasks() {
    ensureAdmin();
    ensureAppSettings();
    collectAll(["users", "appSettings"]);
    scheduleFlush();
    rotateBackup();
  }

  function startDelta() {
    if (unsubDelta) {
      try {
        unsubDelta();
      } catch (e) {}
    }
    const from = Math.max(0, cursor - DELTA_OVERLAP_MS);
    unsubDelta = fs
      .collection(REC)
      .where("_srv", ">", tsFromMs(from))
      .onSnapshot(onDelta, (err) => {
        console.warn("انقطع الاستماع للتغييرات، ستُعاد المحاولة:", err && err.code);
        setStatus("offline");
        unsubDelta = null;
        setTimeout(() => mode === "v4" && !unsubDelta && startDelta(), 30000);
      });
  }

  // ---------------------------------------------------------------
  // الجسر: ما تحفظه الأجهزة القديمة في totin_state بعد النقل يُنقل للبنية الجديدة
  // ---------------------------------------------------------------
  function keylessKey(item) {
    return "nk_" + hashStr(stableStr(item, true));
  }

  // يقارن سجلات بالشكل القديم بنسختها وقت النقل، ويحوّل ما تغيّر إلى تغييرات معلّقة
  function bridgeItems(c, items) {
    if (!m0Cache || !Array.isArray(items)) return 0;
    const m = m0Cache[c] || {};
    const b = baseOf(c);
    const d = dirtyOf(c);
    let n = 0;
    items.forEach((item) => {
      if (!item || typeof item !== "object") return;
      let k = itemKey(item);
      if (!k) {
        k = keylessKey(item);
        if (m[k]) return;
        item = Object.assign({}, item, { _k: k });
      }
      const mi = m[k];
      const bi = b[k];
      const mt = item._mt || 0;
      if (item._deleted) {
        if (!mi || mi._deleted || (bi && bi._deleted)) return;
        if (mt <= (mi._mt || 0)) return;
        if (d[k] && d[k].kind === "delete") return;
        d[k] = { kind: "delete", mt, seq: ++seq };
        refreshLive(c, k);
        n++;
        return;
      }
      if (bi && bi._deleted) return;
      let change;
      if (!mi) {
        if (bi && sameContent(bi, item)) return;
        const set = {};
        fieldNames(item).forEach((f) => (set[f] = clone(item[f])));
        change = { set, unset: [] };
      } else {
        if (mt <= (mi._mt || 0)) return;
        change = diffFields(mi, item);
        if (!change) return;
      }
      // لا داعي إن كانت النسخة المؤكدة الحالية تحوي هذه القيم أصلاً
      if (bi) {
        const after = overlay(bi, Object.assign({ mt }, change));
        if (sameContent(after, bi)) return;
      }
      const pend = d[k];
      const fmt = {};
      Object.keys(change.set).forEach((f) => (fmt[f] = mt));
      change.unset.forEach((f) => (fmt[f] = mt));
      if (pend && pend.kind === "upsert") {
        // تغيير محلي معلّق لنفس السجل: نضيف حقول الجسر التي لم يلمسها
        pend.fmt = pend.fmt || {};
        Object.keys(change.set).forEach((f) => {
          if (!(f in pend.set)) {
            pend.set[f] = change.set[f];
            pend.fmt[f] = mt;
          }
        });
        change.unset.forEach((f) => {
          if (!(f in pend.set) && pend.unset.indexOf(f) < 0) {
            pend.unset.push(f);
            pend.fmt[f] = mt;
          }
        });
        Object.keys(pend.set).forEach((f) => pend.fmt[f] === undefined && (pend.fmt[f] = pend.mt));
        pend.unset.forEach((f) => pend.fmt[f] === undefined && (pend.fmt[f] = pend.mt));
        pend.mt = Math.max(pend.mt, mt);
        pend.seq = ++seq;
      } else if (!pend) {
        d[k] = { kind: "upsert", create: !bi, set: change.set, unset: change.unset, mt, fmt, seq: ++seq };
      } else return;
      refreshLive(c, k);
      n++;
    });
    return n;
  }

  let bridgeQueue = Promise.resolve();
  function onBridge(qs) {
    if (mode !== "v4") return;
    const docs = [];
    qs.docChanges().forEach((chg) => {
      if (chg.type !== "removed") docs.push(chg.doc);
    });
    if (!docs.length) return;
    bridgeQueue = bridgeQueue.then(async () => {
      await whenInitialDone(); // نطابق مع أحدث نسخة فقط (لا قراءات زائدة)
      if (!(await ensureM0())) return;
      let n = 0;
      let maxU = bridgeCursor;
      docs.forEach((doc) => {
        const data = doc.data() || {};
        const u = typeof data.updatedAt === "number" ? data.updatedAt : 0;
        if (u > maxU && u <= Date.now() + 5 * 60000) maxU = u;
        if (DYNAMIC.includes(doc.id) && Array.isArray(data.items)) n += bridgeItems(doc.id, data.items);
      });
      if (maxU > bridgeCursor) bridgeCursor = maxU;
      persistSoon();
      if (n) {
        console.info("الجسر: " + n + " تعديل من إصدار قديم نُقل للبنية الجديدة");
        scheduleFlush();
        notifySoon();
      }
    });
  }

  function startBridge() {
    if (unsubBridge) {
      try {
        unsubBridge();
      } catch (e) {}
      unsubBridge = null;
    }
    const lastOld = Math.max(bridgeCursor || 0, migrationStartedAt || 0);
    if (lastOld && Date.now() - lastOld > BRIDGE_IDLE_STOP_MS) return; // لا أجهزة قديمة منذ أسبوع
    const from = Math.max(0, (bridgeCursor || migrationStartedAt) - BRIDGE_OVERLAP_MS);
    unsubBridge = fs
      .collection(OLD)
      .where("updatedAt", ">", from)
      .onSnapshot(onBridge, (err) => {
        console.warn("انقطع الجسر، ستُعاد المحاولة:", err && err.code);
        unsubBridge = null;
        setTimeout(() => mode === "v4" && !unsubBridge && startBridge(), 30000);
      });
  }

  // ---------------------------------------------------------------
  // اللقطات المضغوطة (totin_snap): بضع وثائق تحوي كل البيانات
  // ---------------------------------------------------------------
  async function getSchema() {
    const s = await fs.collection(META).doc("schema").get();
    schemaCache = s.exists ? s.data() : null;
    return schemaCache;
  }

  // يكتب نسخة {c: {key: item}} في وثائق (كل وثيقة نص JSON لا يتجاوز ~850 كيلوبايت)
  async function writeChunks(slot, data) {
    const buildId = slot + "_" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    const enc = new TextEncoder();
    const chunks = [];
    let cur = {};
    let bytes = 2;
    DYNAMIC.forEach((c) => {
      const m = data[c] || {};
      Object.keys(m).forEach((k) => {
        const piece = JSON.stringify([k, m[k]]);
        const pb = enc.encode(piece).length + 8;
        if (bytes + pb > SNAP_MAX_BYTES && bytes > 2) {
          chunks.push(cur);
          cur = {};
          bytes = 2;
        }
        (cur[c] = cur[c] || []).push([k, m[k]]);
        bytes += pb;
      });
    });
    chunks.push(cur);
    const ids = [];
    for (let i = 0; i < chunks.length; i++) {
      const id = slot + "_" + i;
      await fs.collection(SNAP).doc(id).set({ buildId, n: i, total: chunks.length, json: JSON.stringify(chunks[i]) });
      ids.push(id);
    }
    return { buildId, chunks: ids };
  }

  async function loadChunks(info) {
    if (!info || !Array.isArray(info.chunks)) throw new Error("no-snapshot");
    const out = {};
    const order = {};
    for (const id of info.chunks) {
      const d = await fs.collection(SNAP).doc(id).get();
      const data = d.exists ? d.data() : null;
      if (!data || data.buildId !== info.buildId) {
        const e = new Error("snapshot-changed");
        e.code = "snapshot-changed";
        throw e;
      }
      const part = JSON.parse(data.json || "{}");
      Object.keys(part).forEach((c) => {
        const m = (out[c] = out[c] || {});
        const o = (order[c] = order[c] || []);
        part[c].forEach(([k, item]) => {
          m[k] = item;
          o.push(k);
        });
      });
    }
    return { data: out, order };
  }

  async function loadSnapshot() {
    for (let attempt = 0; attempt < 4; attempt++) {
      const schema = await getSchema();
      if (!schema || schema.status !== "done" || !schema.snap) throw new Error("no-schema");
      try {
        const r = await loadChunks(schema.snap);
        return { schema, data: r.data, order: r.order, at: msOf(schema.snap.at) };
      } catch (e) {
        if (!(e && e.code === "snapshot-changed")) throw e;
        await sleep(1500);
      }
    }
    throw new Error("snapshot-unstable");
  }

  async function ensureM0() {
    if (m0Cache) return true;
    try {
      const schema = schemaCache && schemaCache.m0 ? schemaCache : await getSchema();
      if (!schema || !schema.m0) return false;
      m0Cache = (await loadChunks(schema.m0)).data;
      return true;
    } catch (e) {
      console.warn("تعذّر تحميل نسخة النقل للجسر:", e && (e.code || e.message));
      return false;
    }
  }

  // تجديد اللقطة (جهاز مدير أو مشرف، مرة كل يومين تقريباً) — يقلل قراءات الأجهزة الجديدة
  let maintainedThisSession = false;
  async function maintain(opts) {
    const force = opts && opts.force;
    if (mode !== "v4" || !fs || !initialDone || (maintainedThisSession && !force)) return false;
    if (pendingCount() && !force) return false;
    maintainedThisSession = true;
    try {
      const schema = await getSchema();
      if (!schema || schema.status !== "done") return false;
      const snap = schema.snap || {};
      if (!force && Date.now() - (snap.builtAt || 0) < SNAP_EVERY_MS) return false;
      const lockRef = fs.collection(META).doc("schema");
      const now = Date.now();
      const got = await fs.runTransaction(async (tx) => {
        const s = await tx.get(lockRef);
        const d = s.exists ? s.data() : {};
        if (d.snapBuilding && d.snapBuilding.until > now && d.snapBuilding.by !== DEVICE) return false;
        tx.update(lockRef, { snapBuilding: { by: DEVICE, until: now + LEASE_MS } });
        return true;
      });
      if (!got) return false;
      const at = cursor;
      const slot = snap.slot === "a" ? "b" : "a";
      const data = {};
      DYNAMIC.forEach((c) => {
        const b = baseOf(c);
        const m = (data[c] = {});
        const keys = arr(c).map(itemKey).filter((k) => k && b[k]);
        const set = new Set(keys);
        Object.keys(b).forEach((k) => !set.has(k) && keys.push(k));
        let ks = keys;
        if (LOG_MAX[c])
          // السجلات المتجددة: الأحدث فعلاً (بالوقت) لا حسب ترتيب العرض
          ks = keys
            .filter((k) => !b[k]._deleted)
            .sort((x, y) => (b[y]._mt || b[y].ts || 0) - (b[x]._mt || b[x].ts || 0))
            .slice(0, LOG_MAX[c]);
        ks.forEach((k) => (m[k] = b[k]));
      });
      const info = await writeChunks(slot, data);
      await fs.runTransaction(async (tx) => {
        const s = await tx.get(lockRef);
        const d = s.exists ? s.data() : {};
        if (!d.snapBuilding || d.snapBuilding.by !== DEVICE) throw new Error("lost-lock");
        tx.update(lockRef, {
          snap: { slot, buildId: info.buildId, chunks: info.chunks, at, builtAt: Date.now(), by: DEVICE },
          snapBuilding: firebase.firestore.FieldValue.delete(),
        });
      });
      console.info("تم تجديد اللقطة:", info.chunks.length, "وثيقة");
      return true;
    } catch (e) {
      console.warn("تعذّر تجديد اللقطة:", e && (e.code || e.message));
      return false;
    }
  }

  // ---------------------------------------------------------------
  // النقل التلقائي من البنية القديمة
  // ---------------------------------------------------------------
  let migrating = false;

  // تحويل الوثائق القديمة إلى {c: {key: item}} (المعرّف المكرر: يُعتمد الأحدث)
  function planFromOld(oldDocs) {
    const plan = {};
    const dupes = {};
    DYNAMIC.forEach((c) => {
      const items = Array.isArray(oldDocs[c]) ? oldDocs[c] : [];
      const m = (plan[c] = {});
      const nkCount = {};
      items.forEach((it) => {
        if (!it || typeof it !== "object") return;
        let k = itemKey(it);
        let item = it;
        if (!k) {
          const h = keylessKey(it);
          nkCount[h] = (nkCount[h] || 0) + 1;
          k = nkCount[h] > 1 ? h + "_" + nkCount[h] : h;
          item = Object.assign({}, it, { _k: k });
        }
        if (m[k]) {
          dupes[c] = (dupes[c] || 0) + 1;
          if ((m[k]._mt || 0) >= (item._mt || 0)) return;
        }
        m[k] = item;
      });
    });
    return { plan, dupes };
  }

  function docFromOldItem(c, item) {
    const w = clone(item);
    const mt = item._mt || 0;
    w._c = c;
    w._mt = mt;
    w._bm = mt;
    w._fm = {};
    w._srv = serverTs();
    return w;
  }

  async function takeMigrationLock() {
    const schemaRef = fs.collection(META).doc("schema");
    const lockRef = fs.collection(META).doc("migration");
    const now = Date.now();
    return fs.runTransaction(async (tx) => {
      const s = await tx.get(schemaRef);
      if (s.exists && s.data().status === "done") return "done";
      const l = await tx.get(lockRef);
      const L = l.exists ? l.data() : null;
      if (L && L.status === "running" && L.by !== DEVICE && (L.leaseUntil || 0) > now) return "busy";
      if (L && L.status === "failed" && (L.retryAfter || 0) > now) return "wait";
      tx.set(lockRef, {
        status: "running",
        by: DEVICE,
        leaseUntil: now + LEASE_MS,
        startedAt: now,
        attempt: ((L && L.attempt) || 0) + 1,
        srv: serverTs(),
      });
      return "mine";
    });
  }

  async function renewLease() {
    const lockRef = fs.collection(META).doc("migration");
    const now = Date.now();
    const ok = await fs.runTransaction(async (tx) => {
      const l = await tx.get(lockRef);
      const L = l.exists ? l.data() : null;
      if (!L || L.by !== DEVICE || L.status !== "running") return false;
      tx.update(lockRef, { leaseUntil: now + LEASE_MS });
      return true;
    });
    if (!ok) throw new Error("lost-migration-lock");
  }

  async function migrate() {
    if (migrating || !fs) return "busy";
    migrating = true;
    const lockRef = fs.collection(META).doc("migration");
    try {
      const got = await takeMigrationLock();
      if (got !== "mine") return got;
      console.info("بدء نقل البيانات إلى البنية الجديدة...");
      const T0 = Date.now();

      // 1) قراءة البنية القديمة من الخادم (قراءة فقط)
      const qs = await fs.collection(OLD).get();
      const oldDocs = {};
      qs.forEach((d) => {
        const data = d.data() || {};
        if (Array.isArray(data.items)) oldDocs[d.id] = data.items;
      });
      const { plan, dupes } = planFromOld(oldDocs);
      const counts = {};
      DYNAMIC.forEach((c) => (counts[c] = Object.keys(plan[c]).length));

      // 2) نسخة البيانات وقت النقل (للجسر وللأجهزة الجديدة)
      await renewLease();
      const m0 = await writeChunks("m0", plan);

      // 3) نسخ السجلات. كل دفعة معاملة تتأكد أولاً أن البنية الجديدة لم تُعتمد بعد،
      //    فلا يمكن أبداً أن يكتب النقل فوق تعديل حقيقي (التعديلات لا تبدأ إلا بعد الاعتماد).
      //    ما نُسخ في محاولة سابقة ومطابق يُتخطّى، وما يختلف يُصحَّح، وما لم يعد موجوداً يُزال.
      const schemaRef = fs.collection(META).doc("schema");
      const readExisting = async (c) => {
        const got = await fs.collection(REC).where("_c", "==", c).get();
        const m = {};
        got.forEach((d) => (m[keyFromDocId(d.id, c)] = d.data() || {}));
        return m;
      };
      const ops = [];
      for (const c of DYNAMIC) {
        const existing = await readExisting(c);
        Object.keys(plan[c]).forEach((k) => {
          const have = existing[k];
          const want = plan[c][k];
          if (have && sameContent(want, stripDoc(have)) && !!want._deleted === !!have._deleted) return;
          ops.push({ c, k, set: true });
        });
        Object.keys(existing).forEach((k) => {
          if (!plan[c][k]) ops.push({ c, k, set: false });
        });
      }
      const guarded = async (part) => {
        await fs.runTransaction(async (tx) => {
          const s = await tx.get(schemaRef);
          if (s.exists && s.data().status === "done") throw new Error("already-done");
          part.forEach((e) => {
            if (e.set) tx.set(recRef(e.c, e.k), docFromOldItem(e.c, plan[e.c][e.k]));
            else tx.delete(recRef(e.c, e.k)); // نسخة من محاولة سابقة لم تعد في الأصل
          });
        });
      };
      for (let i = 0; i < ops.length; i += MIGRATE_CHUNK) {
        await renewLease();
        await guarded(ops.slice(i, i + MIGRATE_CHUNK));
      }

      // 4) المطابقة: العدد والمحتوى لكل سجل في كل مجموعة
      await renewLease();
      const mismatch = [];
      for (const c of DYNAMIC) {
        const existing = await readExisting(c);
        const keys = Object.keys(existing);
        let bad = 0;
        keys.forEach((k) => {
          const want = plan[c][k];
          const have = stripDoc(existing[k]);
          if (!want || !sameContent(want, have) || !!want._deleted !== !!have._deleted) bad++;
        });
        const missing = Object.keys(plan[c]).filter((k) => !existing[k]).length;
        if (keys.length !== counts[c] || missing || bad)
          mismatch.push({ c, expected: counts[c], found: keys.length, missing, bad });
      }
      if (mismatch.length) {
        console.warn("لم تتطابق البيانات بعد النقل، يبقى البرنامج على الطريقة القديمة:", mismatch);
        await lockRef.set({
          status: "failed",
          by: DEVICE,
          leaseUntil: 0,
          retryAfter: Date.now() + 24 * 3600000, // مرة يومياً فقط حتى لا تُستهلك القراءات
          mismatch,
          failedAt: Date.now(),
        });
        return "failed";
      }

      // 5) اعتماد البنية الجديدة (فقط بعد تطابق كل شيء)
      const ok = await fs.runTransaction(async (tx) => {
        const s = await tx.get(schemaRef);
        if (s.exists && s.data().status === "done") return "done";
        const l = await tx.get(lockRef);
        const L = l.exists ? l.data() : null;
        if (!L || L.by !== DEVICE) return "lost";
        const snapInfo = { slot: "m0", buildId: m0.buildId, chunks: m0.chunks, at: serverTs(), builtAt: Date.now(), by: DEVICE };
        tx.set(schemaRef, {
          v: 4,
          status: "done",
          doneAt: serverTs(),
          migrationStartedAt: T0,
          by: DEVICE,
          counts,
          dupes,
          m0: { buildId: m0.buildId, chunks: m0.chunks },
          snap: snapInfo,
        });
        tx.set(lockRef, { status: "done", by: DEVICE, doneAt: Date.now(), leaseUntil: 0, counts });
        return "mine";
      });
      if (ok === "mine") console.info("اكتمل النقل وتطابقت كل البيانات:", counts);
      return ok === "lost" ? "busy" : "done";
    } catch (e) {
      console.warn("توقف النقل (يُستأنف لاحقاً بأمان):", e && (e.code || e.message));
      try {
        await fs.runTransaction(async (tx) => {
          const l = await tx.get(lockRef);
          const L = l.exists ? l.data() : null;
          // محاولات قليلة متقاربة ثم كل 6 ساعات، حتى لا تتكرر القراءات بلا حد
          const wait = ((L && L.attempt) || 1) <= 3 ? 3 * 60000 : 6 * 3600000;
          if (L && L.by === DEVICE && L.status === "running")
            tx.update(lockRef, { status: "failed", leaseUntil: 0, retryAfter: Date.now() + wait, error: String((e && (e.code || e.message)) || e) });
        });
      } catch (e2) {}
      return "failed";
    } finally {
      migrating = false;
    }
  }

  // ---------------------------------------------------------------
  // تشغيل الطريقة القديمة ومراقبة اكتمال النقل ثم التحويل
  // ---------------------------------------------------------------
  function startLegacy() {
    legacy = window.__createLegacyStore();
    mode = "legacy";
    legacy.init(() => notify());
  }

  let switching = false;
  let watchTimer = null;
  let lastSchemaSeen = null;

  let onlineHooked = false;
  function watchForV4() {
    if (!fs) return;
    if (!onlineHooked) {
      onlineHooked = true;
      window.addEventListener("online", () => mode === "legacy" && tick());
    }
    unsubSchema = fs
      .collection(META)
      .doc("schema")
      .onSnapshot(
        (s) => {
          lastSchemaSeen = s.exists ? s.data() : null;
          tick();
        },
        () => {
          unsubSchema = null;
          setTimeout(() => mode === "legacy" && !unsubSchema && watchForV4(), 60000);
        },
      );
  }

  async function tick() {
    clearTimeout(watchTimer);
    if (mode !== "legacy" || switching) return;
    if (!legacy.firstSyncDone()) {
      watchTimer = setTimeout(tick, 2000);
      return;
    }
    const sc = lastSchemaSeen;
    if (sc && sc.status === "done") return trySwitch();
    const r = await migrate();
    if (r === "done") return trySwitch();
    watchTimer = setTimeout(tick, r === "busy" ? 20000 : r === "wait" ? 120000 : 60000);
  }

  async function trySwitch() {
    if (switching || mode !== "legacy") return;
    switching = true;
    try {
      const snap = await loadSnapshot();
      const schema = snap.schema;
      let m0 = null;
      if (schema.m0 && schema.m0.buildId === schema.snap.buildId) m0 = snap.data;
      else m0 = (await loadChunks(schema.m0)).data;

      // ننتظر حتى تُرسل الطريقة القديمة كل ما عندها (لا يضيع شيء)
      for (let i = 0; i < 600 && !legacy.isIdle(); i++) await sleep(1000);
      if (!legacy.isIdle()) throw new Error("legacy-busy");

      // التحويل في خطوة واحدة متزامنة
      const legacyLive = {};
      DYNAMIC.forEach((c) => (legacyLive[c] = clone(arr(c))));
      legacy.stop();
      legacy = null;
      try {
        unsubSchema && unsubSchema();
      } catch (e) {}
      unsubSchema = null;

      base = {};
      dirty = {};
      DYNAMIC.forEach((c) => {
        const b = (base[c] = {});
        const m = snap.data[c] || {};
        Object.keys(m).forEach((k) => (b[k] = m[k] && m[k]._deleted ? tomb(m[k]._mt) : m[k]));
      });
      cursor = snap.at || 0;
      migrationStartedAt = schema.migrationStartedAt || 0;
      bridgeCursor = Math.max(0, migrationStartedAt - BRIDGE_OVERLAP_MS);
      m0Cache = m0;
      mode = "v4";
      initialDone = false;
      DYNAMIC.forEach((c) => rebuildLive(c, legacyLive[c].map(itemKey)));
      // ما حفظته الطريقة القديمة (من هذا الجهاز أو غيره) ولم يصل للبنية الجديدة:
      // يُعرض فوراً، ويُطابق مع السحابة بعد أول مزامنة
      pendingLegacyBridge = legacyLive;
      DYNAMIC.forEach((c) => {
        const b = baseOf(c);
        legacyLive[c].forEach((it) => {
          const k = itemKey(it);
          if (k && !b[k] && liveIndex(c, k) < 0 && !it._deleted) arr(c).push(clone(it));
        });
        if (LOG_MAX[c]) trimLog(c);
      });
      ensureAdmin();
      ensureAppSettings();
      if (useLsFallback) {
        // بلا IndexedDB: نفسح المساحة أولاً (كل شيء أُرسل للسحابة، والقديم مؤقت فقط)
        await retireLegacyLocal();
        try {
          localStorage.removeItem(LS_STATE); // لا نقيس على نسخة سابقة
        } catch (e) {}
        await persistNow();
        try {
          // النسخة القديمة على الجهاز لم تعد لازمة (كل شيء في السحابة وفي النسخة الجديدة)
          if (!localStorage.getItem(LS_STATE)) {
            localStorage.removeItem("totin_db_v2");
            await persistNow();
          } else localStorage.removeItem("totin_db_v2");
        } catch (e) {}
      } else {
        await persistNow();
        await retireLegacyLocal();
      }
      startDelta();
      startBridge();
      scheduleFlush();
      notify();
      console.info("تعمل المنصة الآن بالبنية الجديدة (سجل لكل وثيقة).");
    } catch (e) {
      console.warn("تأجّل التحويل للبنية الجديدة:", e && (e.code || e.message));
      if (mode === "legacy") {
        clearTimeout(watchTimer);
        watchTimer = setTimeout(() => {
          switching = false;
          tick();
        }, 30000);
        return;
      }
    } finally {
      if (mode === "v4") switching = false;
    }
  }

  // نقل نسخ الجهاز القديمة من localStorage إلى IndexedDB لتفريغ المساحة (بعد التأكد من حفظها)
  async function retireLegacyLocal() {
    let raw = {};
    let any = false;
    LEGACY_LS.forEach((k) => {
      try {
        const v = localStorage.getItem(k);
        if (v) {
          raw[k] = v;
          any = true;
        }
      } catch (e) {}
    });
    if (!any) return;
    if (idb.db && !useLsFallback) {
      const exists = await idb.get("legacy_ls");
      if (!exists) {
        if (!(await idb.set("legacy_ls", Object.assign({ movedAt: Date.now() }, raw)))) return;
        const back = await idb.get("legacy_ls");
        if (!back || LEGACY_LS.some((k) => raw[k] && back[k] !== raw[k])) return;
      }
      LEGACY_LS.forEach((k) => {
        try {
          localStorage.removeItem(k);
        } catch (e) {}
      });
    } else {
      // بلا IndexedDB: هذه نسخ مؤقتة لبيانات موجودة في السحابة؛ نفرّغ النسخ الاحتياطية لنفسح للحفظ
      try {
        localStorage.removeItem("totin_bak_v2");
        localStorage.removeItem("totin_synced_v3");
      } catch (e) {}
    }
  }

  // ---------------------------------------------------------------
  // بدء البنية الجديدة من حالة محفوظة على الجهاز
  // ---------------------------------------------------------------
  function markReady() {
    readyResolve();
    // التطبيق يكمل تهيئته بعد هذا مباشرة؛ ثم نرسل أي تحديث وصل أثناءها
    setTimeout(() => {
      isReady = true;
      if (notifyWhenReady) {
        notifyWhenReady = false;
        notify();
      }
    }, 0);
  }

  function startV4FromLocal(st) {
    mode = "v4";
    base = st.base || {};
    dirty = st.dirty || {};
    cursor = st.cursor || 0;
    bridgeCursor = st.bridgeCursor || 0;
    migrationStartedAt = st.migrationStartedAt || 0;
    lastSyncAt = st.lastSyncAt || 0;
    Object.keys(dirty).forEach((c) => Object.keys(dirty[c]).forEach((k) => (seq = Math.max(seq, dirty[c][k].seq || 0))));
    DYNAMIC.forEach((c) => {
      if (st.live && Array.isArray(st.live[c])) window.db[c] = st.live[c];
      if (LOG_MAX[c]) trimLog(c);
    });
    ensureAdmin();
    ensureAppSettings();
    if (!fs) return;
    startV4Network(); // بلا انتظار: الشاشة تظهر فوراً من النسخة المحلية
  }

  async function startV4Network() {
    // جهاز لم يُفتح منذ أيام: نبدأ من أحدث لقطة بدل قراءة كل ما تغيّر
    if (Date.now() - lastSyncAt > REBASE_AFTER_MS) {
      try {
        const snap = await loadSnapshot();
        if (snap.at > cursor + 3600000) {
          const order = {};
          DYNAMIC.forEach((c) => (order[c] = arr(c).map(itemKey)));
          base = {};
          DYNAMIC.forEach((c) => {
            const b = (base[c] = {});
            const m = snap.data[c] || {};
            Object.keys(m).forEach((k) => (b[k] = m[k] && m[k]._deleted ? tomb(m[k]._mt) : m[k]));
            rebuildLive(c, order[c]);
          });
          cursor = snap.at;
        }
      } catch (e) {
        /* نكمل بالمزامنة الجزئية العادية */
      }
    }
    startDelta();
    startBridge();
    scheduleFlush();
  }

  // ---------------------------------------------------------------
  // افتراضيات لازمة
  // ---------------------------------------------------------------
  function ensureAdmin() {
    if (!Array.isArray(window.db.users)) window.db.users = [];
    if (!window.db.users.some((u) => u && u.role === "admin")) {
      const seedAdmin =
        (window.__DB_SEED__ && window.__DB_SEED__.users && window.__DB_SEED__.users.find((u) => u.role === "admin")) || null;
      if (seedAdmin) {
        window.db.users.unshift(JSON.parse(JSON.stringify(seedAdmin)));
        return true;
      }
    }
    return false;
  }

  function ensureAppSettings() {
    const seed = (window.__DB_SEED__ && window.__DB_SEED__.appSettings && window.__DB_SEED__.appSettings[0]) || {};
    let changed = false;
    if (!Array.isArray(window.db.appSettings)) {
      window.db.appSettings = [];
      changed = true;
    }
    let app = window.db.appSettings.find((s) => s && s.id === "app");
    if (!app) {
      app = JSON.parse(JSON.stringify(seed));
      window.db.appSettings.unshift(app);
      changed = true;
    }
    ["currentTerm", "terms", "waTemplates"].forEach((k) => {
      if (app[k] === undefined && seed[k] !== undefined) {
        app[k] = JSON.parse(JSON.stringify(seed[k]));
        changed = true;
      }
    });
    if (app.waTemplates && seed.waTemplates) {
      Object.keys(seed.waTemplates).forEach((k) => {
        if (app.waTemplates[k] === undefined) {
          app.waTemplates[k] = seed.waTemplates[k];
          changed = true;
        }
      });
    }
    return changed;
  }

  // ---------------------------------------------------------------
  // الواجهة العامة (نفس واجهة الإصدار السابق)
  // ---------------------------------------------------------------
  function snapshotOfDb() {
    const snap = {};
    DYNAMIC.forEach((c) => (snap[c] = Array.isArray(window.db[c]) ? window.db[c] : []));
    return snap;
  }

  // رفع كامل يحل محل السحابة (للاستعادة اليدوية فقط)
  function forceReplaceAll() {
    const now = Date.now();
    DYNAMIC.forEach((c) => {
      const d = dirtyOf(c);
      const b = baseOf(c);
      const seen = new Set();
      arr(c).forEach((item) => {
        const k = itemKey(item);
        if (!k || seen.has(k)) return;
        seen.add(k);
        item._mt = now;
        d[k] = { kind: "replace", item: clone(item), mt: now, seq: ++seq };
      });
      if (LOG_MAX[c]) return;
      Object.keys(b).forEach((k) => {
        if (!seen.has(k) && !b[k]._deleted) d[k] = { kind: "delete", mt: now, seq: ++seq };
      });
    });
    persistSoon();
    scheduleFlush();
  }

  const api = {
    init(onChange) {
      onChangeCb = onChange || null;
      (async () => {
        try {
          fs = typeof firebase !== "undefined" && window.dbFirestore ? window.dbFirestore : null;
        } catch (e) {
          fs = null;
        }
        const opened = await idb.open();
        let st = null;
        if (opened) {
          st = await idb.get(STATE_KEY);
          await loadBakList();
        } else {
          useLsFallback = true;
        }
        if (!st) {
          try {
            st = JSON.parse(localStorage.getItem(LS_STATE) || "null");
          } catch (e) {
            st = null;
          }
        }
        if (st && st.v === 4) {
          startV4FromLocal(st);
        } else {
          startLegacy();
          watchForV4();
        }
        markReady();
      })().catch((e) => {
        console.warn("تعذّر تشغيل طبقة الحفظ:", e);
        if (!mode) {
          try {
            startLegacy();
          } catch (e2) {}
        }
        markReady();
      });
    },

    // يعود عند جاهزية البيانات المحلية (قبل رسم أول شاشة)
    whenReady() {
      return readyPromise;
    },

    mode() {
      return mode;
    },

    save() {
      if (mode === "legacy") return legacy.save();
      if (mode !== "v4") return;
      collectAll();
      persistSoon();
      if (pendingCount()) scheduleFlush();
    },

    forcePushAll() {
      if (mode === "legacy") return legacy.forcePushAll();
      if (mode === "v4") forceReplaceAll();
    },

    flushNow() {
      if (mode === "legacy") return legacy.flushNow();
      if (mode !== "v4") return;
      collectAll();
      scheduleFlush();
    },

    getSyncStatus() {
      if (mode === "legacy") return legacy.getSyncStatus();
      return { state: syncState, pending: pendingCount() };
    },

    isCloudConnected() {
      if (mode === "legacy") return legacy.isCloudConnected();
      return Boolean(fs);
    },

    firstSyncDone() {
      if (mode === "legacy") return legacy.firstSyncDone();
      return mode === "v4" && (initialDone || !fs);
    },

    // في البنية الجديدة لا حاجة للأرشفة بسبب الحجم (الأرشيف القديم يبقى ويُقرأ كما هو)
    archiveOld(collectionName, isOld, keyFn) {
      if (mode === "legacy") return legacy.archiveOld(collectionName, isOld, keyFn);
      return Promise.resolve({ moved: 0 });
    },

    loadArchive(collectionName, key) {
      if (mode === "legacy") return legacy.loadArchive(collectionName, key);
      return new Promise((resolve) => {
        if (!fs) return resolve([]);
        fs.collection("totin_archive")
          .doc(collectionName + "__" + key)
          .get()
          .then((d) => resolve(d.exists && Array.isArray(d.data().items) ? d.data().items : []))
          .catch(() => resolve([]));
      });
    },

    // صيانة دورية (جهاز مدير/مشرف): تجديد اللقطة المضغوطة
    maintain(opts) {
      return maintain(opts);
    },

    exportJSON() {
      if (mode === "legacy") return legacy.exportJSON();
      return JSON.stringify({ exportedAt: new Date().toISOString(), db: snapshotOfDb() }, null, 2);
    },

    listBackups() {
      if (mode === "legacy") return legacy.listBackups();
      return bakList.map((b, i) => ({
        index: i,
        ts: b.ts,
        date: new Date(b.ts).toLocaleString("ar-SA"),
        users: b.users,
      }));
    },

    // تُرجع Promise<boolean> في البنية الجديدة
    restoreBackup(index) {
      if (mode === "legacy") return legacy.restoreBackup(index);
      const b = bakList[index];
      if (!b) return Promise.resolve(false);
      return idb.get(b.key).then((rec) => {
        if (!rec || !rec.data) return false;
        DYNAMIC.forEach((c) => {
          if (Array.isArray(rec.data[c])) window.db[c] = clone(rec.data[c]);
        });
        ensureAdmin();
        ensureAppSettings();
        forceReplaceAll();
        notify();
        return true;
      });
    },

    importJSON(jsonText, importMode) {
      if (mode === "legacy") return legacy.importJSON(jsonText, importMode);
      let obj;
      try {
        obj = JSON.parse(jsonText);
      } catch (e) {
        return { ok: false, error: "ملف غير صالح" };
      }
      const incoming = obj && obj.db ? obj.db : obj;
      if (!incoming || typeof incoming !== "object") return { ok: false, error: "بنية غير متوقعة" };
      DYNAMIC.forEach((c) => {
        if (!Array.isArray(incoming[c])) return;
        if (importMode === "replace") {
          window.db[c] = incoming[c];
        } else {
          const map = new Map();
          arr(c).forEach((x) => {
            const k = itemKey(x);
            if (k) map.set(k, x);
          });
          incoming[c].forEach((x) => {
            const k = itemKey(x);
            if (k) {
              // المستورد تعديل جديد: يُختم بوقت الآن حتى لا يُعامل كنسخة قديمة
              const y = clone(x);
              delete y._mt;
              map.set(k, y);
            }
          });
          window.db[c] = Array.from(map.values());
        }
      });
      ensureAdmin();
      ensureAppSettings();
      if (importMode === "replace") forceReplaceAll();
      else this.save();
      notify();
      return { ok: true, users: arr("users").length };
    },

    // للفحص فقط
    _debug() {
      return {
        mode,
        cursor,
        bridgeCursor,
        initialDone,
        pending: pendingCount(),
        idb: Boolean(idb.db) && !useLsFallback,
        baseCounts: Object.fromEntries(DYNAMIC.map((c) => [c, Object.keys(baseOf(c)).length])),
        liveCounts: Object.fromEntries(DYNAMIC.map((c) => [c, arr(c).length])),
        bad: Object.keys(dirty).reduce((n, c) => n + Object.keys(dirty[c]).filter((k) => dirty[c][k].bad).length, 0),
      };
    },
  };
  return api;
})();
