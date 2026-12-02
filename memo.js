"use strict";

const get = (id) => document.getElementById(id);
const storageKey = "memo-beijing.archive.v1";
const format = "memo-beijing";
const contentFields = ["transcript", "output", "people", "actions", "dates"];
const labels = ["Transkrip asli", "Hasil olahan", "Nama penting", "Keputusan dan langkah berikutnya", "Tanggal penting"];
const sources = ["Doubao", "Voice Memos", "Lainnya", "Gabungan"];
const defaultCategories = ["Umum", "To-do", "Ideas", "Habit", "Want to do", "To search", "To watch"];
const personalCategories = ["Personal", "Habit", "Quotes", "Motivasi"];
const localDate = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Shanghai" });
const displayDate = new Intl.DateTimeFormat("id-ID", { dateStyle: "long", timeZone: "UTC" });
const today = () => localDate.format(new Date());
const dateLabel = (day) => displayDate.format(new Date(day + "T00:00:00Z"));

const form = get("memo-form");
const editor = get("editor");
const viewer = get("viewer");
const transfer = get("transfer");
let archive = [];
let notes = [];
let categories = [...defaultCategories];
let noteFilter = "";
let editingNote = null;
let editingSection = "notes";
let draftAttachments = [];
let pendingFiles = [];
let draftUrls = [];
let personalFilter = "";
let spotlightId = null;
let mediaDatabase;
let savingNote = false;
let editing = null;
let viewing = null;
let choosing = false;
let noticeTimer;
const selected = new Set();

function element(tag, value, className) {
  const node = document.createElement(tag);
  if (value) node.textContent = value;
  if (className) node.className = className;
  return node;
}

function message(id, value) {
  const node = get(id);
  node.textContent = value;
  node.hidden = !value;
}

function notify(value) {
  clearTimeout(noticeTimer);
  message("notice", value);
  noticeTimer = setTimeout(() => message("notice", ""), 3500);
}

function validDay(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const time = new Date(value + "T00:00:00Z");
  return Number.isFinite(time.valueOf()) && time.toISOString().startsWith(value);
}

function normalizeMemo(value) {
  if (!value || typeof value.id !== "string" || !value.id.trim() ||
      typeof value.title !== "string" || !value.title.trim() || value.title.length > 180 ||
      !validDay(value.recordedOn) || !sources.includes(value.source) ||
      typeof value.updatedAt !== "string" || !Number.isFinite(Date.parse(value.updatedAt)) ||
      !Array.isArray(value.sourceIds) || value.sourceIds.some((id) => typeof id !== "string" || !id.trim()) ||
      contentFields.some((field) => typeof value[field] !== "string") ||
      !(value.transcript.trim() || value.output.trim())) {
    throw new Error("Ada memo dengan isi, tanggal, atau struktur yang tidak valid.");
  }
  const { id, title, recordedOn, source, updatedAt, sourceIds } = value;
  return { id, title, recordedOn, source, updatedAt, sourceIds,
    ...Object.fromEntries(contentFields.map((field) => [field, value[field]])) };
}

function normalizeNotes(items) {
  return items.map((note) => {
    if (!note || typeof note.id !== "string" || !note.id.trim() ||
        typeof note.title !== "string" || note.title.length > 180 ||
        typeof note.body !== "string" ||
        !validCategory(note.category) || !validDay(note.createdOn) ||
        typeof note.updatedAt !== "string" || !Number.isFinite(Date.parse(note.updatedAt))) {
      throw new Error("Ada catatan dengan isi, tanggal, atau struktur yang tidak valid.");
    }
    const { id, title, body, category, createdOn, updatedAt } = note;
    const attachments = normalizeAttachments(note.attachments ?? []);
    const link = safeLink(note.link ?? "");
    if (!body.trim() && !title.trim() && !link && !attachments.length) {
      throw new Error("Catatan kosong.");
    }
    return { id, title, body, category: category.trim(), createdOn, updatedAt,
      section: note.section === "personal" ? "personal" : "notes",
      hidden: note.hidden === true, pinned: note.pinned === true,
      expanded: note.expanded === true, link, attachments };
  });
}

function safeLink(value) {
  if (!value) return "";
  if (typeof value !== "string") throw new Error("Link tidak valid.");
  const url = new URL(value);
  if (!["https:", "http:"].includes(url.protocol)) throw new Error("Gunakan link http atau https.");
  return url.href;
}

function normalizeAttachments(items) {
  if (!Array.isArray(items)) throw new Error("Lampiran tidak valid.");
  return items.map((item) => {
    if (!item || typeof item.id !== "string" || !item.id ||
        typeof item.name !== "string" || typeof item.type !== "string" ||
        !/^(image|video)\//.test(item.type) || !Number.isSafeInteger(item.size) || item.size < 0) {
      throw new Error("Detail lampiran tidak valid.");
    }
    return { id:item.id, name:item.name, type:item.type, size:item.size };
  });
}

