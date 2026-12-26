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
    if (event.key === "Escape" && sidebar.classList.contains("open")) {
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
  const updateActive = () => searchButton.classList.toggle("active", input.value.trim() !== "");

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
    if (event.key !== "Escape") return;
    event.preventDefault();
    searchDialog.close();
  });
}
