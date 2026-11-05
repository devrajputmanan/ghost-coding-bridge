const $ = (s) => document.querySelector(s);
let token = "";
let projects = [];
let selectedProjectId = localStorage.getItem("lcb-selected-project") || "";
let toastTimer;

async function api(url, options = {}) {
  const response = await fetch(`/api${url}`, {
    ...options,
    headers: {
      "Content-Type": "application/json",
      "Authorization": `Bearer ${token}`,
      ...(options.headers || {})
    }
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || `Request failed (${response.status})`);
  return data;
}
function toast(message) {
  const el = $("#toast");
  el.textContent = message;
  el.style.display = "block";
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.style.display = "none", 4200);
}
function esc(value) {
  return String(value ?? "").replace(/[&<>"']/g, ch => ({
    "&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"
  })[ch]);
}
function selectedProject() { return projects.find(p => p.id === selectedProjectId); }
async function loadProjects() {
  const data = await api("/projects");
  projects = data.projects;
  if (!projects.some(p => p.id === selectedProjectId)) selectedProjectId = projects[0]?.id || "";
  if (selectedProjectId) localStorage.setItem("lcb-selected-project", selectedProjectId);
  renderProjects();
  await loadTree();
}
function renderProjects() {
  const host = $("#projects");
  if (!projects.length) {
    host.innerHTML = '<p class="muted">No projects registered yet. Add a repository folder above.</p>';
  } else {
    host.innerHTML = projects.map(p => `
      <div class="project-item ${p.id === selectedProjectId ? "active" : ""}">
        <div><strong>${esc(p.name)}</strong><code>${esc(p.rootPath)}</code></div>
        <button class="${p.id === selectedProjectId ? "secondary" : ""}" data-select-project="${esc(p.id)}">${p.id === selectedProjectId ? "Selected" : "Select"}</button>
      </div>`).join("");
  }
  const has = Boolean(selectedProject());
  $("#refresh-tree").disabled = !has;
  $("#read-file").disabled = !has;
  $("#command-form button").disabled = !has;
  $("#edit-form button").disabled = !has;
  $("#selected-project-label").textContent = selectedProject()
    ? `${selectedProject().name} · ${selectedProject().rootPath}`
    : "Choose a project to inspect its files.";
}
async function loadTree() {
  const project = selectedProject();
  if (!project) {
    $("#tree").textContent = "No project selected.";
    return;
  }
  try {
    const data = await api(`/projects/${encodeURIComponent(project.id)}/tree?depth=3`);
    $("#tree").textContent = data.entries.map(e => `${e.type === "directory" ? "📁" : e.type === "symlink" ? "🔗" : "📄"} ${e.path}`).join("\n") || "(empty folder)";
  } catch (err) { $("#tree").textContent = err.message; }
}
async function loadOperations() {
  try {
    const data = await api("/operations");
    const host = $("#operations");
    if (!data.operations.length) {
      host.innerHTML = '<p class="muted">No operations yet. Queue a command or propose an edit to test approvals.</p>';
      return;
    }
    host.innerHTML = `<div class="operation-list">${data.operations.map(op => {
      const payloadText = op.kind === "command"
        ? `$ ${op.payload.command}`
        : (op.diff || `Path: ${op.payload.path}\n\n--- Proposed complete contents ---\n${op.payload.content}`);
      const resultText = op.result ? JSON.stringify(op.result, null, 2) : "";
      return `<article class="operation">
        <div class="operation-top">
          <div><div class="operation-title">${op.kind === "command" ? "Terminal command" : "File edit"} · ${esc(op.id.slice(0,8))}</div>
          <div class="meta">${esc(op.createdAt)} · Project ${esc(op.projectId.slice(0,8))}</div></div>
          <span class="status ${esc(op.status)}">${esc(op.status)}</span>
        </div>
        <p class="operation-reason">${esc(op.reason || "No reason supplied")}</p>
        <pre class="operation-payload">${esc(payloadText)}</pre>
        ${resultText ? `<pre class="operation-payload">${esc(resultText)}</pre>` : ""}
        ${op.status === "pending" ? `<div class="operation-actions">
          <button data-approve="${esc(op.id)}">Approve once</button>
          <button class="danger" data-reject="${esc(op.id)}">Reject</button>
        </div>` : ""}
      </article>`;
    }).join("")}</div>`;
  } catch (err) { $("#operations").innerHTML = `<p class="muted">${esc(err.message)}</p>`; }
}
$("#project-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  try {
    const data = await api("/projects", { method: "POST", body: JSON.stringify({
      name: $("#project-name").value.trim(),
      rootPath: $("#project-path").value.trim()
    })});
    selectedProjectId = data.project.id;
    localStorage.setItem("lcb-selected-project", selectedProjectId);
    $("#project-name").value = "";
    $("#project-path").value = "";
    await loadProjects();
    toast("Project registered.");
  } catch (err) { toast(err.message); }
});
$("#projects").addEventListener("click", async (event) => {
  const button = event.target.closest("[data-select-project]");
  if (!button) return;
  selectedProjectId = button.dataset.selectProject;
  localStorage.setItem("lcb-selected-project", selectedProjectId);
  renderProjects();
  await loadTree();
});
$("#refresh-tree").addEventListener("click", loadTree);
$("#read-file").addEventListener("click", async () => {
  const project = selectedProject();
  if (!project) return;
  try {
    const data = await api(`/projects/${encodeURIComponent(project.id)}/read`, {
      method: "POST", body: JSON.stringify({ path: $("#read-path").value.trim() })
    });
    $("#file-content").textContent = data.content;
    toast(`Read ${data.path} (${data.bytes} bytes).`);
  } catch (err) { $("#file-content").textContent = err.message; }
});
$("#command-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const project = selectedProject();
  if (!project) return toast("Select a project first.");
  try {
    const data = await api(`/projects/${encodeURIComponent(project.id)}/operations/command`, {
      method: "POST", body: JSON.stringify({
        command: $("#command-input").value,
        reason: $("#command-reason").value
      })
    });
    toast(data.message);
    await loadOperations();
  } catch (err) { toast(err.message); }
});
$("#edit-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const project = selectedProject();
  if (!project) return toast("Select a project first.");
  try {
    const data = await api(`/projects/${encodeURIComponent(project.id)}/operations/edit`, {
      method: "POST", body: JSON.stringify({
        path: $("#edit-path").value.trim(),
        content: $("#edit-content").value,
        reason: $("#edit-reason").value
      })
    });
    toast(data.message);
    await loadOperations();
  } catch (err) { toast(err.message); }
});
$("#operations").addEventListener("click", async (event) => {
  const approve = event.target.closest("[data-approve]");
  const reject = event.target.closest("[data-reject]");
  try {
    if (approve) {
      if (!confirm("Approve this exact operation? It may execute a terminal command or modify a project file.")) return;
      await api(`/operations/${encodeURIComponent(approve.dataset.approve)}/approve`, { method: "POST", body: "{}" });
      toast("Operation processed.");
      await loadOperations();
    } else if (reject) {
      const reason = prompt("Optional rejection reason:", "Rejected by user") ?? null;
      if (reason === null) return;
      await api(`/operations/${encodeURIComponent(reject.dataset.reject)}/reject`, { method: "POST", body: JSON.stringify({ reason }) });
      toast("Operation rejected.");
      await loadOperations();
    }
  } catch (err) { toast(err.message); await loadOperations(); }
});
$("#refresh-operations").addEventListener("click", loadOperations);

async function init() {
  try {
    const health = await fetch("/api/health").then(r => r.json());
    if (!health.ok) throw new Error("Bridge health check failed");
    // Bootstrap token is served to the local dashboard. Keep the API bound to localhost.
    const bootstrap = await fetch("/api/bootstrap").then(r => r.json());
    token = bootstrap.token;
    await loadProjects();
    await loadOperations();
  } catch (err) {
    toast(`Could not connect to local bridge: ${err.message}`);
  }
}
init();