function openMediaDatabase() {
  if (!mediaDatabase) mediaDatabase = new Promise((resolve, reject) => {
    const request = indexedDB.open("notes-attachments", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("media");
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => { mediaDatabase = null; reject(request.error); };
  });
  return mediaDatabase;
}

async function mediaRequest(mode, operation) {
  const db = await openMediaDatabase();
  return new Promise((resolve, reject) => {
    const tx = db.transaction("media", mode);
    const request = operation(tx.objectStore("media"));
    tx.oncomplete = () => resolve(request?.result);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error ?? new Error("Penyimpanan media gagal."));
  });
}

const readMedia = (id) => mediaRequest("readonly", (store) => store.get(id));
const writeMedia = (entries) => mediaRequest("readwrite", (store) => {
  for (const entry of entries) store.put(entry.blob, entry.id);
});

function dataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

function validCategory(name) {
  return typeof name === "string" && name.trim().length > 0 && name.trim().length <= 50;
}

function combineCategories(...groups) {
  const names = new Map(defaultCategories.map((name) => [name.toLocaleLowerCase(), name]));
  for (const name of groups.flat()) {
    if (!validCategory(name)) throw new Error("Ada nama kategori yang tidak valid.");
    const label = name.trim();
    const key = label.toLocaleLowerCase();
    if (!names.has(key)) names.set(key, label);
  }
  return [...names.values()];
}

function normalizeCollection(data) {
  const memos = data.memos.map(normalizeMemo);
  const cleanNotes = normalizeNotes(data.notes);
  const names = combineCategories(data.categories, cleanNotes.map((note) => note.category));
  const byName = new Map(names.map((name) => [name.toLocaleLowerCase(), name]));
  return { memos, notes: cleanNotes.map((note) => ({
    ...note, category: byName.get(note.category.toLocaleLowerCase())
  })), categories: names };
}

function readCollection() {
  const raw = localStorage.getItem(storageKey);
  const data = raw === null ? [] : JSON.parse(raw);
  return normalizeCollection(Array.isArray(data)
    ? { memos: data, notes: [], categories: [] }
    : data);
}

function displayCollection(data) {
  archive = data.memos;
  notes = data.notes;
  categories = data.categories;
  render();
  renderNotes();
  renderHome();
}

function refresh() {
  try {
    displayCollection(readCollection());
    message("storage-error", "");
  } catch {
    message("storage-error", "Arsip browser tidak bisa dibaca. Cek pengaturan penyimpanan browser.");
    displayCollection({ memos: archive, notes, categories });
  }
}

function changeCollection(update) {
  const next = normalizeCollection(update(readCollection()));
  localStorage.setItem(storageKey, JSON.stringify(next));
  displayCollection(next);
}

function changeArchive(update) {
  changeCollection((data) => ({ ...data, memos: update(data.memos) }));
}

function render() {
  const query = get("search").value.trim().toLocaleLowerCase();
  const direction = get("sort").value === "new" ? -1 : 1;
  const matches = archive.filter((memo) => [
    memo.title, memo.recordedOn, dateLabel(memo.recordedOn), memo.source,
    ...contentFields.map((field) => memo[field])
  ].some((text) => text.toLocaleLowerCase().includes(query))).sort((left, right) =>
    direction * left.recordedOn.localeCompare(right.recordedOn) ||
    right.updatedAt.localeCompare(left.updatedAt)
  );

  const list = get("memo-list");
  list.replaceChildren();
  get("count").textContent = query ? matches.length + " dari " + archive.length + " memo" : archive.length + " memo";
  get("select").disabled = !archive.length && !choosing;
  get("export-all").disabled = !archive.length && !notes.length && categories.length === defaultCategories.length;
  const available = new Set(archive.map((memo) => memo.id));
  for (const id of selected) {
    if (!available.has(id)) selected.delete(id);
  }
  if (!matches.length) {
    const empty = element("div", "", "empty");
    empty.append(
      element("h3", query ? "Memo tidak ketemu" : "Belum ada memo"),
      element("p", query ? "Coba kata kunci lain." : "Ketuk Memo baru untuk menyimpan transkrip pertama.")
    );
    list.append(empty);
  }
  for (const memo of matches) {
    const card = element("article", "", "card");
    const icon = element("span", memo.source === "Gabungan" ? "▤" : "≋", "card-icon");
    icon.setAttribute("aria-hidden", "true");
    const open = element("button");
    open.type = "button";
    open.append(
      element("strong", memo.title),
      element("small", dateLabel(memo.recordedOn) + " · " + memo.source),
      element("span", memo.output || memo.transcript, "preview")
    );
    open.addEventListener("click", () => openViewer(memo));
    card.append(icon, open);
    if (choosing) {
      const checkbox = element("input");
      checkbox.type = "checkbox";
      checkbox.checked = selected.has(memo.id);
      checkbox.setAttribute("aria-label", "Pilih " + memo.title);
      checkbox.addEventListener("change", () => {
        if (checkbox.checked) selected.add(memo.id);
        else selected.delete(memo.id);
        renderSelection();
      });
      card.append(checkbox);
    }
    list.append(card);
  }
  renderSelection();
}

