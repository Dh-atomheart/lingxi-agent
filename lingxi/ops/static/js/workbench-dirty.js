// Lingxi Workbench — editor leave guard and hot-exit draft journal.
// Classic script shared with workbench-files.js. The guard is intentionally
// independent of the DOM so Save/Discard/Cancel and stale-async cases are
// testable without a browser.

(function(global){
  "use strict";
  var DB_NAME = "lingxi-workbench-drafts";
  var DB_STORE = "drafts";
  var LOCAL_KEY = "lxWorkbenchDraftsV1";

  function editorDirty(edit){
    return !!(edit && edit.content !== edit.baseline);
  }

  // Browsers normalize a textarea's CRLF to LF. Remember the file's original
  // convention separately and refuse files with mixed/obsolete line endings
  // rather than normalizing them silently.
  function newlineInfo(text){
    text = String(text == null ? "" : text);
    var crlf = (text.match(/\r\n/g) || []).length;
    var rest = text.replace(/\r\n/g, "");
    var lf = (rest.match(/\n/g) || []).length;
    var cr = (rest.match(/\r/g) || []).length;
    var kinds = (crlf ? 1 : 0) + (lf ? 1 : 0) + (cr ? 1 : 0);
    if (kinds > 1) return { style: "mixed", eol: "", supported: false };
    if (crlf) return { style: "crlf", eol: "\r\n", supported: true };
    if (cr) return { style: "cr", eol: "", supported: false };
    if (lf) return { style: "lf", eol: "\n", supported: true };
    // No newline yet: an added newline uses LF; existing bytes remain exact.
    return { style: "none", eol: "\n", supported: true };
  }

  function toEditorText(text){
    return String(text == null ? "" : text).replace(/\r\n?/g, "\n");
  }

  function toStorageText(text, eol){
    var normalized = toEditorText(text);
    return eol === "\r\n" ? normalized.replace(/\n/g, "\r\n") : normalized;
  }

  function createSerialQueue(){
    var tail = Promise.resolve();
    return function(task){
      var next = tail.then(task, task);
      // The shared tail always recovers; callers observe rejection through the
      // returned promise, while later backups/removals still get to run.
      tail = next.then(function(){}, function(){});
      return next;
    };
  }

  function createGuard(opts){
    var busy = false;
    function dirty(){ return editorDirty(opts.currentEditor()); }
    function leave(reason){
      var edit = opts.currentEditor();
      if (!editorDirty(edit)) return true;
      if (busy) return false;
      busy = true;
      var alreadyClean = {};
      return Promise.resolve().then(function(){
        if (edit.savingPromise) return edit.savingPromise;
      }).then(function(){
        // A save already in flight may have made the editor clean while we
        // waited. Do not ask for a second decision or discard its result.
        if (opts.currentEditor() === edit && !editorDirty(edit)) return alreadyClean;
        if (opts.currentEditor() !== edit) return false;
        return opts.choose(edit, reason || "leave");
      }).then(function(choice){
        if (choice === alreadyClean) return true;
        choice = choice === "save" || choice === "discard" ? choice : "cancel";
        if (opts.currentEditor() !== edit) return false;
        if (choice === "cancel") return false;
        if (choice === "discard"){
          return Promise.resolve(opts.onDiscard ? opts.onDiscard(edit) : null).then(
            function(){ return true; }, function(){ return true; });
        }
        return Promise.resolve(opts.save(edit)).then(function(ok){
          return !!ok && opts.currentEditor() === edit && !editorDirty(edit);
        });
      }).catch(function(){ return false; }).then(function(ok){
        busy = false;
        return ok;
      }, function(){
        busy = false;
        return false;
      });
    }
    return { dirty: dirty, leave: leave, busy: function(){ return busy; } };
  }

  function draftKey(root, path, revision, editorId){
    return [root || "workspace", path || "", revision || "new", editorId || "editor"].join("|");
  }

  function draftIdentity(edit){
    return edit ? {
      root: edit.root, path: edit.path, revision_sha256: edit.revision_sha256,
      editorId: edit.editorId,
    } : null;
  }

  function restorePlan(candidates, currentRevision){
    if (!candidates || !candidates.length) return null;
    var draft = candidates[0];
    return {
      draft: draft,
      sameRevision: draft.revision_sha256 === currentRevision,
      conflict: draft.revision_sha256 !== currentRevision,
    };
  }

  function createDraftStore(adapter, now){
    now = now || function(){ return Date.now(); };
    return {
      key: draftKey,
      put: function(edit){
        if (!editorDirty(edit) || !edit.editorId) return Promise.resolve(false);
        var record = {
          key: draftKey(edit.root, edit.path, edit.revision_sha256, edit.editorId),
          editorId: edit.editorId, root: edit.root, path: edit.path,
          revision_sha256: edit.revision_sha256 || null, mtime_ms: edit.mtime_ms,
          encoding: edit.encoding, has_bom: !!edit.has_bom,
          newline: edit.newline || "\n", newline_style: edit.newline_style || "",
          content: edit.content, baseline: edit.baseline, updatedAt: now(),
        };
        return Promise.resolve(adapter.put(record)).then(function(){ return true; });
      },
      remove: function(edit){
        if (!edit || !edit.editorId) return Promise.resolve();
        return Promise.resolve(adapter.remove(draftKey(
          edit.root, edit.path, edit.revision_sha256, edit.editorId)));
      },
      candidates: function(root, path, editorId){
        if (!editorId) return Promise.resolve([]);
        return Promise.resolve(adapter.list()).then(function(records){
          return (records || []).filter(function(r){
            return r && r.root === root && r.path === path && r.editorId === editorId;
          }).sort(function(a, b){ return (b.updatedAt || 0) - (a.updatedAt || 0); });
        });
      },
    };
  }

  function idbAdapter(){
    function open(){
      return new Promise(function(resolve, reject){
        var req = global.indexedDB.open(DB_NAME, 1);
        req.onupgradeneeded = function(){
          if (!req.result.objectStoreNames.contains(DB_STORE)){
            req.result.createObjectStore(DB_STORE, { keyPath: "key" });
          }
        };
        req.onsuccess = function(){ resolve(req.result); };
        req.onerror = function(){ reject(req.error || new Error("draft database unavailable")); };
      });
    }
    function run(mode, op){
      return open().then(function(db){
        return new Promise(function(resolve, reject){
          var tx = db.transaction(DB_STORE, mode);
          var store = tx.objectStore(DB_STORE);
          var req = op(store);
          req.onsuccess = function(){ resolve(req.result); };
          req.onerror = function(){ reject(req.error || new Error("draft operation failed")); };
        });
      });
    }
    return {
      put: function(record){ return run("readwrite", function(s){ return s.put(record); }); },
      remove: function(key){ return run("readwrite", function(s){ return s.delete(key); }); },
      list: function(){ return run("readonly", function(s){ return s.getAll(); }); },
    };
  }

  function localAdapter(storage){
    function read(){
      try { return JSON.parse(storage.getItem(LOCAL_KEY) || "{}") || {}; }
      catch (e){ return {}; }
    }
    function write(all){ storage.setItem(LOCAL_KEY, JSON.stringify(all)); }
    return {
      put: function(record){ var all = read(); all[record.key] = record; write(all); },
      remove: function(key){ var all = read(); delete all[key]; write(all); },
      list: function(){ var all = read(); return Object.keys(all).map(function(k){ return all[k]; }); },
    };
  }

  function browserStore(){
    var adapter = null;
    try {
      if (global.indexedDB) adapter = idbAdapter();
      else if (global.localStorage) adapter = localAdapter(global.localStorage);
    } catch (e){ adapter = null; }
    if (!adapter){
      adapter = {
        put: function(){ return Promise.reject(new Error("draft storage unavailable")); },
        remove: function(){ return Promise.resolve(); },
        list: function(){ return []; },
      };
    }
    return createDraftStore(adapter);
  }

  global.LX_WB_DIRTY = {
    editorDirty: editorDirty,
    createGuard: createGuard,
    createDraftStore: createDraftStore,
    localAdapter: localAdapter,
    browserStore: browserStore,
    draftKey: draftKey,
    draftIdentity: draftIdentity,
    restorePlan: restorePlan,
    newlineInfo: newlineInfo,
    toEditorText: toEditorText,
    toStorageText: toStorageText,
    createSerialQueue: createSerialQueue,
  };
})(typeof window !== "undefined" ? window : globalThis);
