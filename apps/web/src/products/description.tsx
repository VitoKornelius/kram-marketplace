const allowedTags = new Set(["P", "H2", "H3", "STRONG", "EM", "UL", "OL", "LI", "BR"]);
export function safeDescription(html: string): string {
  const document = new DOMParser().parseFromString(html, "text/html");
  const clean = (parent: Element) => {
    for (const node of Array.from(parent.children)) {
      if (["SCRIPT", "STYLE", "IFRAME", "OBJECT", "EMBED", "SVG", "MATH"].includes(node.tagName)) { node.remove(); continue; }
      clean(node);
      if (!allowedTags.has(node.tagName)) node.replaceWith(...Array.from(node.childNodes));
      else for (const attribute of Array.from(node.attributes)) node.removeAttribute(attribute.name);
    }
  };
  clean(document.body); return document.body.innerHTML;
}
export function Description({ html }: { html: string }) { return <div className="product-description" dangerouslySetInnerHTML={{ __html: safeDescription(html) }} />; }