function renderSelection() {
  get("select").textContent = choosing ? "Selesai memilih" : "Pilih memo";
  get("select").setAttribute("aria-pressed", String(choosing));
  get("selection").hidden = !choosing;
  get("selected-count").textContent = selected.size + " dipilih";
  get("export-selected").disabled = selected.size === 0;
  get("merge").disabled = selected.size < 2;
}

function openEditor(memo = null, draft = null) {
  editing = memo;
  const initial = memo ?? draft;
  form.reset();
  get("editor-title").textContent = memo ? "Edit memo" : draft ? "Gabungkan memo" : "Memo baru";
  for (const field of ["title", "source", ...contentFields]) {
    if (initial) form.elements.namedItem(field).value = initial[field];
  }
  form.elements.namedItem("recordedOn").value = initial?.recordedOn ?? today();
  get("prompt-panel").open = false;
  get("metadata-panel").open = Boolean(initial?.people || initial?.actions || initial?.dates);
  get("prompt-fallback").hidden = true;
  message("prompt-status", "Tempel di ChatGPT Chat, lalu salin hasilnya ke memo ini.");
  message("editor-error", "");
  editor.showModal();
  editor.scrollTop = 0;
  editor.dataset.sourceIds = JSON.stringify(initial?.sourceIds ?? []);
}

function openViewer(memo) {
  viewing = memo;
  get("view-title").textContent = memo.title;
  const sourceCount = memo.sourceIds.length ? " · " + memo.sourceIds.length + " memo sumber" : "";
  get("view-meta").textContent = dateLabel(memo.recordedOn) + " · " + memo.source + sourceCount;
  const body = get("view-content");
  body.replaceChildren();
  for (const index of [1, 2, 3, 4, 0]) {
    const value = memo[contentFields[index]];
    if (!value) continue;
    const section = element("section", "", "detail-field");
    section.append(element("h3", labels[index]), element("p", value, "detail-content"));
    body.append(section);
  }
  get("share-one").hidden = !navigator.canShare?.({ files: [exportFile([memo])] });
  message("viewer-error", "");
  viewer.showModal();
  viewer.scrollTop = 0;
}

function selectedMemos() {
  return archive.filter((memo) => selected.has(memo.id));
}

function mergeDraft(memos) {
  const ordered = [...memos].sort((a, b) => a.recordedOn.localeCompare(b.recordedOn));
  const draft = {
    title: ("Gabungan · " + ordered[0].title).slice(0, 180),
    recordedOn: ordered[0].recordedOn,
    source: "Gabungan",
    sourceIds: ordered.map((memo) => memo.id)
  };
  for (const field of contentFields) {
    draft[field] = ordered.filter((memo) => memo[field]).map((memo) =>
      memo.title + " · " + dateLabel(memo.recordedOn) + "\n" + memo[field]
    ).join("\n\n");
  }
  return draft;
}

function exportFile(memos, fullBackup = false) {
  const payload = { format, version: fullBackup ? 3 : 1, exportedAt: new Date().toISOString(), memos };
  if (fullBackup) Object.assign(payload, { notes, categories });
  const name = "memo-beijing-" + today() + ".json";
  return new File([JSON.stringify(payload, null, 2)], name, { type: "application/json" });
}

function download(memos, fullBackup = false) {
  const file = exportFile(memos, fullBackup);
  downloadFile(file);
}

function downloadFile(file) {
  const url = URL.createObjectURL(file);
  const link = element("a");
  link.href = url;
  link.download = file.name;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}

function importFile(text) {
  const data = JSON.parse(text.replace(/^\uFEFF/, ""));
  if (data?.format !== format || ![1, 2, 3].includes(data.version) || !Array.isArray(data.memos) ||
      (data.version >= 2 && (!Array.isArray(data.notes) || !Array.isArray(data.categories)))) {
    throw new Error("Pilih file JSON ekspor Notes versi 1, 2, atau 3.");
  }
  const collection = normalizeCollection(data.version === 1 ? { memos: data.memos, notes: [], categories: [] } : data);
  if (data.media !== undefined && !Array.isArray(data.media)) throw new Error("Media backup tidak valid.");
  collection.media = (data.media ?? []).map((item) => {
    const attachment = collection.notes.flatMap((note) => note.attachments).find((entry) => entry.id === item.id);
    if (!attachment || typeof item.data !== "string" || !item.data.startsWith("data:" + attachment.type + ";base64,")) {
      throw new Error("Media backup tidak cocok dengan lampiran.");
    }
    const bytes = Uint8Array.from(atob(item.data.slice(item.data.indexOf(",") + 1)), (char) => char.charCodeAt(0));
    if (bytes.length !== attachment.size) throw new Error("Ukuran media backup tidak cocok.");
    return { id:item.id, blob:new Blob([bytes], { type:attachment.type }) };
  });
  return collection;
}

