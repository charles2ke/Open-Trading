export function initNavigation() {
  const sidebar = document.querySelector(".sidebar");
  const menuButton = document.querySelector(".menu-button");

  function setNavigationOpen(open) {
    sidebar.classList.toggle("open", open);
    menuButton.setAttribute("aria-expanded", String(open));
  }

  menuButton.addEventListener("click", () => setNavigationOpen(!sidebar.classList.contains("open")));
  sidebar.addEventListener("click", (event) => {
    if (event.target.closest(".nav-link")) setNavigationOpen(false);
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !event.isComposing && !event.defaultPrevented &&
        !document.querySelector("#search-dialog")?.open && sidebar.classList.contains("open")) {
      setNavigationOpen(false);
      menuButton.focus();
    }
  });
  document.querySelector(".content").addEventListener("click", () => {
    if (sidebar.classList.contains("open")) setNavigationOpen(false);
  });
  initSearchDialog();
}

function initSearchDialog() {
  const searchButton = document.querySelector(".search-button");
  const searchDialog = document.querySelector("#search-dialog");
  if (!searchButton || !searchDialog) return;
  const input = searchDialog.querySelector("input[type='search']");
  const filterStatus = document.querySelector("#market-filter-status");
  const updateActive = () => {
    const active = input.value.trim() !== "";
    searchButton.classList.toggle("active", active);
    if (filterStatus) {
      searchButton.toggleAttribute("data-filter-active", active);
      filterStatus.textContent = active ? "Market filter active" : "";
    }
  };

  searchButton.addEventListener("click", () => {
    if (!searchDialog.open) searchDialog.showModal();
    input.focus();
    input.select();
  });
  searchDialog.addEventListener("click", (event) => {
    if (event.target === searchDialog) searchDialog.close();
  });
  searchDialog.addEventListener("close", () => {
    updateActive();
    searchButton.focus();
  });
  input.addEventListener("input", updateActive);
  input.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || event.isComposing) return;
    event.preventDefault();
    searchDialog.close();
  });
  updateActive();
}
