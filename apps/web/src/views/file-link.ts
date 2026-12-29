import { html } from "hono/html";

// The images a browser opens in a tab of its own. They run nothing, unlike an HTML page or an SVG
// image, and the widget reads their type from their first bytes, not from what the sender says.
const shownTypes = new Set(["image/png", "image/jpeg"]);

export const opensInTab = (contentType: string): boolean => shownTypes.has(contentType);

// The link to a stored file: an image opens beside the page, any other file is downloaded.
export function fileLink(file: { id: string; filename: string; contentType: string }) {
  return opensInTab(file.contentType)
    ? html`<a href="/attachments/${file.id}" target="_blank" rel="noopener">${file.filename}</a>`
    : html`<a href="/attachments/${file.id}">${file.filename}</a>`;
}