function addUnique(current, incoming) {
  const byId = new Map(current.map((item) => [item.id, item]));
  for (const item of incoming) {
    if (!byId.has(item.id)) byId.set(item.id, item);
  }
  return [...byId.values()];
}

function importCollection(incoming) {
  let result;
  changeCollection((current) => {
    const memos = addUnique(current.memos, incoming.memos);
    const notes = addUnique(current.notes, incoming.notes);
    const categories = combineCategories(current.categories, incoming.categories);
    const addedMemos = memos.length - current.memos.length;
    const addedNotes = notes.length - current.notes.length;
    const addedCategories = categories.length - current.categories.length;
    const skipped = incoming.memos.length + incoming.notes.length - addedMemos - addedNotes;
    result = addedNotes + " catatan, " + addedMemos + " memo, dan " + addedCategories + " kategori diimpor.";
    if (skipped) result += " " + skipped + " item yang sudah ada dilewati.";
    return { memos, notes, categories };
  });
  return result;
}

function navigate(page) {
  for (const name of ["home", "memo", "notes", "personal"]) get("page-" + name).hidden = name !== page;
  for (const button of document.querySelectorAll(".navigation [data-page]")) {
    if (button.dataset.page === page) button.setAttribute("aria-current", "page");
    else button.removeAttribute("aria-current");
  }
}

function noteTitle(note) {
  return note.title || note.body.match(/^[\s\S]*?[.!?。！？]/)?.[0].trim() || note.body.split("\n")[0] ||
    note.attachments?.[0]?.name || note.link || "Catatan";
}

function notePreview(note) {
  if (!note.expanded) return note.title ? note.body : note.link;
  if (typeof Intl.Segmenter === "function") {
    return [...new Intl.Segmenter(undefined, { granularity:"sentence" }).segment(note.body)]
      .slice(0, 3).map((entry) => entry.segment).join("");
  }
  return (note.body.match(/[^.!?。！？]+[.!?。！？]*/g) ?? [note.body]).slice(0, 3).join("");
}

function simpleCard({ title, meta, preview, icon, open }) {
  const card = element("article", "", "card");
  const badge = element("span", icon, "card-icon");
  badge.setAttribute("aria-hidden", "true");
  const button = element("button");
  button.type = "button";
  button.append(element("strong", title), element("small", meta));
  if (preview) button.append(element("span", preview, "preview"));
  button.addEventListener("click", open);
  card.append(badge, button);
  return card;
}

function noteCard(note) {
  const card = simpleCard({
    title: noteTitle(note), meta: note.category + " · " + dateLabel(note.createdOn),
    preview: notePreview(note) || note.link, icon: categoryStyle(note.category).icon, open: () => openNote(note)
  });
  card.classList.add("note-card");
  card.classList.toggle("expanded", note.expanded);
  card.classList.toggle("is-hidden", note.hidden);
  card.classList.toggle("is-pinned", note.pinned);
  card.style.setProperty("--category-color", categoryStyle(note.category).color);
  if (note.attachments.length) card.append(element("small", note.attachments.length + " lampiran", "attachment-count"));
  const actions = element("div", "", "card-tools");
  for (const [label, action] of [
    ["Edit", () => openNote(note)],
    [note.pinned ? "Unpin" : "Pin", () => toggleNote(note, "pinned")],
    [note.expanded ? "Kecilkan" : "Perbesar", () => toggleNote(note, "expanded")],
    [note.hidden ? "Tampilkan" : "Hide", () => toggleNote(note, "hidden")],
    ["Hapus", () => deleteNote(note)]
  ]) {
    const button = element("button", label, label === "Hapus" ? "danger" : "");
    button.type = "button";
    button.setAttribute("aria-label", label + " catatan " + noteTitle(note));
    if (label === "Pin" || label === "Unpin") button.setAttribute("aria-pressed", String(note.pinned));
    button.addEventListener("click", action);
    actions.append(button);
  }
  card.append(actions);
  return card;
}

function categoryStyle(category) {
  const fixed = {
    "Umum": ["#b8d3bc", "✎"], "To-do": ["#f8b9ac", "✓"], "Ideas": ["#f5d990", "✦"],
    "Habit": ["#b9c8ed", "↻"], "Want to do": ["#dfb8d6", "☆"],
    "To search": ["#a9d9df", "⌕"], "To watch": ["#e9bb94", "▷"],
    "Personal": ["#d5c6ec", "♡"], "Quotes": ["#efb8cd", "❞"], "Motivasi": ["#d6df9b", "☀"]
  };
  let pair = fixed[category];
  if (!pair) {
    const hash = Array.from(category).reduce((sum, char) => sum + char.codePointAt(0), 0);
    pair = ["hsl(" + (hash * 137.5 % 360) + " 47% 80%)", "✎"];
  }
  return { color:pair[0], icon:pair[1] };
}

