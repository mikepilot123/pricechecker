(() => {
  const $ = (id) => document.getElementById("agenda-" + id);
  const view = document.getElementById("view-agenda");
  const today = () =>
    new Intl.DateTimeFormat("en-CA", {
      timeZone: "America/Port_of_Spain",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(new Date());
  const phone = matchMedia("(max-width: 899px)");
  function sizePanel() {
    $("panel").open = !phone.matches;
  }
  sizePanel();
  phone.addEventListener("change", sizePanel);
  let generation = 0,
    items = [],
    sources = {},
    money = false,
    tab = "reminders",
    dragged;
  const context = () => ({ person: $("person").value, day: $("day").value });
  const api = (action, data) =>
    window.RPC_AGENDA_API({
      action,
      ownerPin: action.startsWith("listAgenda") ? window.RPC_CURRENT_OWNER_PIN?.() || undefined : undefined,
      ...context(),
      ...data,
    });
  const status = (message) => {
    $("status").textContent = message;
  };
  function element(tag, text) {
    const el = document.createElement(tag);
    if (text != null) el.textContent = text;
    return el;
  }
  function button(label, run, accessible = label) {
    const el = element("button", label);
    el.setAttribute("aria-label", accessible);
    el.onclick = run;
    return el;
  }
  async function refresh() {
    const token = ++generation;
    $("list").replaceChildren();
    $("options").replaceChildren();
    $("summary").textContent = "";
    if (!$("person").value) {
      status("Add a technician to start an agenda.");
      return;
    }
    items = [];
    sources = {};
    money = false;
    status("Loading agenda…");
    try {
      const [agenda, lists] = await Promise.all([
        api("listAgenda"),
        api("listAgendaSuggestions", { everyone: $("all").checked }),
      ]);
      if (generation !== token) return;
      items = agenda.items;
      money = agenda.canSeeMoney;
      sources = lists;
      status("");
      render();
    } catch (e) {
      if (generation === token) status(e.message);
    }
  }
  async function write(action, data, after) {
    if (view.inert) return;
    view.inert = true;
    try {
      await api(action, data);
      if (after) await after();
      await refresh();
    } catch (e) {
      await refresh();
      status(e.message);
    } finally {
      view.inert = false;
    }
  }
  function reorder(from, to) {
    if (from === to || from < 0 || to < 0 || to >= items.length) return;
    const ids = items.map((i) => i.id);
    ids.splice(to, 0, ...ids.splice(from, 1));
    return write("reorderAgenda", { ids });
  }
  const format = (amount) => "TT$" + Number(amount).toLocaleString("en-TT", { maximumFractionDigits: 2 });
  function describe(i, clickable = false) {
    const box = element("div");
    box.append(
      clickable
        ? button(i.title, () => window.RPC_EDIT_REMINDER(i.refId).catch((e) => status(e.message)))
        : element("strong", i.title),
    );
    const tag = element("small", i.kind === "repair" ? "Repair #" + i.refId : i.kind);
    tag.className = "rem-tag";
    box.append(
      tag,
      element(
        "p",
        i.stale
          ? "No longer open"
          : [money && i.amount != null ? format(i.amount) : "", i.reason, i.note].filter(Boolean).join(" · "),
      ),
    );
    return box;
  }
  function render() {
    $("move").hidden = $("day").value >= today();
    $("fill").hidden = items.length > 0;
    $("summary").textContent =
      items.length +
      " items · " +
      items.filter((i) => i.done).length +
      " done" +
      (money
        ? " · " + format(items.reduce((n, i) => n + (i.stale ? 0 : Number(i.amount || 0)), 0)) + " in play"
        : "");
    $("list").replaceChildren(
      ...items.map((i, index) => {
        const row = element("li"),
          check = element("input");
        check.type = "checkbox";
        check.checked = i.done;
        check.disabled = i.stale;
        check.setAttribute("aria-label", "Complete " + i.title);
        check.onchange = () =>
          write(
            "updateAgendaItem",
            { id: i.id, done: check.checked },
            i.kind === "reminder" ? window.RPC_REFRESH_REMINDERS : null,
          );
        row.className = i.stale ? "agenda-stale" : "";
        const grip = element("span", "⠿");
        grip.draggable = true;
        grip.title = "Drag to reorder";
        grip.ondragstart = (e) => {
          dragged = index;
          e.dataTransfer.setData("text/plain", i.id);
        };
        grip.ondragend = () => {
          dragged = null;
        };
        row.ondragover = (e) => e.preventDefault();
        row.ondrop = (e) => {
          e.preventDefault();
          if (dragged != null) reorder(dragged, index);
        };
        const up = button("▲", () => reorder(index, index - 1), "Move up"),
          down = button("▼", () => reorder(index, index + 1), "Move down");
        up.disabled = !index;
        down.disabled = index === items.length - 1;
        row.append(
          grip,
          check,
          describe(i),
          up,
          down,
          button("×", () => write("removeAgendaItem", { id: i.id }), "Remove " + i.title),
        );
        return row;
      }),
    );
    $("all-label").hidden = tab !== "reminders";
    $("rem").setAttribute("aria-pressed", tab === "reminders");
    $("sug").setAttribute("aria-pressed", tab === "suggestions");
    const options = (sources[tab] || []).map((i) => {
      const row = element("li"),
        added = items.some((a) => a.kind === i.kind && a.refId === i.refId);
      const add = button(added ? "Added" : "+ Add", () =>
        write("addAgendaItem", { kind: i.kind, refId: i.refId }),
      );
      add.disabled = added;
      row.append(describe(i, i.kind === "reminder"), add);
      return row;
    });
    $("options").replaceChildren(
      ...(options.length
        ? options
        : [element("li", tab === "reminders" ? "No open reminders." : "No suggestions for this day.")]),
    );
  }
  $("rem").onclick = () => {
    tab = "reminders";
    render();
  };
  $("sug").onclick = () => {
    tab = "suggestions";
    render();
  };
  $("day").value = today();
  $("day").onchange = $("all").onchange = refresh;
  $("person").onchange = () => {
    localStorage.setItem("agenda-person", $("person").value);
    refresh();
  };
  $("today").onclick = () => {
    $("day").value = today();
    refresh();
  };
  for (const b of view.querySelectorAll("[data-shift]"))
    b.onclick = () => {
      $("day").valueAsNumber += Number(b.dataset.shift) * 86400000;
      refresh();
    };
  $("fill").onclick = () => write("fillAgenda");
  $("move").onclick = () =>
    write("moveUnfinishedAgenda", {}, () => {
      $("day").value = today();
    });
  $("form").onsubmit = (e) => {
    e.preventDefault();
    return write("addAgendaItem", { kind: "custom", ...Object.fromEntries(new FormData(e.target)) }, () =>
      e.target.reset(),
    );
  };
  window.addEventListener("rpc-enter-agenda", async () => {
    try {
      const { technicians } = await api("listTechnicians");
      const names = technicians
        .map((t) => t.name)
        .filter(Boolean)
        .sort();
      $("person").replaceChildren(...names.map((n) => new Option(n, n)));
      const last = localStorage.getItem("agenda-person");
      if (names.includes(last)) $("person").value = last;
      await refresh();
    } catch (e) {
      status(e.message);
    }
  });
})();
