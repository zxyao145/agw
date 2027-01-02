const search = document.querySelector(".agw-extension-search input");
const filters = Array.from(document.querySelectorAll(".agw-market-filters a"));
const categories = Array.from(document.querySelectorAll(".agw-extensions a[data-category]"));
const extensions = Array.from(document.querySelectorAll("#extension-list li"));
const empty = document.getElementById("extension-empty");
const count = document.getElementById("result-count");

function filterUrl(key, value) {
  const url = new URL(location.href);
  if (value) url.searchParams.set(key, value);
  else url.searchParams.delete(key);
  return url;
}

function filterExtensions() {
  const query = search.value.trim().toLowerCase();
  const active = filters.find((link) => link.hash === location.hash) || filters[0];
  const category = new URLSearchParams(location.search).get("category");
  const type = categories.find((link) => link.dataset.category === category) || categories[0];
  for (const link of categories) {
    link.setAttribute("aria-current", String(link.dataset.category === type.dataset.category));
    link.href = filterUrl("category", link.dataset.category);
  }
  const selected = type.dataset.category;
  const target = active.dataset.target;
  const totals = Object.fromEntries(filters.map((link) => [link.dataset.target, 0]));
  for (const item of extensions) {
    const matches =
      item.dataset.name.toLowerCase().includes(query) &&
      (!selected || item.dataset.categories.split(" ").includes(selected));
    item.hidden = !matches || (target !== "" && item.dataset.target !== target);
    if (matches) {
      totals[""]++;
      totals[item.dataset.target]++;
    }
  }
  for (const link of filters) {
    link.setAttribute("aria-current", String(link === active));
    link.querySelector("span").textContent = totals[link.dataset.target];
  }
  count.textContent = totals[target];
  empty.hidden = totals[target] !== 0;
}

search.addEventListener("input", () => {
  history.replaceState(null, "", filterUrl("q", search.value));
  filterExtensions();
});

for (const link of categories) {
  link.addEventListener("click", (event) => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    if (link.href === location.href) return;
    history.pushState(null, "", link.href);
    filterExtensions();
  });
}

function restoreFilters() {
  search.value = new URLSearchParams(location.search).get("q") || "";
  filterExtensions();
}

window.addEventListener("popstate", restoreFilters);
window.addEventListener("pageshow", restoreFilters);
restoreFilters();