function toggleNote(note, field) {
  try {
    changeCollection((data) => ({ ...data, notes:data.notes.map((item) =>
      item.id === note.id ? { ...item, [field]:!item[field] } : item) }));
  } catch {
    notify("Perubahan belum tersimpan. Cek penyimpanan browser.");
  }
}

function newestFirst(a, b) {
  return Date.parse(b.updatedAt) - Date.parse(a.updatedAt);
}

function renderHome() {
  get("home-notes-count").textContent = notes.filter((note) => !note.hidden).length + " catatan";
  get("home-memo-count").textContent = archive.length + " memo";
  const list = get("recent-list");
  const recent = [...homeNotes().map((note) => ({ note, updatedAt: note.updatedAt })),
    ...archive.map((memo) => ({ memo, updatedAt: memo.updatedAt }))].sort(newestFirst).slice(0, 5);
  list.replaceChildren(...recent.map(({ note, memo }) => note ? noteCard(note) : simpleCard({
    title: memo.title, meta: "Memo · " + dateLabel(memo.recordedOn),
    preview: memo.output || memo.transcript, icon: "≋", open: () => openViewer(memo)
  })));
  if (!recent.length) list.append(element("p", "Catatan yang dipin dan memo terbaru akan muncul di sini.", "empty"));
  renderSpotlight();
}

function renderNotes() {
  renderNoteSection("notes");
  renderNoteSection("personal");
}

function renderNoteSection(section) {
  const personal = section === "personal";
  const names = personal ? [...new Set([...personalCategories, ...notes.filter((note) => note.section === section).map((note) => note.category)])] : categories;
  const filter = personal ? personalFilter : noteFilter;
  const filterBar = get(personal ? "personal-categories" : "categories");
  if (filterBar.dataset.categories !== JSON.stringify(names)) {
    filterBar.dataset.categories = JSON.stringify(names);
    filterBar.replaceChildren(...["", ...names].map((category) => {
      const button = element("button", category || "Semua");
      button.type = "button";
      button.dataset.category = category;
      if (category) {
        button.style.setProperty("--category-color", categoryStyle(category).color);
        button.prepend(element("span", "", "category-dot"));
      }
      button.addEventListener("click", () => {
        if (personal) personalFilter = category;
        else noteFilter = category;
        renderNotes();
      });
      return button;
    }));
  }
  for (const button of filterBar.children) {
    button.setAttribute("aria-pressed", String(button.dataset.category === filter));
  }
  const prefix = personal ? "personal" : "note";
  const query = get(prefix + "-search").value.trim().toLocaleLowerCase();
  const visibility = get(prefix + "-visibility").value;
  const pinFilter = get(prefix + "-pin-filter").value;
  const matches = notes.filter((note) =>
    note.section === section && (!filter || note.category === filter) &&
    (visibility === "all" || note.hidden === (visibility === "hidden")) &&
    (pinFilter === "all" || note.pinned === (pinFilter === "pinned")) &&
    [note.title, note.body, note.category, note.link].some((value) => value.toLocaleLowerCase().includes(query))
  ).sort(newestFirst);
  get(personal ? "personal-count" : "notes-count").textContent = matches.length + " catatan";
  const list = get(prefix + "-list");
  list.replaceChildren(...matches.map(noteCard));
  if (!matches.length) list.append(element("p", query ? "Catatan tidak ketemu." : "Belum ada catatan di sini.", "empty"));
}

function openNote(note = null, category = "Umum", section = "notes") {
  const form = get("note-form");
  editingNote = note;
  editingSection = note?.section ?? section;
  draftAttachments = [...(note?.attachments ?? [])];
  pendingFiles = [];
  clearDraftUrls();
  form.reset();
  const select = get("note-category");
  select.replaceChildren(...[...new Set([...categories, ...personalCategories])].map((name) => new Option(name, name)));
  select.value = note?.category ?? category;
  form.elements.namedItem("title").value = note?.title ?? "";
  get("note-text").value = note?.body ?? "";
  get("note-section").value = editingSection;
  get("note-link").value = note?.link ?? "";
  updateLinkPreview();
  get("note-hidden").checked = note?.hidden ?? false;
  get("note-pinned").checked = note?.pinned ?? false;
  get("note-editor-title").textContent = note ? "Edit catatan" : "Catatan baru";
  get("delete-note").hidden = !note;
  message("note-error", "");
  get("note-editor").showModal();
  get("note-editor").scrollTop = 0;
  renderAttachments();
}

function clearDraftUrls() {
  for (const url of draftUrls) URL.revokeObjectURL(url);
  draftUrls = [];
}

function updateLinkPreview() {
  const link = get("open-note-link");
  try {
    const url = safeLink(get("note-link").value.trim());
    link.hidden = !url;
    if (url) link.href = url;
    else link.removeAttribute("href");
  } catch {
    link.hidden = true;
    link.removeAttribute("href");
  }
}

