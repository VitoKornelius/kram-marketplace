import sanitizeHtml from "sanitize-html";

export function sanitizeDescription(input: string): string {
  return sanitizeHtml(input, {
    allowedTags: ["p", "h2", "h3", "strong", "em", "ul", "ol", "li", "br"],
    allowedAttributes: {}, allowedSchemes: [],
    transformTags: { b: "strong", i: "em" },
    nonTextTags: ["script", "style", "textarea", "option", "xmp", "iframe", "svg", "math", "noscript"],
    nestingLimit: 20,
  }).trim();
}

export function hasDescriptionText(input: string): boolean {
  // sanitize-html escapes entities on output. Normalize whitespace entities too.
  return sanitizeHtml(sanitizeDescription(input), { allowedTags: [], allowedAttributes: {} })
    .replace(/&(?:nbsp|#160|#x0*a0);/gi, " ").replace(/[\s\u200B-\u200D\uFEFF]/g, "").length > 0;
}
