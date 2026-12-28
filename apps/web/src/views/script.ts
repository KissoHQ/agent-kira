// Served as /app.js. The request list follows its filters as a person types or chooses, as the
// search box of a website does: only the results are replaced, so the search field keeps the focus
// and what is being typed. Without JavaScript, the button of the form applies the filters.
// The state of the channels follows what the server tells while one of them connects, in its place too:
// nothing typed elsewhere in the page is lost. Without JavaScript, the page is reloaded by hand.
// The buttons that copy a text select it when the browser does not let them copy.
export const script = `
const typingDelayMs = 250;

for (const form of document.querySelectorAll("form.filters")) {
  const results = document.getElementById("results");
  if (results === null) {
    continue;
  }
  let timer;
  let running;

  async function update() {
    clearTimeout(timer);
    running?.abort();
    running = new AbortController();
    const query = new URLSearchParams(new FormData(form));
    const url = form.action + "?" + query.toString();
    try {
      const response = await fetch(url, { signal: running.signal });
      // The site starts again: its proxy answers in the meantime.
      if (response.status >= 500) {
        throw new Error("Not back yet");
      }
      const page = new DOMParser().parseFromString(await response.text(), "text/html");
      const fresh = page.getElementById("results");
      if (!response.ok || response.redirected || fresh === null) {
        // Signed out or failed: the browser shows the page as it would for the form.
        window.location.assign(url);
        return;
      }
      results.replaceChildren(...fresh.childNodes);
      history.replaceState(null, "", url);
    } catch (error) {
      if (error.name !== "AbortError") {
        window.location.assign(url);
      }
    }
  }

  form.addEventListener("input", (event) => {
    if (event.target instanceof HTMLInputElement) {
      clearTimeout(timer);
      timer = setTimeout(update, typingDelayMs);
    }
  });
  form.addEventListener("change", (event) => {
    if (event.target instanceof HTMLSelectElement) {
      update();
    }
  });
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    update();
  });
  for (const button of form.querySelectorAll("button[type=submit]")) {
    button.hidden = true;
  }
}

for (const states of document.querySelectorAll("[data-refresh]")) {
  const delayMs = Number(states.dataset.refresh) * 1000;

  async function refresh() {
    try {
      const response = await fetch(window.location.pathname);
      // The site starts again: its proxy answers in the meantime.
      if (response.status >= 500) {
        throw new Error("Not back yet");
      }
      const page = new DOMParser().parseFromString(await response.text(), "text/html");
      const fresh = page.getElementById(states.id);
      if (!response.ok || response.redirected || fresh === null) {
        return;
      }
      states.replaceChildren(...fresh.childNodes);
      if (fresh.dataset.refresh === undefined) {
        return;
      }
    } catch {
      // The site is back in a moment, or the person reloads the page.
    }
    setTimeout(refresh, delayMs);
  }

  setTimeout(refresh, delayMs);
}

for (const button of document.querySelectorAll("button[data-copy]")) {
  const source = document.getElementById(button.dataset.copy);
  button.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(source.textContent);
      button.textContent = "Copié";
    } catch {
      window.getSelection().selectAllChildren(source);
      button.textContent = "Texte sélectionné : copiez-le avec Ctrl + C";
    }
  });
}
`;