async function renderAttachments() {
  clearDraftUrls();
  const list = get("note-attachments");
  list.replaceChildren();
  for (const item of [...draftAttachments, ...pendingFiles]) {
    const card = element("div", "", "media-item");
    card.append(element("small", item.name));
    const remove = element("button", "Lepas lampiran");
    remove.type = "button";
    remove.addEventListener("click", () => {
      draftAttachments = draftAttachments.filter((entry) => entry.id !== item.id);
      pendingFiles = pendingFiles.filter((entry) => entry.id !== item.id);
      renderAttachments();
    });
    card.append(remove);
    list.append(card);
    try {
      const blob = item.blob ?? await readMedia(item.id);
      if (!card.isConnected || !get("note-editor").open) continue;
      if (!blob) { card.append(element("p", "File belum tersedia di perangkat ini.", "hint")); continue; }
      const url = URL.createObjectURL(blob);
      draftUrls.push(url);
      const media = element(item.type.startsWith("video/") ? "video" : "img");
      media.src = url;
      if (media.tagName === "VIDEO") { media.controls = true; media.playsInline = true; media.preload = "metadata"; }
      else media.alt = item.name;
      card.prepend(media);
    } catch {
      card.append(element("p", "File belum bisa dibuka.", "hint"));
    }
  }
}

function homeNotes() {
  return notes.filter((note) => note.pinned && !note.hidden);
}

function renderSpotlight() {
  const available = homeNotes();
  const note = available.find((note) => note.id === spotlightId) ?? available[0];
  spotlightId = note?.id ?? null;
  get("spotlight-content").hidden = !note;
  get("spotlight-empty").hidden = Boolean(note);
  get("swipe-hint").hidden = available.length < 2;
  get("shuffle").disabled = available.length < 2;
  if (!note) return;
  get("spotlight-meta").textContent = (note.section === "personal" ? "Personal" : "Notes") + " · " + note.category;
  get("spotlight-title").textContent = noteTitle(note);
  get("spotlight-text").textContent = note.body || note.link || (note.attachments.length + " lampiran");
}

function shuffleSpotlight() {
  const available = homeNotes().filter((note) => note.id !== spotlightId);
  if (!available.length) return;
  spotlightId = available[Math.floor(Math.random() * available.length)].id;
  renderSpotlight();
}

function promptText() {
  return [
    "Bantu olah transkrip rekaman kerja di bawah ini.",
    "Jenis hasil: " + get("output-mode").value,
    "Bahasa hasil: " + get("output-lang").value,
    "Panjang: " + get("output-length").value,
    "Untuk ringkasan, cantumkan nama penting, keputusan, langkah berikutnya, penanggung jawab, serta tanggal dan deadline yang disebut. Tandai nama, tanggal, atau ucapan yang kurang jelas. Pertahankan ejaan nama asli bila ada.",
    get("custom-instruction").value.trim(),
    "Tanggal rekaman: " + get("recorded").value,
    "\n--- TRANSKRIP ---\n" + get("transcript").value.trim()
  ].filter(Boolean).join("\n");
}

