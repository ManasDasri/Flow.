// The one place HTML strings enter the page (Trusted Types blocks the rest): built by Flow, with others' text already escaped.
type Policy = { createHTML(html: string): string };
const policy = (window as unknown as { trustedTypes?: { createPolicy(name: string, rules: { createHTML(html: string): string }): Policy } })
    .trustedTypes?.createPolicy('flow-markup', { createHTML: html => html });

export function setMarkup(element: Element, html: string) {
    // fixmyslop-ignore[sec/raw-html]: the single Trusted Types sink described above; callers escape other people's text with escapeHTML.
    element.innerHTML = policy ? policy.createHTML(html) : html;
}