for (const button of document.querySelectorAll("[data-close]")) {
  button.addEventListener("click", () => button.closest("dialog").close());
}
for (const button of document.querySelectorAll("[data-page]")) {
  button.addEventListener("click", () => navigate(button.dataset.page));
}
get("quick-note").addEventListener("click", () => openNote());
get("quick-memo").addEventListener("click", () => openEditor());
get("new-note").addEventListener("click", () => openNote(null, noteFilter || "Umum"));
get("new-personal").addEventListener("click", () => openNote(null, personalFilter || "Personal", "personal"));
get("note-search").addEventListener("input", renderNotes);
get("personal-search").addEventListener("input", renderNotes);
get("note-visibility").addEventListener("change", renderNotes);
get("personal-visibility").addEventListener("change", renderNotes);
get("note-pin-filter").addEventListener("change", renderNotes);
get("personal-pin-filter").addEventListener("change", renderNotes);
get("shuffle").addEventListener("click", shuffleSpotlight);
get("open-spotlight").addEventListener("click", () => {
  const note = homeNotes().find((item) => item.id === spotlightId);
  if (note) openNote(note);
});
let swipeStart = null;
get("spotlight").addEventListener("touchstart", (event) => {
  const touch = event.touches[0];
  swipeStart = { x:touch.clientX, y:touch.clientY };
}, { passive:true });
get("spotlight").addEventListener("touchend", (event) => {
  if (!swipeStart) return;
  const touch = event.changedTouches[0];
  const dx = touch.clientX - swipeStart.x;
  const dy = touch.clientY - swipeStart.y;
  if (Math.abs(dx) > 45 && Math.abs(dx) > Math.abs(dy)) shuffleSpotlight();
  swipeStart = null;
}, { passive:true });
get("note-editor").addEventListener("close", clearDraftUrls);
get("note-link").addEventListener("input", updateLinkPreview);
get("note-editor").addEventListener("cancel", (event) => {
  if (savingNote) event.preventDefault();
});
get("note-media").addEventListener("change", (event) => {
  const files = [...event.target.files];
  event.target.value = "";
  if (files.some((file) => !/^(image|video)\//.test(file.type))) {
    message("note-error", "Pilih file foto atau video yang didukung browser.");
    return;
  }
  for (const file of files) pendingFiles.push({
    id:crypto.randomUUID(), name:file.name, type:file.type, size:file.size, blob:file
  });
  message("note-error", "");
  renderAttachments();
});
get("add-category").addEventListener("click", () => {
  get("category-form").reset();
  message("category-error", "");
  get("category-editor").showModal();
  get("category-name").focus();
});
get("category-form").addEventListener("submit", (event) => {
  event.preventDefault();
  const name = get("category-name").value.trim();
  if (!validCategory(name)) {
    message("category-error", "Isi nama kategori, maksimal 50 karakter.");
    return;
  }
  try {
    changeCollection((current) => {
      if (current.categories.some((category) => category.toLocaleLowerCase() === name.toLocaleLowerCase())) {
        throw new Error("Nama kategori sudah ada.");
      }
      return { ...current, categories: [...current.categories, name] };
    });
    noteFilter = name;
    get("note-search").value = "";
    renderNotes();
    get("category-editor").close();
    notify("Kategori ditambahkan.");
  } catch (error) {
    message("category-error", error.message === "Nama kategori sudah ada."
      ? error.message : "Kategori belum tersimpan. Cek penyimpanan browser.");
  }
});
get("note-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const fields = new FormData(event.currentTarget);
  const body = fields.get("body").trim();
  const title = fields.get("title").trim();
  if (!body && !title && !get("note-link").value && !draftAttachments.length && !pendingFiles.length) {
    message("note-error", "Isi teks, link, atau tambahkan foto / video.");
    return;
  }
  const save = event.currentTarget.querySelector('[type="submit"]');
  if (savingNote) return;
  savingNote = true;
  save.disabled = true;
  const close = get("note-editor").querySelector("[data-close]");
  close.disabled = true;
  try {
    const note = {
      id: editingNote?.id ?? crypto.randomUUID(), title, body,
      category: fields.get("category"), createdOn: editingNote?.createdOn ?? today(),
      updatedAt: new Date().toISOString(), section:fields.get("section"),
      hidden:get("note-hidden").checked, expanded:editingNote?.expanded ?? false,
      pinned:get("note-pinned").checked,
      link:safeLink(get("note-link").value.trim()),
      attachments:normalizeAttachments([...draftAttachments, ...pendingFiles])
    };
    if (pendingFiles.length) await writeMedia(pendingFiles);
    changeCollection((current) => {
      const existing = current.notes.find((item) => item.id === note.id);
      if (editingNote && existing?.updatedAt !== editingNote.updatedAt) {
        throw new Error("Catatan sudah berubah di tab lain. Salin perubahan lu sebelum membukanya lagi.");
      }
      return { ...current, notes: [...current.notes.filter((item) => item.id !== note.id), note] };
    });
    if (noteFilter && noteFilter !== note.category) noteFilter = note.category;
    get("note-search").value = "";
    get("personal-search").value = "";
    if (note.section === "personal") personalFilter = "";
    get(note.section === "personal" ? "personal-visibility" : "note-visibility").value = note.hidden ? "hidden" : "visible";
    renderNotes();
    get("note-editor").close();
    notify("Catatan disimpan.");
  } catch (error) {
    message("note-error", error.message.startsWith("Catatan sudah berubah")
      ? error.message : "Catatan belum tersimpan. Cek penyimpanan browser.");
  } finally {
    savingNote = false;
    save.disabled = false;
    close.disabled = false;
  }
});
function deleteNote(note) {
  if (!confirm("Hapus catatan “" + noteTitle(note) + "”?")) return;
  const dialog = get("note-editor");
  try {
    changeCollection((current) => ({
      ...current, notes: current.notes.filter((item) => item.id !== note.id)
    }));
    if (dialog.open) dialog.close();
    notify("Catatan dihapus.");
  } catch {
    const warning = "Catatan belum terhapus. Cek penyimpanan browser.";
    if (dialog.open) message("note-error", warning);
    else notify(warning);
  }
}
get("delete-note").addEventListener("click", () => deleteNote(editingNote));
get("new").addEventListener("click", () => openEditor());
get("search").addEventListener("input", render);
get("sort").addEventListener("change", render);
get("select").addEventListener("click", () => {
  choosing = !choosing;
  selected.clear();
  render();
});
get("merge").addEventListener("click", () => {
  const memos = selectedMemos();
  if (memos.length >= 2) openEditor(null, mergeDraft(memos));
});
get("edit").addEventListener("click", () => {
  viewer.close();
  openEditor(viewing);
});
get("delete").addEventListener("click", () => {
  if (!confirm("Hapus memo “" + viewing.title + "”?")) return;
  try {
    changeArchive((current) => current.filter((memo) => memo.id !== viewing.id));
    viewer.close();
    notify("Memo dihapus.");
  } catch {
    message("viewer-error", "Memo belum terhapus. Cek penyimpanan browser.");
  }
});
form.addEventListener("submit", (event) => {
  event.preventDefault();
  const data = new FormData(form);
  const draft = Object.fromEntries([...data].map(([field, value]) => [field, value.trim()]));
  if (!draft.title || !validDay(draft.recordedOn) || !(draft.transcript || draft.output)) {
    message("editor-error", "Isi judul, tanggal rekaman, dan minimal transkrip atau hasil olahan.");
    return;
  }
  const memo = {
    ...draft,
    id: editing?.id ?? crypto.randomUUID(),
    sourceIds: JSON.parse(editor.dataset.sourceIds),
    updatedAt: new Date().toISOString()
  };
  try {
    changeArchive((current) => {
      const saved = current.find((item) => item.id === memo.id);
      if (editing && saved?.updatedAt !== editing.updatedAt) {
        throw new Error("Memo sudah berubah di tab lain. Salin perubahan lu sebelum membuka ulang memo.");
      }
      return [...current.filter((item) => item.id !== memo.id), memo];
    });
    editor.close();
    if (memo.sourceIds.length && !editing) {
      selected.clear();
      choosing = false;
      render();
    }
    notify("Memo disimpan.");
  } catch (error) {
    message("editor-error", error.message.startsWith("Memo sudah berubah")
      ? error.message : "Memo belum tersimpan. Cek ruang penyimpanan browser.");
  }
});
get("copy-prompt").addEventListener("click", async () => {
  if (!get("transcript").value.trim()) {
    message("prompt-status", "Tempel transkrip dulu.");
    return;
  }
  const prompt = promptText();
  try {
    await navigator.clipboard.writeText(prompt);
    get("prompt-fallback").hidden = true;
    message("prompt-status", "Prompt disalin. Tempel di ChatGPT Chat.");
  } catch {
    const box = get("prompt-fallback");
    box.hidden = false;
    box.value = prompt;
    box.focus();
    box.select();
    message("prompt-status", "Salin teks dari kotak di bawah.");
  }
});
get("backup").addEventListener("click", () => {
  message("transfer-status", "");
  transfer.showModal();
});
get("export-all").addEventListener("click", async () => {
  const button = get("export-all");
  button.disabled = true;
  message("transfer-status", "Menyiapkan JSON…");
  try {
    const payload = JSON.parse(await exportFile(archive, true).text());
    if (get("include-media").checked) {
      payload.media = [];
      const ids = [...new Set(payload.notes.flatMap((note) => note.attachments.map((item) => item.id)))];
      for (const id of ids) {
        const blob = await readMedia(id);
        if (!blob) throw new Error("Ada lampiran yang belum tersedia. Impor backup media lengkap dulu, atau ekspor tanpa media.");
        payload.media.push({ id, data:await dataUrl(blob) });
      }
    }
    downloadFile(new File([JSON.stringify(payload, null, 2)], "notes-" + today() + ".json", { type:"application/json" }));
    message("transfer-status", payload.media ? "JSON lengkap dengan media siap diunduh." : "JSON teks, link, dan detail lampiran siap diunduh.");
  } catch (error) {
    message("transfer-status", error.message);
  } finally {
    button.disabled = false;
  }
});
get("export-selected").addEventListener("click", () => download(selectedMemos()));
get("export-one").addEventListener("click", () => download([viewing]));
get("share-one").addEventListener("click", async () => {
  try {
    await navigator.share({ files: [exportFile([viewing])] });
  } catch (error) {
    if (error.name !== "AbortError") {
      message("viewer-error", "JSON belum dibagikan. Coba unduh lewat Ekspor JSON.");
    }
  }
});
get("import").addEventListener("click", () => get("file").click());
get("file").addEventListener("change", async (event) => {
  const file = event.target.files[0];
  event.target.value = "";
  if (!file) return;
  let collection;
  try {
    collection = importFile(await file.text());
  } catch (error) {
    message("transfer-status", error instanceof SyntaxError ? "File bukan JSON yang valid." : error.message);
    return;
  }
  try {
    const missingMedia = [];
    for (const entry of collection.media) {
      if (!await readMedia(entry.id)) missingMedia.push(entry);
    }
    if (missingMedia.length) await writeMedia(missingMedia);
    const result = importCollection(collection);
    message("transfer-status", result + (collection.media.length ? " " + collection.media.length + " file media dipulihkan." : ""));
  } catch {
    message("transfer-status", "Impor belum tersimpan. Cek ruang penyimpanan browser.");
  }
});
window.addEventListener("storage", (event) => {
  if (!event.key || event.key === storageKey) refresh();
});
refresh();
